-- Which cycle a completed collaboration counts in (rules agreed 2026-12-01):
--   * Finished = completed_at (completion happens when the final deliverable is marked posted).
--   * A visit's cycle keeps the collaboration if it is finished within 4 days after that cycle ends (IST).
--   * Later: it counts in the cycle it was finished in; if the visit was in the last cycle, or the
--     campaign has ended, it counts in the last cycle as 'completed_late'.
--   * No visit date: the cycle it was finished in.
--   * Reopened and completed again: completed_at and report_visit_date are kept, so the cycle is too.
--   * Applies to cycles ending on or after 30 November 2026; earlier cycles keep the old date rule.
-- This is the one place the rule lives; every report reads it from here.

ALTER TABLE engagements ADD COLUMN IF NOT EXISTS report_visit_date date;

-- Cycle that a date belongs to: the containing cycle; before the first → first; after the last → last.
CREATE OR REPLACE FUNCTION fn_cycle_for_date(p_campaign_id uuid, p_day date)
RETURNS campaign_cycles LANGUAGE sql STABLE AS $$
  SELECT cc.* FROM campaign_cycles cc
  WHERE cc.campaign_id = p_campaign_id
  ORDER BY (p_day >= cc.cycle_start AND p_day < cc.cycle_end) DESC,
           (cc.cycle_start <= p_day) DESC,
           CASE WHEN p_day >= cc.cycle_start AND p_day < cc.cycle_end THEN cc.cycle_number
                WHEN cc.cycle_start <= p_day THEN -cc.cycle_number
                ELSE cc.cycle_number END
  LIMIT 1
$$;

-- True when the 4-day rule applies to a cycle (cycle_end is the day AFTER the cycle's last day).
CREATE OR REPLACE FUNCTION fn_cycle_has_grace_rule(p_cycle_end date)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_cycle_end > DATE '2026-11-30'
$$;

-- One row per counted collaboration: the cycle it counts in and why (note).
CREATE OR REPLACE FUNCTION fn_campaign_counted_cycles(p_campaign_id uuid)
RETURNS TABLE (engagement_id uuid, cycle_number integer, note text)
LANGUAGE sql STABLE AS $$
  WITH last_cycle AS (
    SELECT cc.cycle_number, cc.cycle_end
    FROM campaign_cycles cc
    WHERE cc.campaign_id = p_campaign_id
    ORDER BY cc.cycle_number DESC LIMIT 1
  ),
  done AS (
    SELECT e.id,
           (e.completed_at AT TIME ZONE 'Asia/Kolkata')::date AS finished,
           COALESCE(e.report_visit_date, e.visit_completed_date) AS visit
    FROM engagements e
    WHERE e.campaign_id = p_campaign_id
      AND e.conversation_status = 'collaboration_complete'
      AND e.completed_at IS NOT NULL
      AND fn_engagement_deliverables_complete(e.id)
  )
  SELECT d.id,
         CASE
           WHEN d.visit IS NULL OR NOT fn_cycle_has_grace_rule(v.cycle_end) THEN f.cycle_number
           WHEN d.finished < v.cycle_end + 4 THEN v.cycle_number
           WHEN v.cycle_number = l.cycle_number OR d.finished >= l.cycle_end THEN l.cycle_number
           ELSE f.cycle_number
         END,
         CASE
           WHEN d.visit IS NULL THEN
             CASE WHEN fn_cycle_has_grace_rule(l.cycle_end) AND d.finished >= l.cycle_end + 4
                  THEN 'completed_late' END
           WHEN NOT fn_cycle_has_grace_rule(v.cycle_end) THEN NULL
           WHEN d.finished < v.cycle_end + 4 THEN NULL
           WHEN v.cycle_number = l.cycle_number OR d.finished >= l.cycle_end THEN 'completed_late'
           WHEN f.cycle_number > v.cycle_number THEN 'previous_cycle_visit'
         END
  FROM done d
  CROSS JOIN last_cycle l
  CROSS JOIN LATERAL fn_cycle_for_date(p_campaign_id, d.finished) f
  LEFT JOIN LATERAL fn_cycle_for_date(p_campaign_id, d.visit) v ON d.visit IS NOT NULL
$$;

-- Is an unfinished deliverable part of the "balance from previous cycles" when looking at the cycle
-- that starts on p_cycle_start? With a visit date it moves there only after the visit cycle's 4 days;
-- without one, the earlier rule (due date, else date added) still applies.
CREATE OR REPLACE FUNCTION fn_unfinished_in_balance(
  p_campaign_id uuid, p_visit date, p_due date, p_added timestamptz, p_cycle_start date, p_today date
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT CASE
              WHEN fn_cycle_has_grace_rule(v.cycle_end)
                THEN v.cycle_start < p_cycle_start AND p_today >= v.cycle_end + 4
            END
       FROM fn_cycle_for_date(p_campaign_id, p_visit) v
      WHERE p_visit IS NOT NULL AND v.cycle_end IS NOT NULL),
    COALESCE(p_due, (p_added AT TIME ZONE 'Asia/Kolkata')::date) < p_cycle_start
  )
$$;

-- completed_at is stamped once (fn_refresh_engagement_completion). Keep the visit date used for that
-- first count beside it, so reopening and completing again stays in the same cycle.
CREATE OR REPLACE FUNCTION fn_keep_report_visit_date()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL AND NEW.report_visit_date IS NULL THEN
    NEW.report_visit_date := NEW.visit_completed_date;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_engagement_report_visit_date ON engagements;
