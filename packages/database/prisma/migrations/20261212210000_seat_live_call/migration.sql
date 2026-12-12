-- T-SEAT-LOCK (2026-12-12): what is on the shared FreJun line right now.
--
-- WHY THIS IS NOT A PLAIN SELECT. `call_select_team` (20261211060000) only lets a
-- TELECALLER read calls on leads they own or co-own. A seat lock read from that
-- context reports "free" while a colleague is mid-call, so the Call button stays
-- enabled for exactly the people the lock exists for, and the 409 guard in
-- calls.service is blind for them too. This helper answers the one question the
-- CRM needs, scoped to the caller's own organization, without widening the row
-- policy and without handing any staff user a new read surface.
--
-- It returns names, ids and a direction. Phone numbers stay in the Call row.
--
-- The age bound is a parameter, not a literal: SEAT_CALL_MAX_AGE_MS in
-- packages/api-types stays the single source of truth, and a terminal webhook
-- that never arrives must not lock the office past it.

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
    AND c."status" IN ('INITIATING', 'RINGING', 'ANSWERED')
    AND c."startedAt" > now() - make_interval(secs => p_max_age_ms / 1000.0)
  ORDER BY c."startedAt" DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION app_seat_live_call(INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_seat_live_call(INT) TO shadhil_app;

-- The function reads a FORCEd table ("Call"), so its owner must bypass RLS or it
-- answers with the CALLER's visibility - a telecaller would get "free" while a
-- colleague was on the line, which is the bug this helper exists to fix. Same
-- guarded handover as app_org_id(): migrations run as shadhil_owner, which is not
-- a member of shadhil_rls, so on managed installs scripts/rls-post-migrate.sql
-- performs it right after deploy.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; ownership is set by owner-role-bootstrap.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand app_seat_live_call() to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION app_seat_live_call(INT) OWNER TO shadhil_rls';
    RAISE NOTICE 'app_seat_live_call() owned by shadhil_rls';
  END IF;
END
$$;
