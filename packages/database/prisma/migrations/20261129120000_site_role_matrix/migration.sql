-- ────────────────────────────────────────────────────────────────────────────
-- Site role matrix (2026-11-29)
-- ────────────────────────────────────────────────────────────────────────────
-- One change, one reason: the site-media authority was written on four surfaces
-- (NestJS role list, web capture flag, RLS INSERT, RLS UPDATE/DELETE) and they
-- had drifted apart. This migration is the database half of the shared
-- @shadhil/api-types lists:
--
--   CAPTURE_ROLES   = ENGINEER, MANAGER
--   SITE_PAGE_ROLES = ENGINEER, MANAGER, ADMIN, OWNER
--   PHOTO_LEAD_ROLES= ENGINEER, MANAGER
--
-- Behaviour changes, each deliberate:
--
--   1. INSERT is now role-gated. TELECALLER and SALES_EXEC could insert a photo
--      for any villa of a project their team was linked to - not through the UI,
--      which hides capture, but through the endpoint. The first photo of the day
--      per villa fires a buyer-facing WhatsApp site update, so that was a
--      buyer-messaging permission held by a sales role by accident.
--   2. A MANAGER may insert only where the villa is assigned to an engineer on a
--      team they lead (the MANAGED scope of the Site updates page). A manager
--      cannot capture on a villa no engineer owns.
--   3. UPDATE/DELETE gain a MANAGER arm: the photo's project has a team this
--      manager leads. That mirrors the SELECT arm those managers already have,
--      so "you may fix what you may see" replaces "an admin must grant photo
--      lead first" for the everyday correction.
--   4. The photo-lead arm is role-gated. A stray ProjectStaffRole row for a
--      TELECALLER (grantable until today) is now inert at the wall as well as
--      refused at the endpoint: a flag with no surface must not be authority.
--   5. The manager arms require the Team to be live (deletedAt IS NULL), in the
--      SELECT arm too. A soft-deleted team that still grants edit is worse than
--      one that still grants read.
--
-- Not changed: the ENGINEER assignment wall, the creator arm for a still-assigned
-- engineer, the ADMIN org-wide arm. OWNER travels as ADMIN at the GUC layer.
-- Canonical copy: packages/database/prisma/rls/policies.sql.
-- ────────────────────────────────────────────────────────────────────────────

-- 1. SELECT: manager arm stops honouring a soft-deleted team.
DROP POLICY IF EXISTS progress_photo_select_member ON "ProgressPhoto";
CREATE POLICY progress_photo_select_member ON "ProgressPhoto"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        EXISTS (
          SELECT 1 FROM "Unit" u
          JOIN "Phase" ph ON ph."id" = u."phaseId"
          JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
          WHERE u."id" = "ProgressPhoto"."unitId"
          AND (
            current_setting('app.user_role', true) <> 'ENGINEER'
            OR u."assignedEngineerId" = current_setting('app.user_id', true)
          )
            AND pt."organizationId" = (SELECT app_org_id())
            AND (
              EXISTS (
                SELECT 1 FROM "TeamMember" tm
                WHERE tm."teamId" = pt."teamId"
                  AND tm."userId" = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = pt."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
                  AND t."deletedAt" IS NULL
              )
            )
        )
      )
    )
  );

-- 2. INSERT: capture roles only; a MANAGER only on a villa their team owns.
DROP POLICY IF EXISTS progress_photo_insert_member ON "ProgressPhoto";
CREATE POLICY progress_photo_insert_member ON "ProgressPhoto"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
        AND "createdBy" = current_setting('app.user_id', true)
        AND EXISTS (
          SELECT 1 FROM "Unit" u
          JOIN "Phase" ph ON ph."id" = u."phaseId"
          JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
          WHERE u."id" = "ProgressPhoto"."unitId"
            AND pt."organizationId" = (SELECT app_org_id())
            AND (
              -- ENGINEER: the villa is assigned to them, on a linked team they sit on.
              (
                current_setting('app.user_role', true) = 'ENGINEER'
                AND u."assignedEngineerId" = current_setting('app.user_id', true)
                AND EXISTS (
                  SELECT 1 FROM "TeamMember" tm
                  WHERE tm."teamId" = pt."teamId"
                    AND tm."userId" = current_setting('app.user_id', true)
                )
              )
              -- MANAGER: the villa belongs to an engineer on a team they lead.
              OR (
                current_setting('app.user_role', true) = 'MANAGER'
                AND EXISTS (
                  SELECT 1 FROM "Team" t
                  JOIN "TeamMember" tm ON tm."teamId" = t."id"
                  WHERE t."id" = pt."teamId"
                    AND t."managerId" = current_setting('app.user_id', true)
                    AND t."deletedAt" IS NULL
                    AND tm."userId" = u."assignedEngineerId"
                )
              )
            )
        )
      )
    )
  );

