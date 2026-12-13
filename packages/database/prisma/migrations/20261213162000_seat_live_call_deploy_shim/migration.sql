-- Deploy-window shim for 20261213160000_seat_live_call_per_status.
--
-- That migration drops the one-argument app_seat_live_call() and replaces it with
-- a three-bound version. Migrations here are applied by hand inside the API
-- container, not at boot, so there is always a window where the DATABASE has the
-- new function and the RUNNING IMAGE still calls the old signature. Without a
-- shim the seat read fails with `function app_seat_live_call(integer) does not
-- exist` and every agent in the office loses the dialler until the new image
-- lands.
--
-- The shim keeps the old call shape working by delegating to the new one with a
-- single bound for all three statuses, which is exactly the old semantics.
-- Remove it in a follow-up migration once no deployed image calls it.

CREATE OR REPLACE FUNCTION app_seat_live_call(p_max_age_ms INT)
RETURNS TABLE (
  call_id TEXT,
  user_id TEXT,
  user_name TEXT,
  lead_id TEXT,
  lead_name TEXT,
  direction TEXT,
  started_at TIMESTAMPTZ
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT *
  FROM app_seat_live_call(p_max_age_ms, p_max_age_ms, p_max_age_ms)
$$;

REVOKE ALL ON FUNCTION app_seat_live_call(INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_seat_live_call(INT) TO shadhil_app;
