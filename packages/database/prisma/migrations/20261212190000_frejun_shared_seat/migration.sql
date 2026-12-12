-- T-FREJUN-ROTA (2026-12-12): one shared FreJun seat can serve the whole org
-- while one telecaller dials at a time, by moving the account's registered
-- mobile to whoever is on duty. Four additive nullable columns; the FK is
-- ON DELETE SET NULL so soft-deleting a user cannot leave a rota pointing at
-- someone who no longer exists.

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "telephonyDutySyncedAt" TIMESTAMP(3),
ADD COLUMN     "telephonyDutyUserId" TEXT,
ADD COLUMN     "telephonySeatAgentId" TEXT,
ADD COLUMN     "telephonySeatEmail" TEXT;

-- AddForeignKey
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_telephonyDutyUserId_fkey" FOREIGN KEY ("telephonyDutyUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
