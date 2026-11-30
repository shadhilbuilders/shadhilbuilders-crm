-- T-ORG / T-TENANT-TOKEN: the staff INSERT arm on OutboundMessage was the one
-- org comparison the 2026-11-28 sweep missed.
--
-- Policies.sql states the invariant plainly: EVERY policy is org-scoped, and
-- every org comparison is written as `= (SELECT app_org_id())` so it fails
-- closed when app.tenant_token does not match the org in app.user_org_id. The
-- staff INSERT policy was created on 2026-09-04, before T-ORG and before the
-- tenant token existed, and read only
--
--     current_setting('app.user_id', true) IS NOT NULL
--
-- so it accepted any authenticated actor stamping any organisation.
--
-- Measured on production 2026-11-30 as shadhil_app, holding the TEST org's
-- token and org with a real user id: INSERT ... VALUES (organizationId =
-- 'ceid01lpfe1esm8jwsxid41k28') returned INSERT 0 1. The row referenced a
-- production Message and production Lead. The caller could not read it back
-- (the SELECT arms are org-scoped), but the row existed, and the outbox cron
-- claims PENDING rows as CRON_SERVICE and sends them. So a token from one
-- tenant could queue a WhatsApp message inside another tenant.
--
-- The sibling policy outbound_insert_contact, added 2026-09-25, already carried
-- `"organizationId" = app_org_id()`. This makes the older one match it.
--
-- Safe for every application path: withRlsContext (packages/database/src/rls.ts)
-- refuses to open a transaction without an organisation and sets app.tenant_token
-- alongside it, throwing before the transaction if no token resolves. The cron's
-- own INSERT arm (outbound_cron_service_insert) is separate and already scoped.

DROP POLICY IF EXISTS outbound_insert_authenticated ON "OutboundMessage";

CREATE POLICY outbound_insert_authenticated ON "OutboundMessage"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_id', true) IS NOT NULL
    AND "organizationId" = (SELECT app_org_id())
  );
