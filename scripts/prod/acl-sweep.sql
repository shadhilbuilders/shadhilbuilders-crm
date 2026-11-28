-- acl-sweep: move the cutover's ACL record out of the application schema.
--
-- `public._owner_split_acl` holds the (object, grantee, privileges) rows that
-- owner-rollback.sql replays. Dropping it would make the rollback guess, and a rollback that
-- guesses was already measured to hand out DELETE on tables the app never had.
--
-- So it is not dropped. It moves to `shadhil_ops`, a schema no application role can reach,
-- which takes it out of `public` where it was showing up in fingerprints, drift checks and
-- every grant listing of the app schema.
--
-- Usage: psql -U shadhil -d shadhil_crm -v ON_ERROR_STOP=1 -f acl-sweep.sql
\set ON_ERROR_STOP on

DO $$
DECLARE
  r record;
  moved bigint;
BEGIN
  IF to_regclass('public._owner_split_acl') IS NULL THEN
    RAISE NOTICE 'no public._owner_split_acl; nothing to move';
    RETURN;
  END IF;

  CREATE SCHEMA IF NOT EXISTS shadhil_ops;
  EXECUTE 'ALTER SCHEMA shadhil_ops OWNER TO shadhil_owner';
  EXECUTE 'REVOKE ALL ON SCHEMA shadhil_ops FROM PUBLIC';

  SELECT count(*) INTO moved FROM public._owner_split_acl;
  EXECUTE 'ALTER TABLE public._owner_split_acl SET SCHEMA shadhil_ops';
  EXECUTE 'ALTER TABLE shadhil_ops._owner_split_acl OWNER TO shadhil_owner';
  EXECUTE 'REVOKE ALL ON shadhil_ops._owner_split_acl FROM PUBLIC';

  -- Only revoke from roles that exist: `shadhil_test` is a suite-only role and is absent in
  -- production, which is exactly how a hard-coded list fails halfway through.
  FOR r IN
    SELECT rolname FROM pg_roles
     WHERE rolname IN ('shadhil_app', 'shadhil_seed', 'shadhil_test', 'studio_ro')
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA shadhil_ops FROM %I', r.rolname);
  END LOOP;

  RAISE NOTICE 'moved % recorded ACL rows out of public into shadhil_ops', moved;
END
$$;
