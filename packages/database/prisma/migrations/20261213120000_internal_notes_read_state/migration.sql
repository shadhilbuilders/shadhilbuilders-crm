-- 2026-12-13 - internal notes (Messages) read state, separate from WhatsApp.
--
-- WHY
-- `ChatReadState` was one row per (user, thread) with NO notion of which of the
-- two threads over the same Message table it meant: kind = CUSTOMER (WhatsApp
-- with the buyer) and kind = INTERNAL (staff notes about the lead). Opening the
-- WhatsApp pane wrote a read position that cleared the internal-notes badge,
-- and reading a note cleared the WhatsApp badge. Both unread counts were
-- therefore wrong the moment the second thread existed.
--
-- WHAT THIS DOES (additive only; no data rewrite)
--   1. Adds `ChatReadState.kind` (MessageKind, NOT NULL DEFAULT 'CUSTOMER').
--      Existing rows were all WhatsApp reads, so the default is exactly right.
--   2. Replaces the two partial unique indexes so the key is
--      (userId, leadId, kind) / (userId, contactId, kind). Without this, the
--      first INTERNAL read would overwrite the CUSTOMER row (the old unique key
--      still covers both) instead of adding a second row.
--   3. Adds `Message(organizationId, kind, createdAt)` for the kind-first inbox
--      list and totals, which would otherwise scan every Message row in the org.
--
-- SAFETY ON EXISTING ROWS
-- The column is added with a constant default, so every existing row gets
-- 'CUSTOMER' and the widened unique keys stay satisfied (adding a constant to a
-- key cannot introduce a duplicate). Both index swaps run in one transaction,
-- so there is never a window without a uniqueness guarantee.
--
-- `chat_read_state_thread_exactly_one` is unchanged: this migration does not
-- touch which thread column is set.

-- ── 1. ChatReadState.kind ────────────────────────────────────────────────────

ALTER TABLE "ChatReadState"
  ADD COLUMN "kind" "MessageKind" NOT NULL DEFAULT 'CUSTOMER';

-- ── 2. Widen the partial unique indexes to include kind ────────────────────

DROP INDEX IF EXISTS "chat_read_state_user_lead_key";
DROP INDEX IF EXISTS "chat_read_state_user_contact_key";

CREATE UNIQUE INDEX "chat_read_state_user_lead_key"
  ON "ChatReadState"("userId", "leadId", "kind") WHERE "leadId" IS NOT NULL;

CREATE UNIQUE INDEX "chat_read_state_user_contact_key"
  ON "ChatReadState"("userId", "contactId", "kind") WHERE "contactId" IS NOT NULL;

-- ── 3. Message: kind-first inbox index ──────────────────────────────────────

CREATE INDEX "Message_organizationId_kind_createdAt_idx"
  ON "Message"("organizationId", "kind", "createdAt");
