-- 2026-12-14 - a read position is personal, not a privilege.
--
-- WHY
-- `20260925110000_wa_inbox_rls` gated INSERT and UPDATE on
-- `app.user_role IN ('ADMIN','OWNER','MANAGER')`, and gated the contact-thread
-- SELECT the same way. Unread is per-user by design, so that gate protected
-- nothing and broke the feature for the two roles that actually answer
-- customers: a TELECALLER or SALES_EXEC could never write their own read
-- position. Every insert was rejected by the policy:
--
--   Database error. Code: 42501. new row violates row-level security policy
--   for table "ChatReadState"     (POST /api/chat/read -> 400)
--
-- so the badge never cleared for them. It went unnoticed because the only rows
-- that ever landed were written by an OWNER-role test account, and an existing
-- row is updated through the same privileged path.
--
-- WHAT THIS DOES
-- Replaces the four policies with three that ask the only question that matters:
-- is this row mine, and does the thread it points at belong to my org? No role
-- gate anywhere. A user still cannot read or write another user's row, and
-- still cannot point a row at a lead or contact outside their org, so the
-- isolation the old policies provided is intact and the missing case is closed.
--
-- The contact branch mirrors the contact table's own visibility rule: a claimed
-- contact belongs to one org, and an unclaimed one (organizationId IS NULL, the
-- T-ORG case) is only visible to ADMIN/OWNER/MANAGER. Storing a read position
-- for a thread you cannot see would be meaningless, so the policy asks the same
-- question the contact policy asks rather than being more generous than it.
--
-- SELECT keeps a row visible only when its thread resolves inside the caller's
-- org. That is what makes an unread count correct rather than merely nonzero.

DROP POLICY IF EXISTS chat_read_state_own_lead ON "ChatReadState";
DROP POLICY IF EXISTS chat_read_state_own_contact ON "ChatReadState";
DROP POLICY IF EXISTS chat_read_state_own_insert ON "ChatReadState";
DROP POLICY IF EXISTS chat_read_state_own_update ON "ChatReadState";
-- Re-runnable: a hand-applied migration must survive being applied twice (the
-- local and test databases are patched by hand during a fix loop).
DROP POLICY IF EXISTS chat_read_state_own_select ON "ChatReadState";

-- The thread belongs to the caller's org (and, for a contact, is either claimed
-- by that org or still unclaimed). Shared by all three verbs so they cannot
-- drift apart.
CREATE POLICY chat_read_state_own_select ON "ChatReadState"
  FOR SELECT
  USING (
    "ChatReadState"."userId" = current_setting('app.user_id', true)
    AND (
      (
        "ChatReadState"."leadId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "Lead" l
          WHERE l.id = "ChatReadState"."leadId"
            AND l."organizationId" = app_org_id()
        )
      )
      OR (
        "ChatReadState"."contactId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "WhatsappUnknownContact" c
          WHERE c.id = "ChatReadState"."contactId"
            AND (c."organizationId" = app_org_id()
                 OR (c."organizationId" IS NULL
                     AND current_setting('app.user_role', true)
                         IN ('ADMIN', 'OWNER', 'MANAGER')))
        )
      )
    )
  );

CREATE POLICY chat_read_state_own_insert ON "ChatReadState"
  FOR INSERT
  WITH CHECK (
    "ChatReadState"."userId" = current_setting('app.user_id', true)
    AND (
      (
        "ChatReadState"."leadId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "Lead" l
          WHERE l.id = "ChatReadState"."leadId"
            AND l."organizationId" = app_org_id()
        )
      )
      OR (
        "ChatReadState"."contactId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "WhatsappUnknownContact" c
          WHERE c.id = "ChatReadState"."contactId"
            AND (c."organizationId" = app_org_id()
                 OR (c."organizationId" IS NULL
                     AND current_setting('app.user_role', true)
                         IN ('ADMIN', 'OWNER', 'MANAGER')))
        )
      )
    )
  );

CREATE POLICY chat_read_state_own_update ON "ChatReadState"
  FOR UPDATE
  USING (
    "ChatReadState"."userId" = current_setting('app.user_id', true)
    AND (
      (
        "ChatReadState"."leadId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "Lead" l
          WHERE l.id = "ChatReadState"."leadId"
            AND l."organizationId" = app_org_id()
        )
      )
      OR (
        "ChatReadState"."contactId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "WhatsappUnknownContact" c
          WHERE c.id = "ChatReadState"."contactId"
            AND (c."organizationId" = app_org_id()
                 OR (c."organizationId" IS NULL
                     AND current_setting('app.user_role', true)
                         IN ('ADMIN', 'OWNER', 'MANAGER')))
        )
      )
    )
  )
  WITH CHECK (
    "ChatReadState"."userId" = current_setting('app.user_id', true)
  );
