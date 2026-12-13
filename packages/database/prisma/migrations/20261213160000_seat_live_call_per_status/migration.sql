-- T-SEAT-LOCK follow-up (2026-12-13): the live-call age bound is per status.
--
-- The single `p_max_age_ms` bound was wrong in both directions, measured on a
-- local stack where FreJun's webhooks could not reach the machine:
--
--   * a click-to-call whose webhooks never arrived sat INITIATING and held the
--     shared line for the entire bound (10 minutes), so the Call button read
--     "On a call" long after the phone had rung out;
--   * an ANSWERED call that ran past that same bound stopped counting as live
--     while two people were still talking, so a colleague could dial into it.
--
-- The bound is now a property of the status:
--   INITIATING  90s  - the provider should say RINGING within seconds of the
--                      placement POST; if it has not, nothing is in flight.
--   RINGING    120s  - no unanswered ring is still alive after two minutes.
--   ANSWERED     4h  - a runaway guard only; a real conversation is never swept.
--
-- The old one-argument function is dropped rather than overloaded: a caller that
-- passes one bound has to choose a status bound, and leaving the old signature in
-- place would let that mistake compile.

DROP FUNCTION IF EXISTS app_seat_live_call(INT);

CREATE OR REPLACE FUNCTION app_seat_live_call(
  p_initiating_ms INT,
  p_ringing_ms INT,
  p_answered_ms INT
)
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
  SELECT
    c."id",
    c."userId",
    u."name",
    c."leadId",
    l."name",
    c."direction"::TEXT,
    c."startedAt"
  FROM "Call" c
  LEFT JOIN "User" u ON u."id" = c."userId"
  LEFT JOIN "Lead" l ON l."id" = c."leadId"
  WHERE c."organizationId" = current_setting('app.user_org_id', true)
    AND (
      (c."status" = 'INITIATING' AND c."startedAt" > now() - make_interval(secs => p_initiating_ms / 1000.0))
      OR (c."status" = 'RINGING' AND c."startedAt" > now() - make_interval(secs => p_ringing_ms / 1000.0))
      OR (c."status" = 'ANSWERED' AND c."startedAt" > now() - make_interval(secs => p_answered_ms / 1000.0))
    )
  ORDER BY c."startedAt" DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app_seat_live_call(INT, INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_seat_live_call(INT, INT, INT) TO shadhil_app;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; ownership is set by owner-role-bootstrap.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand app_seat_live_call() to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION app_seat_live_call(INT, INT, INT) OWNER TO shadhil_rls';
    RAISE NOTICE 'app_seat_live_call(INT, INT, INT) owned by shadhil_rls';
  END IF;
END
$$;
