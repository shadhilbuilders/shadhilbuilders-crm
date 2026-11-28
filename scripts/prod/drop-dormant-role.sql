-- Drop a dormant login role, with the two checks that make it safe to do in production.
--
-- Guards before it removes anything:
--   1. no live session as that role, so nothing is mid-query
--   2. it owns no relation, so nothing needs REASSIGN first
-- then DROP OWNED (which revokes every privilege it holds) and DROP ROLE.
--
-- Usage: psql -U shadhil -d shadhil_crm -v ON_ERROR_STOP=1 -v role=studio_ro -f drop-dormant-role.sql
\set ON_ERROR_STOP on

SELECT set_config('app.drop_role', :'role', false);

DO $$
DECLARE
  target text := current_setting('app.drop_role');
  live int;
  owned int;
  table_grants int;
  fn_grants int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target) THEN
    RAISE NOTICE 'role % does not exist; nothing to drop', target;
    RETURN;
  END IF;

  SELECT count(*) INTO live FROM pg_stat_activity WHERE usename = target;
  IF live > 0 THEN
    RAISE EXCEPTION 'role % has % live session(s); refusing to drop under traffic', target, live;
  END IF;

  SELECT count(*) INTO owned
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE pg_get_userbyid(c.relowner) = target;
  IF owned > 0 THEN
    RAISE EXCEPTION 'role % owns % relation(s); REASSIGN OWNED first', target, owned;
  END IF;

  SELECT count(*) INTO table_grants
    FROM information_schema.table_privileges WHERE grantee = target;
  SELECT count(*) INTO fn_grants
    FROM information_schema.routine_privileges WHERE grantee = target;

  RAISE NOTICE 'dropping %: 0 sessions, 0 owned relations, % table and % function grants to revoke',
               target, table_grants, fn_grants;

  EXECUTE format('DROP OWNED BY %I', target);
  EXECUTE format('DROP ROLE %I', target);
  RAISE NOTICE 'dropped %', target;
END
$$;
