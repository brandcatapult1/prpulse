CREATE OR REPLACE FUNCTION fn_cycle_has_grace_rule(p_cycle_end date)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_cycle_end > DATE '2026-11-30'
$$;

SELECT recompute_campaign_metrics(id) FROM campaigns;
