-- Agreed 2026-12-01: the 4-day rule applies to every cycle ending on or after 1 November 2026
-- (it started from 30 November in migration 039). Cycles that ended in October or earlier keep the old rule.
-- cycle_end is the day AFTER the cycle's last day.
CREATE OR REPLACE FUNCTION fn_cycle_has_grace_rule(p_cycle_end date)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_cycle_end > DATE '2026-11-01'
$$;

-- Recount existing campaigns (campaign and cycle totals only; engagements are not touched).
SELECT recompute_campaign_metrics(id) FROM campaigns;
