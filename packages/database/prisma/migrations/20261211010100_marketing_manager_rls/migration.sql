-- Marketing Manager: read a project without touching a buyer's number
-- (2026-12-11, owner).
--
-- THE SHAPE. A marketing manager works campaigns. They need to see the leads a
-- project produces and move one to a telecaller. They must never reach a buyer's
-- phone number, and they must not be able to edit a lead, change its state,
-- delete it or schedule a visit. That is a read lane plus exactly one write.
--
-- WHY THIS IS A POLICY MIGRATION AND NOT A SERVICE `if`. The service guards are
-- a courtesy: they decide what the UI offers. Every other role in this repo is
-- held by RLS, and a role that exists only in application code would be the first
-- exception. Enforced here: the row set is the grants, the write set is one
-- function, and everything else is denied by the ABSENCE of a policy (the repo's
-- own "permissive-by-absence denies" rule, schema.prisma:51-52).
--
-- THE TWO WRITES, AND WHY ONE OF THEM IS A FUNCTION.
--
--   Import needs INSERT. That is expressible as a policy because the values can
--   be constrained: the project must be granted, the owner must not be the
--   caller, and the team must be a team on that project.
--
--   Reassign needs UPDATE. RLS has no column-level restriction, so an UPDATE
--   policy for "may move the owner" would also make PATCH /leads/:id, the state
--   machine and the co-owner write database-legal for this role. The narrow
--   option is one function that performs the single permitted update. This also
--   means there is NO UPDATE policy on Lead for MARKETING_MANAGER: every other
--   write path fails at the database, not only in the service.
--
-- WHY A FUNCTION FOR THE GRANT LIST TOO. `app_marketing_project_ids()` is the one
-- public surface of "which projects may this person see". Every policy below, and
-- every service arm, reads through it, so there is one place to audit and one
-- place to change. It is SECURITY DEFINER because ProjectStaffRole's own SELECT
-- policy admits a caller's own rows anyway - the definer is for a stable,
-- index-friendly array rather than for privilege.
--
-- COST. The function is STABLE with no arguments, so the planner hoists it to one
-- InitPlan per statement rather than calling it per row. A test asserts the plan
-- shows exactly one InitPlan; if that ever stops being true, the leads list pays
-- a function call per candidate row.
--
-- ROLLOUT ORDER. Migration, then API, then web. verifyJwt throws on a role it
-- does not know (jwt.ts:68), so an API deployed before its role exists rejects
-- every request from a marketing user with a 401 that looks like a login bug.
--
-- Canonical copy: packages/database/prisma/rls/policies.sql.
-- ────────────────────────────────────────────────────────────────────────────

-- ── 1. The caller's granted project ids ─────────────────────────────────────
CREATE OR REPLACE FUNCTION app_marketing_project_ids() RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT COALESCE(array_agg(psr."projectId"), '{}'::text[])
    FROM "ProjectStaffRole" psr
    WHERE psr."userId" = NULLIF(current_setting('app.user_id', true), '')
      AND psr."kind" = 'MARKETING'
      AND psr."organizationId" = (SELECT app_org_id());
  $$;

COMMENT ON FUNCTION app_marketing_project_ids() IS
  'Project ids a MARKETING_MANAGER may read, from ProjectStaffRole kind=MARKETING. One place for the grant.';

REVOKE ALL ON FUNCTION app_marketing_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_marketing_project_ids() TO shadhil_app;