-- 3. UPDATE: ADMIN | creator (site roles) | photo lead (site roles) | team manager.
DROP POLICY IF EXISTS progress_photo_update ON "ProgressPhoto";
CREATE POLICY progress_photo_update ON "ProgressPhoto"
  FOR UPDATE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        "createdBy" = current_setting('app.user_id', true)
        AND current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
        AND (
          current_setting('app.user_role', true) <> 'ENGINEER'
          OR EXISTS (
            SELECT 1 FROM "Unit" au
            WHERE au."id" = "ProgressPhoto"."unitId"
              AND au."assignedEngineerId" = current_setting('app.user_id', true)
          )
        )
      )
      OR EXISTS (
        SELECT 1 FROM "Unit" u
        JOIN "Phase" ph ON ph."id" = u."phaseId"
        JOIN "ProjectStaffRole" psr
          ON psr."projectId" = ph."projectId"
         AND psr."userId" = current_setting('app.user_id', true)
         AND psr."kind" = 'PHOTO_LEAD'
        WHERE u."id" = "ProgressPhoto"."unitId"
          AND current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
      )
      OR EXISTS (
        SELECT 1 FROM "Unit" u
        JOIN "Phase" ph ON ph."id" = u."phaseId"
        JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
        JOIN "Team" t ON t."id" = pt."teamId"
        WHERE u."id" = "ProgressPhoto"."unitId"
          AND t."managerId" = current_setting('app.user_id', true)
          AND t."deletedAt" IS NULL
          AND pt."organizationId" = (SELECT app_org_id())
      )
    )
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        "createdBy" = current_setting('app.user_id', true)
        AND current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
        AND (
          current_setting('app.user_role', true) <> 'ENGINEER'
          OR EXISTS (
            SELECT 1 FROM "Unit" au
            WHERE au."id" = "ProgressPhoto"."unitId"
              AND au."assignedEngineerId" = current_setting('app.user_id', true)
          )
        )
      )
      OR EXISTS (
        SELECT 1 FROM "Unit" u
        JOIN "Phase" ph ON ph."id" = u."phaseId"
        JOIN "ProjectStaffRole" psr
          ON psr."projectId" = ph."projectId"
         AND psr."userId" = current_setting('app.user_id', true)
         AND psr."kind" = 'PHOTO_LEAD'
        WHERE u."id" = "ProgressPhoto"."unitId"
          AND current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
      )
      OR EXISTS (
        SELECT 1 FROM "Unit" u
        JOIN "Phase" ph ON ph."id" = u."phaseId"
        JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
        JOIN "Team" t ON t."id" = pt."teamId"
        WHERE u."id" = "ProgressPhoto"."unitId"
          AND t."managerId" = current_setting('app.user_id', true)
          AND t."deletedAt" IS NULL
          AND pt."organizationId" = (SELECT app_org_id())
      )
    )
  );

-- 4. DELETE: same arms as UPDATE, no WITH CHECK.
DROP POLICY IF EXISTS progress_photo_delete ON "ProgressPhoto";
CREATE POLICY progress_photo_delete ON "ProgressPhoto"
  FOR DELETE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        "createdBy" = current_setting('app.user_id', true)
        AND current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
        AND (
          current_setting('app.user_role', true) <> 'ENGINEER'
          OR EXISTS (
            SELECT 1 FROM "Unit" au
            WHERE au."id" = "ProgressPhoto"."unitId"
              AND au."assignedEngineerId" = current_setting('app.user_id', true)
          )
        )
      )
      OR EXISTS (
        SELECT 1 FROM "Unit" u
        JOIN "Phase" ph ON ph."id" = u."phaseId"
        JOIN "ProjectStaffRole" psr
          ON psr."projectId" = ph."projectId"
         AND psr."userId" = current_setting('app.user_id', true)
         AND psr."kind" = 'PHOTO_LEAD'
        WHERE u."id" = "ProgressPhoto"."unitId"
          AND current_setting('app.user_role', true) IN ('ENGINEER', 'MANAGER')
      )
      OR EXISTS (
        SELECT 1 FROM "Unit" u
        JOIN "Phase" ph ON ph."id" = u."phaseId"
        JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
        JOIN "Team" t ON t."id" = pt."teamId"
        WHERE u."id" = "ProgressPhoto"."unitId"
          AND t."managerId" = current_setting('app.user_id', true)
          AND t."deletedAt" IS NULL
          AND pt."organizationId" = (SELECT app_org_id())
      )
    )
  );
