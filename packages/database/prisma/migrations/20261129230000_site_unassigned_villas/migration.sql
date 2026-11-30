-- ────────────────────────────────────────────────────────────────────────────
-- Unassigned villas are a manager's to document (2026-11-30)
-- ────────────────────────────────────────────────────────────────────────────
-- The 2026-11-29 role matrix scoped MANAGER capture to villas assigned to an
-- engineer on a team the manager leads. That left a hole in the order the work
-- happens in: a phase starts with villas nobody owns, the manager walks the site
-- first, and until an admin assigned engineers the manager could photograph none
-- of them and their Site updates page was empty.
--
-- Production shape when this was written: Test Villas 66 villas / 0 assigned,
-- Test Greens 61 / 4, Shadhil Metro Heights 1 / 1. So the case is the normal
-- case at a new phase, not an edge.
--
-- This migration adds ONE arm to progress_photo_insert_member: a MANAGER may
-- insert for a villa that has no assigned engineer, provided the villa's project
-- has a team they lead. Assigned villas keep the 2026-11-29 rule, which is what
-- preserves team separation when two managers share a project.
--
-- Not changed: SELECT, UPDATE and DELETE. A photo the manager inserts is theirs
-- by the creator arm, so they can correct or delete it; the manager arm over
-- OTHER people's photos stays as scoped in 2026-11-29. The ENGINEER arm, the
-- ADMIN arm and the photo-lead arm are untouched.
-- Canonical copy: packages/database/prisma/rls/policies.sql.
-- ────────────────────────────────────────────────────────────────────────────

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
              -- MANAGER on an assigned villa: it belongs to an engineer on a
              -- team they lead.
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
              -- MANAGER on an unassigned villa: nobody owns it yet, and they lead
              -- a team on this project (2026-11-30).
              OR (
                current_setting('app.user_role', true) = 'MANAGER'
                AND u."assignedEngineerId" IS NULL
                AND EXISTS (
                  SELECT 1 FROM "Team" t
                  WHERE t."id" = pt."teamId"
                    AND t."managerId" = current_setting('app.user_id', true)
                    AND t."deletedAt" IS NULL
                )
              )
            )
        )
      )
    )
  );
