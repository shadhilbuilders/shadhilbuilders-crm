-- T-FREJUN-ROTA (2026-12-12): the rota stopped being a vendor transfer.
--
-- Verified against the live FreJun account: on an INR plan placement is refused
-- unless browser calling is on, and with it on the agent leg is the browser
-- softphone. There is no mobile leg to move, so the account is shared by login
-- and this column is the CRM's record of who is holding it, not a provider
-- confirmation. Rename it so nobody reads it as one.
ALTER TABLE "Organization" RENAME COLUMN "telephonyDutySyncedAt" TO "telephonyDutyMarkedAt";