-- ── 2. Who a marketing manager may hand a lead to ───────────────────────────
-- Team and TeamMember carry the whole org's staff, so they get no new SELECT
-- policy. This returns only (id, name, team) for telecallers and sales execs on
-- teams that work the granted project - what the reassign picker needs, nothing
-- else.
CREATE OR REPLACE FUNCTION marketing_project_telecallers(p_project_id text)
RETURNS TABLE (user_id text, full_name text, team_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT u."id" AS user_id,
           u."name" AS full_name,
           tm."teamId" AS team_id
    FROM "ProjectStaffRole" g
    JOIN "ProjectTeam" pt ON pt."projectId" = g."projectId"
    JOIN "Team" t ON t."id" = pt."teamId"
                 AND t."deletedAt" IS NULL
                 AND t."acceptsLeads" = true
    JOIN "TeamMember" tm ON tm."teamId" = t."id"
    JOIN "User" u ON u."id" = tm."userId" AND u."deletedAt" IS NULL
    WHERE g."userId" = NULLIF(current_setting('app.user_id', true), '')
      AND g."kind" = 'MARKETING'
      AND g."projectId" = p_project_id
      AND g."organizationId" = (SELECT app_org_id())
      AND u."organizationId" = (SELECT app_org_id())
      AND u."role" IN ('TELECALLER', 'SALES_EXEC')
    ORDER BY u."name";
  $$;

COMMENT ON FUNCTION marketing_project_telecallers(text) IS
  'Reassign targets for a MARKETING_MANAGER: TELECALLER/SALES_EXEC on teams linked to the granted project.';

REVOKE ALL ON FUNCTION marketing_project_telecallers(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION marketing_project_telecallers(text) TO shadhil_app;

-- ── 3. The one permitted write ──────────────────────────────────────────────
-- Validates the authority itself, then performs the update. The service runs its
-- own checks first so the message is human ("this team is switched off for lead
-- assignment"); this function is the wall, so a future caller cannot skip them.
--
-- The state lane (whether a telecaller may own a lead in its current state) is
-- deliberately NOT checked here: it is a business rule in leads.state-machine.ts,
-- and duplicating it in SQL would give two answers that can drift. The service
-- checks it before calling. Stated here so the next reader does not assume this
-- function is the whole guard.
CREATE OR REPLACE FUNCTION lead_reassign_marketing(
  p_lead_id text,
  p_target_user_id text,
  p_target_team_id text
) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_caller  text := NULLIF(current_setting('app.user_id', true), '');
  v_org     text := (SELECT app_org_id());
  v_project text;
  v_role    "Role";
  v_owner_type "LeadOwnerType";
  v_rows    integer;
BEGIN
  IF v_caller IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'no caller in this transaction' USING ERRCODE = '42501';
  END IF;

  SELECT l."projectId" INTO v_project
  FROM "Lead" l
  WHERE l."id" = p_lead_id
    AND l."organizationId" = v_org;

  IF v_project IS NULL THEN
    RAISE EXCEPTION 'lead % is not in this organization', p_lead_id USING ERRCODE = 'P0002';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "ProjectStaffRole" psr
    WHERE psr."userId" = v_caller
      AND psr."kind" = 'MARKETING'
      AND psr."projectId" = v_project
      AND psr."organizationId" = v_org
  ) THEN
    RAISE EXCEPTION 'not a marketing manager on this project' USING ERRCODE = '42501';
  END IF;

  SELECT u."role" INTO v_role
  FROM "User" u
  WHERE u."id" = p_target_user_id
    AND u."organizationId" = v_org
    AND u."deletedAt" IS NULL;

  IF v_role IS NULL OR v_role NOT IN ('TELECALLER', 'SALES_EXEC') THEN
    RAISE EXCEPTION 'target must be a TELECALLER or SALES_EXEC' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM "TeamMember" tm
    JOIN "Team" t ON t."id" = tm."teamId"
    JOIN "ProjectTeam" pt ON pt."teamId" = t."id"
    WHERE tm."userId" = p_target_user_id
      AND tm."teamId" = p_target_team_id
      AND pt."projectId" = v_project
      AND t."deletedAt" IS NULL
      AND t."acceptsLeads" = true
  ) THEN
    RAISE EXCEPTION 'that team does not work this project' USING ERRCODE = '22023';
  END IF;

  v_owner_type := (v_role::text)::"LeadOwnerType";

  UPDATE "Lead"
  SET "ownerId"   = p_target_user_id,
      "coOwnerId" = NULL,
      "teamId"    = p_target_team_id,
      "ownerType" = v_owner_type,
      "updatedAt" = now()
  WHERE "id" = p_lead_id
    AND "organizationId" = v_org;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    -- An UPDATE that matches nothing is not an error in Postgres. Without this,
    -- the caller gets a success shape while the lead never moved.
    RAISE EXCEPTION 'lead % was not updated', p_lead_id;
  END IF;

  RETURN true;
END;
$$;

COMMENT ON FUNCTION lead_reassign_marketing(text, text, text) IS
  'The only Lead write a MARKETING_MANAGER may perform. Validates the grant, the target role and the team-on-project; raises when nothing matched. State lane stays in the service.';

REVOKE ALL ON FUNCTION lead_reassign_marketing(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lead_reassign_marketing(text, text, text) TO shadhil_app;

-- ── 4. Read lanes ───────────────────────────────────────────────────────────
-- Project FIRST: without it the project layout 404s and the switcher is empty,
-- because project_select_any_authenticated enumerates five roles and this is not
-- one of them.
DROP POLICY IF EXISTS project_select_marketing ON "Project";
CREATE POLICY project_select_marketing ON "Project"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND "id" = ANY (app_marketing_project_ids())
  );

DROP POLICY IF EXISTS projectteam_select_marketing ON "ProjectTeam";
CREATE POLICY projectteam_select_marketing ON "ProjectTeam"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND "projectId" = ANY (app_marketing_project_ids())
  );

