-- CALL-BACK REMINDERS (owner, 2026-12-18): the once-only stamp for a follow-up
-- reminder, so the cron that pages the lead owner and the team manager cannot
-- send twice for the same appointment. Nullable and additive: every existing row
-- is "never reminded", which is exactly right for rows written before the column.
ALTER TABLE "Lead" ADD COLUMN "followUpNotifiedAt" TIMESTAMP(3);

-- The cron scan is `followUpAt <= now() AND followUpNotifiedAt IS NULL`, and the
-- same column is filtered when a lead's appointment is rewritten. Indexed because
-- the scan runs every minute on every organization.
CREATE INDEX "Lead_followUpNotifiedAt_idx" ON "Lead"("followUpNotifiedAt");
