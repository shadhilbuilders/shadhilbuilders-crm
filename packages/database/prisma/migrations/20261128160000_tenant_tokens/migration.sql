-- T-TENANT-TOKEN (2026-11-28): make `app.user_org_id` unforgeable.
--
-- Before this migration every one of the org comparisons in the schema read
-- `current_setting('app.user_org_id', true)`, and Postgres has no way to tell the
-- application apart from anyone else holding the same credential: whoever connects sets the
-- GUC. `packages/database/test/tenant-forgery.test.ts` pinned that, with 31, 158 and 66
-- leads readable across the three organisations by a role with no business seeing them.
--
-- After it, the org a policy compares against comes from `app_org_id()`, which returns the
-- org only when `app.tenant_token` matches that organisation's row here. Missing token,
-- wrong token and forged org all resolve to NULL, and `col = NULL` matches nothing.
--
-- The honest limit: this moves the secret from the connection string to the application
-- environment. A leaked DATABASE_URL alone no longer reads other tenants; a leaked app
-- environment still can, because it holds both. See docs/planning/TENANT-IDENTITY.md.

-- ── 1. The table the token is checked against ───────────────────────────────
CREATE TABLE "TenantKey" (
    "organizationId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rotatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TenantKey_pkey" PRIMARY KEY ("organizationId")
);

ALTER TABLE "TenantKey"
  ADD CONSTRAINT "TenantKey_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- FORCED with deliberately zero policies: the application role reads nothing from this
-- table, ever, and cannot mint a token for an organisation it holds no secret for.
ALTER TABLE "TenantKey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TenantKey" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "TenantKey" FROM PUBLIC;

-- ── 2. The resolver every policy now calls ──────────────────────────────────
CREATE OR REPLACE FUNCTION app_org_id()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_org   text := current_setting('app.user_org_id', true);
  v_token text := current_setting('app.tenant_token', true);
BEGIN
  -- Fail-closed on every incomplete state, including the cron and seed paths that carry an
  -- org without a token until they are given one.
  IF v_org IS NULL OR v_org = '' OR v_token IS NULL OR v_token = '' THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM "TenantKey" k
     WHERE k."organizationId" = v_org
       AND k."token" = v_token
  ) THEN
    RETURN v_org;
  END IF;

  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION app_org_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_org_id() TO shadhil_app;

-- The function reads a FORCEd table, so its owner must bypass RLS or it would see zero rows
-- and return NULL forever, which would blank every page in the product. `shadhil_rls` owns
-- the other DEFINER helpers for exactly this reason.
--
-- Migrations run as `shadhil_owner`, which is deliberately NOT a member of `shadhil_rls`
-- (membership would let the migration credential SET ROLE into a bypass and undo the owner
-- split), so this only takes effect where the caller is allowed to hand the function over:
-- a superuser run, as in a fresh bootstrap. Everywhere else `scripts/rls-post-migrate.sql`
-- does it immediately after `migrate deploy`, which is wired into the deploy workflow.
-- Until that runs the function returns NULL and every page is empty: the ordering is not a
-- nicety.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; ownership is set by owner-role-bootstrap.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand app_org_id() to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION app_org_id() OWNER TO shadhil_rls';
    RAISE NOTICE 'app_org_id() owned by shadhil_rls';
  END IF;
END
$$;

-- ── 3. Rewrite every policy that reads the forgeable GUC ────────────────────
-- Written as a catalogue walk rather than 128 hand-copied policy bodies: the change is the
-- same substitution everywhere, and a walk cannot miss one or drift from the file. The
-- regenerated `prisma/rls/policies.sql` carries the same predicate for fresh installs and
-- for `pnpm db:policies`.
DO $$
DECLARE
  p           record;
  v_qual      text;
  v_check     text;
  v_rewritten int := 0;
BEGIN
  FOR p IN
    SELECT * FROM pg_policies
     WHERE schemaname = 'public'
       AND (coalesce(qual, '') LIKE '%app.user_org_id%'
            OR coalesce(with_check, '') LIKE '%app.user_org_id%')
     ORDER BY tablename, policyname
  LOOP
    v_qual := replace(
                replace(coalesce(p.qual, ''),
                        'current_setting(''app.user_org_id''::text, true)', '(SELECT app_org_id())'),
                'current_setting(''app.user_org_id'', true)', '(SELECT app_org_id())');
    v_check := replace(
                 replace(coalesce(p.with_check, ''),
                         'current_setting(''app.user_org_id''::text, true)', '(SELECT app_org_id())'),
                 'current_setting(''app.user_org_id'', true)', '(SELECT app_org_id())');

    IF p.qual IS NOT NULL THEN
      EXECUTE format('ALTER POLICY %I ON public.%I USING (%s)',
                     p.policyname, p.tablename, v_qual);
    END IF;
    IF p.with_check IS NOT NULL THEN
      EXECUTE format('ALTER POLICY %I ON public.%I WITH CHECK (%s)',
                     p.policyname, p.tablename, v_check);
    END IF;

    v_rewritten := v_rewritten + 1;
  END LOOP;

  RAISE NOTICE 'tenant tokens: rewrote % policies to resolve the org through app_org_id()',
               v_rewritten;
END
$$;

-- ── 4. Assert the change actually landed ────────────────────────────────────
DO $$
DECLARE
  leftover int;
  guarded  int;
BEGIN
  SELECT count(*) INTO leftover FROM pg_policies
   WHERE schemaname = 'public'
     AND (coalesce(qual, '') LIKE '%app.user_org_id%'
          OR coalesce(with_check, '') LIKE '%app.user_org_id%');
  IF leftover > 0 THEN
    RAISE EXCEPTION '% policies still read the forgeable GUC', leftover;
  END IF;

  SELECT count(*) INTO guarded FROM pg_policies
   WHERE schemaname = 'public'
     AND (coalesce(qual, '') LIKE '%app_org_id()%'
          OR coalesce(with_check, '') LIKE '%app_org_id()%');
  IF guarded = 0 THEN
    RAISE EXCEPTION 'no policy calls app_org_id(); the rewrite did nothing';
  END IF;

  RAISE NOTICE 'tenant tokens proven: 0 policies on the raw GUC, % on app_org_id()', guarded;
END
$$;
