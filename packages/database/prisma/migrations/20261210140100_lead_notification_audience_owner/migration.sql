-- T-LEAD-AUDIENCE, part 2: ownership.
--
-- The function reads "User" and "TeamMember", which are RLS-scoped. Defining it
-- as SECURITY DEFINER is not enough on its own: security definer means "run as
-- the owner", so the body inherits whatever the OWNER may read. Migrations run
-- as shadhil_owner, which does NOT bypass RLS, so the JOIN to "User" was
-- filtered down to the caller's own row and the function returned zero audience
-- members for every lead - a silent no-op that looks exactly like "nobody to
-- notify".
--
-- Hand it to shadhil_rls (BYPASSRLS), same as app_org_id(), app_create_tenant()
-- and site_update_buyer(). Tenant isolation then rests on the explicit
-- `l."organizationId" = current_setting('app.user_org_id', true)` guard inside
-- the body, which is why that guard is not optional.
--
-- Guarded exactly like 20261128160000_tenant_tokens: a database without the
-- shadhil_rls role (a plain local Postgres) must not fail the migration.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; lead_notification_audience ownership is set by owner-role-bootstrap.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand lead_notification_audience() to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION lead_notification_audience(text) OWNER TO shadhil_rls';
    RAISE NOTICE 'lead_notification_audience() owned by shadhil_rls';
  END IF;
END
$$;