CREATE TRIGGER trg_engagement_report_visit_date
  BEFORE UPDATE ON engagements
  FOR EACH ROW EXECUTE FUNCTION fn_keep_report_visit_date();

-- Collaborations completed before this change. Only the new column is filled, so two engagement
-- triggers are paused: the completion guard (some older completed records no longer meet today's proof
-- rule, and any update to them would be rejected) and the "last updated" stamp.
ALTER TABLE engagements DISABLE TRIGGER trg_engagement_before;
ALTER TABLE engagements DISABLE TRIGGER trg_engagements_touch;
UPDATE engagements SET report_visit_date = visit_completed_date
 WHERE completed_at IS NOT NULL AND visit_completed_date IS NOT NULL;
ALTER TABLE engagements ENABLE TRIGGER trg_engagement_before;
ALTER TABLE engagements ENABLE TRIGGER trg_engagements_touch;

-- Stored per-cycle counts now come from the shared rule above (otherwise as in migration 029).
CREATE OR REPLACE FUNCTION recompute_campaign_metrics(p_campaign_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_target integer;
  v_completed integer;
  v_remaining integer;
  v_pct numeric(5,2);
  v_health campaign_health;
  v_cycle_id uuid;
BEGIN
  SELECT target_collaborations INTO v_target FROM campaigns WHERE id = p_campaign_id;

  IF EXISTS (SELECT 1 FROM campaign_cycles WHERE campaign_id = p_campaign_id) THEN
    WITH cycle_counts AS (
      SELECT r.cycle_number, count(*)::integer AS completed
      FROM fn_campaign_counted_cycles(p_campaign_id) r
      GROUP BY r.cycle_number
    ),
    cycle_values AS (
      SELECT cc.id, cc.target, coalesce(cnt.completed, 0) AS completed
      FROM campaign_cycles cc
      LEFT JOIN cycle_counts cnt ON cnt.cycle_number = cc.cycle_number
      WHERE cc.campaign_id = p_campaign_id
    )
    UPDATE campaign_cycles cc
       SET completed_collaborations = cv.completed,
           remaining_collaborations = CASE WHEN cv.target IS NULL OR cv.target = 0 THEN NULL
                                           ELSE greatest(0, cv.target - cv.completed) END,
           achievement_pct = CASE WHEN cv.target IS NULL OR cv.target = 0 THEN NULL
                                  ELSE round(100.0 * cv.completed / cv.target, 2) END,
           cycle_health = CASE WHEN cv.target IS NULL OR cv.target = 0 THEN 'not_set'::campaign_health
                               ELSE fn_campaign_health_for_target(cv.target, cv.completed) END
      FROM cycle_values cv
     WHERE cc.id = cv.id;

    v_cycle_id := fn_current_campaign_cycle_id(p_campaign_id);

    IF v_cycle_id IS NOT NULL THEN
      SELECT cc.completed_collaborations, cc.remaining_collaborations,
             cc.achievement_pct, cc.cycle_health
        INTO v_completed, v_remaining, v_pct, v_health
        FROM campaign_cycles cc
       WHERE cc.id = v_cycle_id;

      UPDATE campaigns
         SET completed_collaborations = v_completed,
             remaining_collaborations = v_remaining,
             achievement_pct = v_pct,
             campaign_health = v_health
       WHERE id = p_campaign_id;
      RETURN;
    END IF;
  END IF;

  -- Fallback when cycles are not materialized yet.
  SELECT count(*)::integer INTO v_completed
  FROM engagements e
  WHERE e.campaign_id = p_campaign_id
    AND e.conversation_status = 'collaboration_complete'
    AND fn_engagement_deliverables_complete(e.id);

  IF v_target IS NULL OR v_target = 0 THEN
    v_pct := NULL; v_remaining := NULL; v_health := 'not_set';
  ELSE
    v_pct := round(100.0 * v_completed / v_target, 2);
    v_remaining := greatest(0, v_target - v_completed);
    v_health := fn_campaign_health_for_target(v_target, v_completed);
  END IF;

  UPDATE campaigns
     SET completed_collaborations = v_completed,
         remaining_collaborations = v_remaining,
         achievement_pct          = v_pct,
         campaign_health          = v_health
   WHERE id = p_campaign_id;
END $$;

-- A new cycle starts with no edit to trigger a recompute: copy each campaign's current cycle onto the
-- campaign row (used by campaign cards, brands and the dashboard). Touches only rows that differ.
CREATE OR REPLACE FUNCTION fn_roll_campaign_progress()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v_changed integer;
BEGIN
  UPDATE campaigns cam
     SET completed_collaborations = cc.completed_collaborations,
         remaining_collaborations = cc.remaining_collaborations,
         achievement_pct = cc.achievement_pct,
         campaign_health = cc.cycle_health
    FROM campaign_cycles cc
   WHERE cc.id = fn_current_campaign_cycle_id(cam.id)
     AND (cam.completed_collaborations, cam.remaining_collaborations, cam.achievement_pct, cam.campaign_health)
         IS DISTINCT FROM
         (cc.completed_collaborations, cc.remaining_collaborations, cc.achievement_pct, cc.cycle_health);
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN v_changed;
END $$;

-- Apply the rule to existing campaigns.
SELECT recompute_campaign_metrics(id) FROM campaigns;
