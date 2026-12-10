-- CreateEnum
CREATE TYPE "CallDirection" AS ENUM ('OUTBOUND', 'INBOUND');

-- CreateEnum
CREATE TYPE "CallStatus" AS ENUM ('INITIATING', 'RINGING', 'ANSWERED', 'COMPLETED', 'MISSED', 'FAILED', 'BUSY');

-- CreateEnum
CREATE TYPE "RecordingStatus" AS ENUM ('NONE', 'PENDING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "telephonyDid" TEXT,
ADD COLUMN     "telephonyEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "frejunAgentId" TEXT;

-- CreateTable
CREATE TABLE "Call" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "userId" TEXT,
    "direction" "CallDirection" NOT NULL,
    "status" "CallStatus" NOT NULL DEFAULT 'INITIATING',
    "provider" TEXT NOT NULL DEFAULT 'FREJUN',
    "providerCallId" TEXT,
    "fromNumber" TEXT NOT NULL,
    "toNumber" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "durationSec" INTEGER,
    "recordingStatus" "RecordingStatus" NOT NULL DEFAULT 'NONE',
    "recordingKey" TEXT,
    "recordingAttempts" INTEGER NOT NULL DEFAULT 0,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Call_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Call_providerCallId_key" ON "Call"("providerCallId");

-- CreateIndex
CREATE INDEX "Call_leadId_createdAt_idx" ON "Call"("leadId", "createdAt");

-- CreateIndex
CREATE INDEX "Call_organizationId_status_idx" ON "Call"("organizationId", "status");

-- CreateIndex
CREATE INDEX "Call_recordingStatus_startedAt_idx" ON "Call"("recordingStatus", "startedAt");

-- AddForeignKey
ALTER TABLE "Call" ADD CONSTRAINT "Call_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Call" ADD CONSTRAINT "Call_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Call" ADD CONSTRAINT "Call_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Telephony slice 1: privileges, locks and RLS ──────────────────────────
-- Written in the SAME migration as the table, per the repo's rule: a table that
-- exists without its policy is a table shadhil_app can read across tenants.
GRANT SELECT, INSERT, UPDATE, DELETE ON "Call" TO shadhil_app;

-- The two locks the service cannot provide on its own. A check-then-insert in
-- Node loses a race between two clicks 50ms apart; a partial unique index does
-- not. The service translates 23505 into LEAD_BUSY / AGENT_BUSY.
CREATE UNIQUE INDEX "Call_one_active_per_lead"
  ON "Call" ("leadId")
  WHERE "status" IN ('INITIATING', 'RINGING', 'ANSWERED');

CREATE UNIQUE INDEX "Call_one_active_per_agent"
  ON "Call" ("userId")
  WHERE "status" IN ('INITIATING', 'RINGING', 'ANSWERED');

ALTER TABLE "Call" ENABLE ROW LEVEL SECURITY;
-- FORCE, not just ENABLE: test/rls-force.test.ts fails any table that enables
-- RLS without forcing it, because the owner would otherwise bypass policies.
ALTER TABLE "Call" FORCE ROW LEVEL SECURITY;

-- Visible through the parent Lead, exactly like Activity.
CREATE POLICY call_select_team ON "Call"
  FOR SELECT
  USING (
    "Call"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Call"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'ADMIN')
          OR (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

CREATE POLICY call_insert_team ON "Call"
  FOR INSERT
  WITH CHECK (
    "Call"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Call"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'ADMIN')
          OR (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- An agent may only touch their OWN call row (placement writes providerCallId,
-- a failed placement writes FAILED). Nobody edits another agent's call.
CREATE POLICY call_update_owner ON "Call"
  FOR UPDATE
  USING (
    "Call"."organizationId" = (SELECT app_org_id())
    AND "Call"."userId" = current_setting('app.user_id', true)
  )
  WITH CHECK (
    "Call"."organizationId" = (SELECT app_org_id())
    AND "Call"."userId" = current_setting('app.user_id', true)
  );

CREATE POLICY call_update_cron_service ON "Call"
  FOR UPDATE
  USING (
    "Call"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  )
  WITH CHECK (
    "Call"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );

CREATE POLICY call_insert_cron_service ON "Call"
  FOR INSERT
  WITH CHECK (
    "Call"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );
