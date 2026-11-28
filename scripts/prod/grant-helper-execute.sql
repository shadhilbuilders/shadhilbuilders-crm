-- Give a read-only consumer role the EXECUTE it needs to evaluate policies.
--
-- Since the owner cutover revoked PUBLIC EXECUTE on the SECURITY DEFINER helpers, any role
-- that queries a FORCEd table without BYPASSRLS fails with
-- "42501 permission denied for function team_member_exists" before it can even see an empty
-- result. With BYPASSRLS the policies were skipped, so the missing grant was invisible.
--
-- Usage: psql -U shadhil -d shadhil_crm -v ON_ERROR_STOP=1 \
--          -v role=studio_ro -f grant-helper-execute.sql
\set ON_ERROR_STOP on

-- psql does not interpolate variables inside dollar-quoted bodies, so the role travels
-- through a session setting instead of a literal.
SELECT set_config('app.grant_role', :'role', false);

DO $$
DECLARE
  r record;
  target text := current_setting('app.grant_role');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target) THEN
    RAISE EXCEPTION 'role % does not exist', target;
  END IF;
  FOR r IN
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO %I', r.proname, r.args, target);
  END LOOP;
  RAISE NOTICE 'granted EXECUTE on every SECURITY DEFINER helper to %', target;
END
$$;