DROP POLICY IF EXISTS lead_select_marketing ON "Lead";
CREATE POLICY lead_select_marketing ON "Lead"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND "projectId" = ANY (app_marketing_project_ids())
  );

-- SiteVisit reads its parent Lead, and a marketing manager CAN see that lead
-- (the policy above), so the same grant answers both. The structural warning in
-- policies.sql about reading Lead from a SiteVisit policy applies to roles that
-- cannot see the parent row; this is not one of them.
DROP POLICY IF EXISTS site_visit_select_marketing ON "SiteVisit";
CREATE POLICY site_visit_select_marketing ON "SiteVisit"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l."id" = "SiteVisit"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND l."projectId" = ANY (app_marketing_project_ids())
    )
  );

-- ── 5. Import lanes (INSERT only) ───────────────────────────────────────────
-- A lead cannot exist without a phone, so the import file carries numbers and
-- the operator uploading it sees them. That is the agreed rule; these policies
-- bound WHAT may be written, not what the operator already holds.
DROP POLICY IF EXISTS lead_insert_marketing ON "Lead";
CREATE POLICY lead_insert_marketing ON "Lead"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND "projectId" = ANY (app_marketing_project_ids())
    -- A lead may never be filed under the person who is not allowed to call it.
    AND "ownerId" <> current_setting('app.user_id', true)
    -- The team decides who sees the lead. A team from another project is a row
    -- nobody will work, and _createWithClient's default-team fallback
    -- (leads.service.ts:1074) reaches for exactly that when nothing else resolves.
    AND "teamId" IN (
      SELECT pt."teamId" FROM "ProjectTeam" pt WHERE pt."projectId" = "Lead"."projectId"
    )
  );

-- The create path writes one Activity row. Without this arm the lead insert
-- succeeds and the audit row rolls the whole transaction back.
DROP POLICY IF EXISTS activity_insert_marketing ON "Activity";
CREATE POLICY activity_insert_marketing ON "Activity"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l."id" = "Activity"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND l."projectId" = ANY (app_marketing_project_ids())
    )
  );

-- ── 6. Ownership of the three helpers ───────────────────────────────────────
-- Same posture as every other SECURITY DEFINER helper here: they must belong to
-- shadhil_rls (BYPASSRLS) or they read and write through the CALLER's policies.
-- scripts/rls-post-migrate.sql sweeps pg_proc.prosecdef and hands them over
-- after `migrate deploy`; this block only takes effect when a superuser runs it,
-- as in a fresh bootstrap.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; ownership is set by scripts/rls-post-migrate.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand the marketing helpers to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION app_marketing_project_ids() OWNER TO shadhil_rls';
    EXECUTE 'ALTER FUNCTION marketing_project_telecallers(text) OWNER TO shadhil_rls';
    EXECUTE 'ALTER FUNCTION lead_reassign_marketing(text, text, text) OWNER TO shadhil_rls';
  END IF;
END
$$;
