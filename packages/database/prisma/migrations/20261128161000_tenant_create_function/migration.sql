-- T-TENANT-TOKEN, part 2: creating a tenant is a privileged act, not a tenant-scoped one.
--
-- The first migration made `app.user_org_id` unforgeable, which broke organisation
-- creation: a policy judges Prisma's `INSERT ... RETURNING` by the SELECT policy too, and an
-- organisation that does not exist yet can have no `TenantKey` row, so `app_org_id()`
-- resolves to NULL and the insert is refused with 42501. The tests had been getting around
-- this by asserting the new org's id in `app.user_org_id` before creating it, which is the
-- self-asserted identity this whole change exists to remove.
--
-- The honest shape is one function that creates the organisation and its token together.
-- Two properties matter and both are asserted below:
--
--   1. It cannot touch an existing tenant. A token can never be minted or replaced for an
--      organisation that already exists, so a leaked application credential cannot upgrade
--      itself into another tenant. It can only create a new empty one, which is exactly
--      what signup already allowed through the open INSERT policy.
--   2. It is atomic. There is no window where an organisation exists without a token and
--      every page for it is silently empty.

CREATE OR REPLACE FUNCTION app_create_tenant(
  p_org        text,
  p_token      text,
  p_name       text,
  p_slug       text,
  p_created_by text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_org IS NULL OR btrim(p_org) = '' THEN
    RAISE EXCEPTION 'app_create_tenant: organisation id is required';
  END IF;
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RAISE EXCEPTION 'app_create_tenant: a tenant token is required';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'app_create_tenant: an organisation name is required';
  END IF;
  IF p_slug IS NULL OR btrim(p_slug) = '' THEN
    RAISE EXCEPTION 'app_create_tenant: an organisation slug is required';
  END IF;

  IF EXISTS (SELECT 1 FROM "Organization" WHERE id = p_org) THEN
    RAISE EXCEPTION 'app_create_tenant: organisation % already exists', p_org;
  END IF;
  IF EXISTS (SELECT 1 FROM "TenantKey" WHERE "organizationId" = p_org) THEN
    RAISE EXCEPTION 'app_create_tenant: a tenant token already exists for %', p_org;
  END IF;

  INSERT INTO "Organization" (id, name, slug, "createdBy", "createdAt", "updatedAt")
  VALUES (p_org, p_name, p_slug, p_created_by, now(), now());

  INSERT INTO "TenantKey" ("organizationId", token, "createdAt", "rotatedAt")
  VALUES (p_org, p_token, now(), now());

  RETURN p_org;
END
$$;

REVOKE ALL ON FUNCTION app_create_tenant(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_create_tenant(text, text, text, text, text) TO shadhil_app;

-- Same ownership rule as app_org_id(): it writes a FORCEd table, so a non-bypass owner would
-- see no rows and refuse every insert. Applied here only where the caller may hand it over;
-- scripts/rls-post-migrate.sql does it otherwise, and the assertion below says so loudly.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; ownership is set by owner-role-bootstrap.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand app_create_tenant() to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION app_create_tenant(text, text, text, text, text) OWNER TO shadhil_rls';
  END IF;
END
$$;
