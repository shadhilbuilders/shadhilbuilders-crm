-- A manager sees the work their team members do (2026-12-10, owner).
--
-- lead_select_manager asked "does this lead's TEAM COLUMN belong to a team I
-- lead". That is not the same question as "does my team work this lead":
--
--   * a lead reassigned before T-OWNER-TEAM keeps the old team column, so the
--     new owner (one of my people) holds a lead filed under another team;
--   * a telecaller can create a lead into a team other than the one they are
--     routed from;
--   * a lead with no team at all is invisible to every manager, however it was
--     assigned.
--
-- In each case the owner was one of my team members and the lead was missing
-- from my dashboard and my leads page. The owner asked for the manager lane to
-- follow the PEOPLE, not the team column.
--
-- The limb added here: a lead owned or co-owned by an ordinary member of a team
-- I lead. `TeamMember` is a plain lookup (no path back to Lead), and its own
-- select policy already admits a manager for the teams they manage, so this is
-- not recursive.
--
-- Kept in step with the application lane in apps/backend: leads.service.listWhere,
-- leads.service's raw-SQL builder and dashboard.service.leadWhere all carry the
-- same four limbs.

DROP POLICY IF EXISTS lead_select_manager ON "Lead";

CREATE POLICY lead_select_manager ON "Lead"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND (
      EXISTS (
        SELECT 1 FROM "Team" t
        WHERE t."id" = "Lead"."teamId"
          AND t."managerId" = current_setting('app.user_id', true)
      )
      OR EXISTS (
        SELECT 1
        FROM "TeamMember" tm
        JOIN "Team" t ON t."id" = tm."teamId"
        WHERE t."managerId" = current_setting('app.user_id', true)
          AND t."deletedAt" IS NULL
          AND (
            tm."userId" = "Lead"."ownerId"
            OR tm."userId" = "Lead"."coOwnerId"
          )
      )
    )
  );
