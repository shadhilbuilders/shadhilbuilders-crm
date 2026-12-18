-- The call-back appointment (owner, 2026-12-18): a timestamp, not a date, because
-- "call me after 6" is an instruction and the dashboard's today list has to order
-- a 9am appointment ahead of an 8pm one.
--
-- Nullable and additive: every existing lead (including the RNR rows) has no
-- appointment, and none is invented for them. Only a rep moving a lead to
-- CALL_BACK writes one, and leaving that state clears it.
ALTER TABLE "Lead" ADD COLUMN "followUpAt" TIMESTAMP(3);

-- The dashboard counts and lists follow-ups by due date, and the inbox filters on
-- it. Only CALL_BACK rows carry a value, so this stays a small index.
CREATE INDEX "Lead_followUpAt_idx" ON "Lead"("followUpAt");
