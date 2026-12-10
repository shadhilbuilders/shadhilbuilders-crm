-- T-LEAD-AUDIENCE (2026-12-10, owner): "whenever telecaller change anything in
-- their lead, the telecaller manager should see the changes instantly ... send
-- those notification their manager as well".
--
-- Every lead event needs the same answer to "who cares about this lead?": the
-- owner, the co-owner, the manager of the team the lead sits in, and the
-- managers of the teams the owner belongs to. Until now each call site picked
-- recipients by hand and every one of them forgot the co-owner and the manager.
--
-- Why a function instead of four Prisma reads: a telecaller cannot read
-- TeamMember rows for other users (RLS scopes the roster), so resolving "the
-- managers of the owner's teams" from inside a telecaller's transaction returns
-- zero rows and the manager is silently dropped. Same shape as
-- advance_project_team_cursor (20261008150000): SECURITY DEFINER for the read,
-- pinned search_path, and scoped to the caller's org through app.user_org_id so
-- it can never enumerate another tenant's staff.
--
-- Returns nothing for a lead outside the caller's org, which is the behaviour
-- every caller already expects from an RLS-filtered read.
CREATE OR REPLACE FUNCTION lead_notification_audience(p_lead_id text)
RETURNS TABLE (user_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH lead_row AS (
    SELECT l."ownerId", l."coOwnerId", l."teamId", l."organizationId"
      FROM "Lead" l
     WHERE l.id = p_lead_id
       AND l."organizationId" = current_setting('app.user_org_id', true)
  ),
  candidates AS (
    -- The rep who holds the lead.
    SELECT lr."organizationId", lr."ownerId" AS user_id FROM lead_row lr
    UNION
    -- The second rep working it. This is the limb nobody notified before.
    SELECT lr."organizationId", lr."coOwnerId" FROM lead_row lr
    UNION
    -- The manager of the team the lead itself sits in.
    SELECT lr."organizationId", t."managerId"
      FROM lead_row lr
      JOIN "Team" t ON t.id = lr."teamId"
    UNION
    -- The managers of every team the owner belongs to. Same "follow the people,
    -- not the team column" rule the manager dashboard and the lead list use, so
    -- the manager who can SEE the lead is the manager who HEARS about it.
    SELECT lr."organizationId", tm."managerId"
      FROM lead_row lr
      JOIN "TeamMember" m ON m."userId" = lr."ownerId"
      JOIN "Team" tm ON tm.id = m."teamId"
  )
  SELECT DISTINCT c.user_id
    FROM candidates c
    JOIN "User" u ON u.id = c.user_id
   WHERE c.user_id IS NOT NULL
     AND u."organizationId" = c."organizationId"
     AND u."deletedAt" IS NULL;
$$;

COMMENT ON FUNCTION lead_notification_audience(text) IS
  'T-LEAD-AUDIENCE: owner + co-owner + lead-team manager + owner''s team managers, org-scoped. SECURITY DEFINER because a telecaller cannot read other users'' TeamMember rows.';

REVOKE ALL ON FUNCTION lead_notification_audience(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lead_notification_audience(text) TO shadhil_app;
