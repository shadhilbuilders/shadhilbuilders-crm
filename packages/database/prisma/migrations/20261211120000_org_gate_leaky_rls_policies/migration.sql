-- Org-gate the RLS policies that never got the tenant predicate (2026-12-11).
--
-- A live sweep of pg_policy found ten policies on org-bearing tables whose
-- USING / WITH CHECK expression checks only app.user_role. Because the tables
-- are FORCE ROW LEVEL SECURITY and every request runs as shadhil_app, that
-- made the rows of EVERY organization visible to an admin-class user of any
-- organization. Measured on production before this migration: the
-- shadhil-builders owner's context returned 129 units and 5 phases while the
-- org itself held 2 and 1.
--
-- Fixed here, by adding `"organizationId" = (SELECT app_org_id())` next to the
-- role check that already existed. app_org_id() is the token-checked helper:
-- it returns the org only when app.tenant_token matches that org's TenantKey
-- row, so an unset or forged token yields NULL and matches nothing
-- (fail-closed). withRlsContext sets both GUCs on every call, including the
-- crons (cronContextFor) and the anonymous feedback endpoint.
--
-- Role lists are unchanged; this migration only adds the tenant axis.
-- Policies already org-gated (unit_update_admin, phase_update_admin,
-- phase_select_customer, phase_select_team_member, project_select_*, ...) are
-- untouched.
--
-- outbound_select_team is not in this list: its EXISTS runs against "Lead",
-- whose own SELECT policies are org-gated, so it cannot leak another org's
-- rows. (Its manager arm still reads app.user_team_id, a GUC that
-- withRlsContext stopped setting at the T-TEAM-AUTHORITATIVE cutover; that is
-- a separate visibility bug, not a tenant leak.)

-- ── Phase ──────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS phase_select_any_authenticated ON "Phase";
CREATE POLICY phase_select_any_authenticated ON "Phase"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

DROP POLICY IF EXISTS phase_insert_admin ON "Phase";
CREATE POLICY phase_insert_admin ON "Phase"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  );

DROP POLICY IF EXISTS phase_delete_admin ON "Phase";
CREATE POLICY phase_delete_admin ON "Phase"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Unit ───────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS unit_select_any_authenticated ON "Unit";
CREATE POLICY unit_select_any_authenticated ON "Unit"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

DROP POLICY IF EXISTS unit_insert_admin ON "Unit";
CREATE POLICY unit_insert_admin ON "Unit"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

DROP POLICY IF EXISTS unit_delete_admin ON "Unit";
CREATE POLICY unit_delete_admin ON "Unit"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── ProjectOption ──────────────────────────────────────────────────────────
DROP POLICY IF EXISTS projectoption_select_any_authenticated ON "ProjectOption";
CREATE POLICY projectoption_select_any_authenticated ON "ProjectOption"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

DROP POLICY IF EXISTS projectoption_insert_manager ON "ProjectOption";
CREATE POLICY projectoption_insert_manager ON "ProjectOption"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  );

DROP POLICY IF EXISTS projectoption_delete_manager ON "ProjectOption";
CREATE POLICY projectoption_delete_manager ON "ProjectOption"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── OutboundMessage ────────────────────────────────────────────────────────
DROP POLICY IF EXISTS outbound_delete_admin ON "OutboundMessage";
CREATE POLICY outbound_delete_admin ON "OutboundMessage"
  FOR DELETE
  USING (
    (
      current_setting('app.user_role', true) = 'ADMIN'
      OR current_setting('app.user_role', true) = 'CRON_SERVICE'
    )
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Feedback ───────────────────────────────────────────────────────────────
-- The anonymous submit path stamps the row with PUBLIC_ORG_ID and opens its
-- RLS context with the same org, so the predicate matches; it now also stops
-- PUBLIC_API from writing feedback into a different tenant.
DROP POLICY IF EXISTS feedback_insert_public_api ON "Feedback";
CREATE POLICY feedback_insert_public_api ON "Feedback"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'PUBLIC_API'
    AND "organizationId" = (SELECT app_org_id())
  );
