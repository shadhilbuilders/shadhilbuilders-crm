-- FreJunCredential: one OAuth credential per (organisation, user), for the
-- in-CRM softphone (2026-12-12).
--
-- The tokens mint telephony on the organisation's FreJun account, so they are
-- NOT stored on "User". "User" is the one table with no RLS policy in this
-- schema, and shadhil_app holds full DML on it: a token there is readable by any
-- code path that reads a user row. This table is FORCED RLS with a policy that
-- only ever exposes the caller's own row.
--
-- Columns holding tokens are AES-256-GCM ciphertext (`v1:<iv>:<tag>:<ct>`,
-- see apps/backend/src/telephony/token-crypto.ts). Plaintext never reaches
-- Postgres and no column here is ever selected into a DTO.

CREATE TABLE "FreJunCredential" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "frejunEmail" TEXT NOT NULL,
    "accessTokenEnc" TEXT NOT NULL,
    "refreshTokenEnc" TEXT NOT NULL,
    "accessExpiresAt" TIMESTAMP(3) NOT NULL,
    "scope" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FreJunCredential_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FreJunCredential_organizationId_userId_key"
    ON "FreJunCredential"("organizationId", "userId");

CREATE INDEX "FreJunCredential_organizationId_idx"
    ON "FreJunCredential"("organizationId");

ALTER TABLE "FreJunCredential"
    ADD CONSTRAINT "FreJunCredential_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FreJunCredential"
    ADD CONSTRAINT "FreJunCredential_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

GRANT SELECT, INSERT, UPDATE, DELETE ON "FreJunCredential" TO shadhil_app;

-- FORCE, not just ENABLE: the owner must be filtered too, or a migration or a
-- repair script silently reads every tenant's tokens.
ALTER TABLE "FreJunCredential" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FreJunCredential" FORCE ROW LEVEL SECURITY;

-- The caller's own credential. userId is compared to app.user_id, which the JWT
-- guard sets per request, so an admin cannot read a telecaller's tokens: they
-- have no reason to, and the refresh path runs as that user.
DROP POLICY IF EXISTS frejun_credential_select_own ON "FreJunCredential";
CREATE POLICY frejun_credential_select_own ON "FreJunCredential"
  FOR SELECT
  USING (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND "FreJunCredential"."userId" = current_setting('app.user_id', true)
  );

DROP POLICY IF EXISTS frejun_credential_insert_own ON "FreJunCredential";
CREATE POLICY frejun_credential_insert_own ON "FreJunCredential"
  FOR INSERT
  WITH CHECK (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND "FreJunCredential"."userId" = current_setting('app.user_id', true)
  );

-- Refresh rewrites both tokens on the same row, so the update policy has to be
-- the owning user's too.
DROP POLICY IF EXISTS frejun_credential_update_own ON "FreJunCredential";
CREATE POLICY frejun_credential_update_own ON "FreJunCredential"
  FOR UPDATE
  USING (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND "FreJunCredential"."userId" = current_setting('app.user_id', true)
  )
  WITH CHECK (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND "FreJunCredential"."userId" = current_setting('app.user_id', true)
  );

-- Disconnect deletes the row rather than blanking the columns: a zeroed token is
-- indistinguishable from a revoked one.
DROP POLICY IF EXISTS frejun_credential_delete_own ON "FreJunCredential";
CREATE POLICY frejun_credential_delete_own ON "FreJunCredential"
  FOR DELETE
  USING (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND "FreJunCredential"."userId" = current_setting('app.user_id', true)
  );

-- Anything that would sweep expired credentials runs as CRON_SERVICE, the same
-- sentinel the telephony webhook and the crons use. Without this arm a future
-- cleanup job would see zero rows and quietly do nothing.
DROP POLICY IF EXISTS frejun_credential_cron_service ON "FreJunCredential";
CREATE POLICY frejun_credential_cron_service ON "FreJunCredential"
  FOR ALL
  USING (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  )
  WITH CHECK (
    "FreJunCredential"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );
