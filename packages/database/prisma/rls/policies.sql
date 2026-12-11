-- ────────────────────────────────────────────────────────────────────────────
-- Shadhil Builders CRM - Row-Level Security policies
-- ────────────────────────────────────────────────────────────────────────────
-- All policies key off three session variables, set per-request via
-- withRlsContext() in src/rls.ts:
--
--   app.user_id       cuid of the authenticated user
--   app.user_role     ADMIN | MANAGER | SALES_EXEC | TELECALLER
--   app.user_org_id   cuid of the organization the actor belongs to
--   app.tenant_token  the secret proving the caller may act as that org
--
-- T-TENANT-TOKEN (2026-11-28): `app.user_org_id` alone was forgeable. Any role
-- that can open a connection could SET it to another org and read that org, which is
-- what `test/tenant-forgery.test.ts` pinned. Every org comparison is now written as
--
--     "organizationId" = (SELECT app_org_id())
--
-- and `app_org_id()` returns the org ONLY when `app.tenant_token` matches that org's
-- row in `TenantKey`, a table with RLS forced and no policy at all, so the app role
-- reads nothing from it. A forged org, a missing token and a wrong token all yield
-- NULL, and `col = NULL` matches nothing: fail-closed, not fail-open.
--
-- Why a subquery instead of a bare call: an uncorrelated scalar subquery becomes an
-- InitPlan, so the token check runs once per query. Called inline it ran once per
-- row, measured at 153 ms against 22 ms for a 500k-row scan.
--
-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover, Decision Audit Trail
-- #40): a fourth GUC, app.user_team_id (the user's single legacy team),
-- existed here until this cutover. It has been removed entirely - every
-- team-scoped policy now resolves team membership via `TeamMember`
-- (ordinary staff) or `Team.managerId` (managers), both of which support
-- multi-team membership; the legacy single-valued GUC could not.
--
-- T-ORG (2026-09-11): EVERY policy is now org-scoped. A user can never see
-- or touch another org's rows because every policy ALSO requires
--
--     "<Table>"."organizationId" = (SELECT app_org_id())
--
-- T-MANAGER-SEAT (2026-11-24): a MANAGER named on a visit carries the same
-- per-lead seat a SALES_EXEC gets from `Lead.coOwnerId`. A manager's own read
-- arm is structural (Team.managerId), so a manager who does not manage the
-- lead's team could not open the lead the visit belongs to, and therefore could
-- not record the outcome on it. Every arm that matches "you are on this lead"
-- (ownerId / coOwnerId / the visit's assignee) now lists MANAGER alongside
-- TELECALLER and SALES_EXEC. Deliberately NOT widened: lead_insert_telecaller
-- and lead_select_mentioned, which describe who may create or be mentioned,
-- not who is conducting the visit.
--
-- These are intentionally read with current_setting('app.<x>', true) so a
-- missing setting returns NULL (rather than throwing) - the policies then
-- evaluate NULL comparisons safely (no rows match). In particular a NULL
-- app.user_org_id yields NULL = 'x' which is never true (fail-closed).
-- On WhatsappUnknownContact (organizationId is NULLABLE) the system keeps
-- org-less rows visible via `"organizationId" IS NULL OR ... = app.user_org_id`.
--
-- ENG REVIEW A5: POOL_MODE must be 'session' for SET LOCAL to persist
-- across the transaction. Boot-check.ts fails startup otherwise.
--
-- SECOND-ROUND AUDIT AR-1 (2026-08-31): FORCE ROW LEVEL SECURITY on every
-- business table. Without it, the TABLE OWNER (and any role with the
-- table's ownership chain, e.g. the original `shadhil` superuser-adjacent
-- role) silently bypasses every policy below. The application connects as
-- the non-owner role `shadhil_app` (created in docker/postgres-init/
-- 00-init.sql); the owner role is reserved for migrations/seed via
-- DIRECT_DATABASE_URL.
-- ────────────────────────────────────────────────────────────────────────────

-- ── Lead ───────────────────────────────────────────────────────────────────
ALTER TABLE "Lead" ENABLE ROW LEVEL SECURITY;

-- ── Organization (tenant axis) ──────────────────────────────────────────────
-- T-ORG (2026-09-11): the Organization table must NOT be world-readable.
-- A user sees ONLY the org row they belong to (app.user_org_id == Organization.id).
-- CRON_SERVICE gets an org-scoped bypass for system reads (webhook ingest,
-- seed verification) mirroring the lead/team CRON conventions.
ALTER TABLE "Organization" ENABLE ROW LEVEL SECURITY;

CREATE POLICY org_select_own ON "Organization"
  FOR SELECT
  USING (
    "id" = (SELECT app_org_id())
  );

CREATE POLICY org_cron_service_all ON "Organization"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "id" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "id" = (SELECT app_org_id())
  );

-- T-ORG-OWNER (2026-09-17): INSERT-only policy so the better-auth self-signup
-- hook can create a brand-new org on the bare `shadhil_app` client (no GUCs).
-- There is no other org-write path (seed + signup are the only creators).
-- SELECT stays fully gated by org_select_own, so an empty org is invisible to
-- everyone but its OWNER (whose JWT carries the new org id after sign-in).
CREATE POLICY org_insert_public ON "Organization"
  FOR INSERT
  WITH CHECK (true);

CREATE POLICY lead_select_telecaller ON "Lead"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
    AND (
      "ownerId" = current_setting('app.user_id', true)
      OR "coOwnerId" = current_setting('app.user_id', true)
    )
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-TEAM-AUTHORITATIVE (2026-09-13, Decision Audit Trail #39 clean cutover):
-- a manager may lead multiple teams, checked via Team.managerId EXISTS.
-- Non-recursive (Team is a simple lookup, not a query back into Lead). The
-- app.user_team_id GUC equality fallback that used to sit alongside this
-- (kept during the additive/expand phase in case Team.managerId lagged)
-- has been removed - Team.managerId is now the sole, unconditional source
-- of "which teams does this manager lead" everywhere in RLS.
--
-- 2026-12-10 (owner): the lane follows the PEOPLE, not the team column. The
-- first limb is the original "this lead files under a team I lead". The second
-- admits a lead owned or co-owned by an ordinary member of a team I lead,
-- whatever team the row files under - a lead reassigned before T-OWNER-TEAM
-- keeps the old team column, a telecaller can create into another team, and a
-- lead with no team was invisible to every manager. In all three the work
-- belongs to somebody the manager manages. TeamMember has no path back to Lead,
-- so this stays non-recursive, and teammember_select_own_or_managed_or_admin
-- already admits a manager for the teams they lead.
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

CREATE POLICY lead_select_admin ON "Lead"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): a TELECALLER/SALES_EXEC
-- may INSERT a Lead into any team they're a `TeamMember` of - EXISTS
-- against their OWN membership rows only, which the TeamMember SELECT RLS
-- policy always permits (teammember_select_own_or_managed_or_admin's
-- "userId = current_setting('app.user_id')" clause), so this is never
-- blocked by that policy's intentionally-non-recursive read boundary. This
-- also naturally supports a multi-team ordinary staff member (any of their
-- teams), which the old single-valued app.user_team_id GUC equality did
-- not.
CREATE POLICY lead_insert_telecaller ON "Lead"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC')
    AND EXISTS (
      SELECT 1 FROM "TeamMember" tm
      WHERE tm."teamId" = "teamId"
        AND tm."userId" = current_setting('app.user_id', true)
    )
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): a manager may INSERT a
-- Lead into ANY team they manage (Team.managerId) - the app.user_team_id
-- GUC equality fallback has been removed (see lead_select_manager).
-- Postgres OR's overlapping FOR INSERT policies, so this is additive
-- alongside lead_insert_telecaller/lead_insert_admin.
CREATE POLICY lead_insert_manager ON "Lead"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Team" t
      WHERE t."id" = "Lead"."teamId"
        AND t."managerId" = current_setting('app.user_id', true)
    )
  );

-- T-TEAMLESS-CREATE (2026-09-08): allow ADMIN (and OWNER, downcast to ADMIN
-- by withRlsContext) to INSERT a Lead into ANY team. Seed ADMIN/OWNER have
-- teamId=null, so app.user_team_id is '' (empty) and the team-equality
-- policy above would reject the insert even after the service resolves a
-- default team. DESIGN.md §3: "admin-created leads can be assigned to any
-- team" - consistent with lead_update_admin / lead_delete_admin (role-only).
-- Postgres OR's overlapping FOR INSERT policies, so staff roles still get
-- team-equality enforcement; only ADMIN bypasses it.
CREATE POLICY lead_insert_admin ON "Lead"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY lead_update_telecaller ON "Lead"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
    AND (
      "ownerId" = current_setting('app.user_id', true)
      OR "coOwnerId" = current_setting('app.user_id', true)
    )
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
    AND (
      "ownerId" = current_setting('app.user_id', true)
      OR "coOwnerId" = current_setting('app.user_id', true)
    )
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): EXISTS-based
-- Team.managerId check (supports a manager leading multiple teams); the
-- app.user_team_id GUC equality fallback has been removed (see
-- lead_select_manager).
CREATE POLICY lead_update_manager ON "Lead"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Team" t
      WHERE t."id" = "Lead"."teamId"
        AND t."managerId" = current_setting('app.user_id', true)
    )
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Team" t
      WHERE t."id" = "Lead"."teamId"
        AND t."managerId" = current_setting('app.user_id', true)
    )
  );

CREATE POLICY lead_update_admin ON "Lead"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY lead_delete_admin ON "Lead"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Activity (scoped via its parent Lead + denormalized org) ───────────────
ALTER TABLE "Activity" ENABLE ROW LEVEL SECURITY;

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): MANAGER's team check is
-- EXISTS-based against Team.managerId (supports a manager leading multiple
-- teams); the app.user_team_id GUC equality fallback has been removed.
CREATE POLICY activity_select_team ON "Activity"
  FOR SELECT
  USING (
    "Activity"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Activity"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'ADMIN')
          OR (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- The ADMIN branch that used to gate on `l.teamId = app.user_team_id` here
-- was dead code: the seed ADMIN/OWNER's teamId is null (app.user_team_id =
-- ''), which never equals a real Lead.teamId, so ADMIN could never
-- actually satisfy it - meaning ADMIN could never INSERT an Activity row
-- at all (there was no separate admin-bypass policy for this table, unlike
-- Lead/SiteVisit/Message/Booking which each have one). This cutover both
-- removes the always-false branch AND adds activity_insert_admin below
-- (mirroring site_visit_insert_admin/message_insert_admin/lead_insert_admin)
-- so ADMIN inserts actually work, consistent with every other via-lead
-- table. Flagging this as a genuine behavior fix, not just a simplification.
CREATE POLICY activity_insert_team ON "Activity"
  FOR INSERT
  WITH CHECK (
    "Activity"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Activity"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

CREATE POLICY activity_insert_admin ON "Activity"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-WA-VISIT-REPLY (2026-11-28): the SYSTEM writes a timeline row.
-- `Activity.userId` is nullable now (NULL = no staff member did it - the
-- customer replied YES on WhatsApp), and the webhook's cron context needs an
-- INSERT arm of its own: both arms above require a staff actor. Org-scoped, and
-- gated on BOTH GUCs like every other cron bypass. Shipped in migration
-- 20261128081500_activity_system_actor; this catalog mirrors it.
CREATE POLICY activity_insert_cron_service ON "Activity"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-WA-VISIT-REPLY (2026-11-28): the same account reads back what it wrote.
-- RETURNING is evaluated against the SELECT policy, so without this arm the
-- INSERT above passes and the statement still fails 42501. Shipped in migration
-- 20261128082000_activity_cron_service_read.
CREATE POLICY activity_select_cron_service ON "Activity"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── SiteVisit (team-scoped via lead + denormalized org) ────────────────────
ALTER TABLE "SiteVisit" ENABLE ROW LEVEL SECURITY;

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): MANAGER's team check is
-- EXISTS-based against Team.managerId; the app.user_team_id GUC equality
-- fallback has been removed. ADMIN's clause is unchanged (already
-- unconditional, no team check).
-- T-VISIT-ASSIGNEE (2026-09-16): the assigned exec must be able to see the visit
-- they are sent to conduct.
--
-- Structural note, learned the hard way: an RLS policy on "SiteVisit" cannot
-- decide a non-owner exec's access by looking UP at the parent Lead, because the
-- Lead row is itself invisible to that exec - `lead_select_telecaller` grants
-- TELECALLER *and* SALES_EXEC visibility only where they are the lead's
-- ownerId/coOwnerId, and under Model C the exec is NOT the owner while the visit
-- is pending. An `EXISTS (SELECT 1 FROM "Lead" ...)` inside this policy
-- therefore evaluates to FALSE and hides the row. (Reproduced with a focused
-- probe: the visit was assigned to the exec, the predicate text was correct, and
-- the row was still invisible.) So each branch that must hold for someone who
-- does not own the lead is expressed against THIS row's own columns.
--
-- This matters for writes too: Postgres applies the SELECT policies when
-- locating the row an UPDATE targets, so widening UPDATE alone is never enough.
-- A first attempt granted UPDATE without SELECT and failed with
--   P2025 "No record was found for an update".
--
-- Branch semantics (permissive, OR'd):
--   ADMIN      - org-wide.
--   MANAGER    - leads on teams they manage (via Lead, which managers CAN see).
--   TELECALLER - owns/co-owns the lead, OR is the visit's assignee.
--   SALES_EXEC - owns/co-owns the lead, OR is the visit's assignee.
-- Visibility stays org-scoped and requires an actual assignment, so a staff
-- member still cannot see a colleague's visit.
CREATE POLICY site_visit_select_team ON "SiteVisit"
  FOR SELECT
  USING (
    "SiteVisit"."organizationId" = (SELECT app_org_id())
    AND (
      (current_setting('app.user_role', true) = 'ADMIN')
      OR (current_setting('app.user_role', true) = 'MANAGER'
          AND EXISTS (
            SELECT 1 FROM "Lead" l
            WHERE l.id = "SiteVisit"."leadId"
              AND l."organizationId" = (SELECT app_org_id())
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              )
          ))
      OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
          AND (
            "SiteVisit"."userId" = current_setting('app.user_id', true)
            OR EXISTS (
              SELECT 1 FROM "Lead" l
              WHERE l.id = "SiteVisit"."leadId"
                AND l."organizationId" = (SELECT app_org_id())
                AND (
                  l."ownerId" = current_setting('app.user_id', true)
                  OR l."coOwnerId" = current_setting('app.user_id', true)
                )
            )
          ))
    )
  );


-- The embedded ADMIN branch here (`l.teamId = app.user_team_id`) was dead
-- code for the same reason as activity_insert_team's: the seed ADMIN/OWNER
-- has teamId=null, so it could never match a real Lead.teamId. Unlike
-- Booking (which has a genuine `FOR ALL` admin bypass, booking_write_admin),
-- SiteVisit only ever had an INSERT-only admin bypass
-- (site_visit_insert_admin) - meaning ADMIN could INSERT a SiteVisit but
-- could never UPDATE or DELETE one. This cutover removes the dead branch
-- and replaces site_visit_insert_admin with a proper `FOR ALL`
-- site_visit_write_admin, mirroring booking_write_admin, fixing that gap.
CREATE POLICY site_visit_write_team ON "SiteVisit"
  FOR ALL
  USING (
    "SiteVisit"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "SiteVisit"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  )
  WITH CHECK (
    "SiteVisit"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "SiteVisit"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- T-VISIT-ASSIGNEE (2026-09-16): the assigned exec must also be able to RECORD
-- the outcome on the visit they conducted - the write that drives the parent
-- lead VISIT_SCHEDULED -> VISITED.
--
-- Same structural reasoning as the SELECT policy above: expressed against this
-- row's own columns, because an EXISTS on the parent Lead is FALSE for an exec
-- who does not own that Lead. Mirrors site_visit_select_team so no row is
-- readable-but-not-writable.
--
-- WHY A SEPARATE POLICY INSTEAD OF WIDENING site_visit_write_team: that policy
-- is FOR ALL, and this grant must not imply INSERT. `visits.service.create()`
-- resolves the assignee as `dto.salesExecId ?? actor.sub`, so it inserts rows
-- whose `userId` is the acting telecaller; widening a FOR ALL policy on
-- `userId = app.user_id` would have let a SALES_EXEC CREATE visits. Scheduling
-- is the telecaller's job, so INSERT stays refused for SALES_EXEC (pinned by
-- the RLS matrix). DELETE is not granted here either.
CREATE POLICY site_visit_update_assignee ON "SiteVisit"
  FOR UPDATE
  USING (
    "SiteVisit"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
    AND (
      "SiteVisit"."userId" = current_setting('app.user_id', true)
      OR EXISTS (
        SELECT 1 FROM "Lead" l
        WHERE l.id = "SiteVisit"."leadId"
          AND l."organizationId" = (SELECT app_org_id())
          AND (
            l."ownerId" = current_setting('app.user_id', true)
            OR l."coOwnerId" = current_setting('app.user_id', true)
          )
      )
    )
  )
  WITH CHECK (
    "SiteVisit"."organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
    AND (
      "SiteVisit"."userId" = current_setting('app.user_id', true)
      OR EXISTS (
        SELECT 1 FROM "Lead" l
        WHERE l.id = "SiteVisit"."leadId"
          AND l."organizationId" = (SELECT app_org_id())
          AND (
            l."ownerId" = current_setting('app.user_id', true)
            OR l."coOwnerId" = current_setting('app.user_id', true)
          )
      )
    )
  );

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): replaces the old
-- INSERT-only site_visit_insert_admin (T-VISIT-ADMIN-INSERT, 2026-09-09)
-- with a `FOR ALL` bypass mirroring booking_write_admin, so ADMIN can also
-- UPDATE/DELETE a SiteVisit (previously blocked - see site_visit_write_
-- team's comment). Postgres OR's overlapping permissive policies: MANAGER
-- still gets Team.managerId enforcement, TELECALLER/SALES_EXEC still gate
-- on ownerId, via site_visit_write_team.
CREATE POLICY site_visit_write_admin ON "SiteVisit"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Message (team-scoped via lead + denormalized org) ───────────────────────
ALTER TABLE "Message" ENABLE ROW LEVEL SECURITY;

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): MANAGER's team check is
-- EXISTS-based against Team.managerId; the app.user_team_id GUC equality
-- fallback has been removed. ADMIN's clause is unchanged (already
-- unconditional, no team check).
CREATE POLICY message_select_team ON "Message"
  FOR SELECT
  USING (
    "Message"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Message"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'ADMIN')
          OR (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- The embedded ADMIN branch here (`l.teamId = app.user_team_id`) was dead
-- code (same reasoning as activity_insert_team) - harmless because
-- message_insert_admin below already grants ADMIN unconditional access via
-- Postgres's OR of overlapping permissive FOR INSERT policies.
CREATE POLICY message_insert_team ON "Message"
  FOR INSERT
  WITH CHECK (
    "Message"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Message"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- T-CHAT-ADMIN-INSERT (2026-09-09): allow ADMIN (and OWNER, downcast to
-- ADMIN by withRlsContext) to INSERT a Message into ANY lead's thread.
-- Seed ADMIN/OWNER have teamId=null, so app.user_team_id is '' (empty)
-- and the team-equality policy above would reject the insert. Mirrors
-- lead_insert_admin (2026-09-08). Postgres OR's overlapping FOR INSERT
-- policies, so MANAGER still gets team-equality enforcement; only ADMIN
-- bypasses it.
CREATE POLICY message_insert_admin ON "Message"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── MessageRecipient (TARGETED @mention) - T-MENTION-TARGET (2026-09-29) ────
--
-- RECURSION CONSTRAINT: "Lead" has a policy (lead_select_mentioned) that reads
-- this table, so this table's policies MUST NOT read "Lead" or "Message" back -
-- Postgres would raise `infinite recursion detected in policy for relation
-- "Lead"`. That is why leadId/organizationId are denormalized here and every
-- predicate below tests this table's OWN columns. See the migration of the same
-- name for the full rationale.
ALTER TABLE "MessageRecipient" ENABLE ROW LEVEL SECURITY;

-- Recipients see their OWN grant rows; no admin branch (an admin already sees
-- every note via message_select_team, so a wider policy would grant nothing new
-- while becoming a second, divergent statement of who can see what).
CREATE POLICY message_recipient_select_own ON "MessageRecipient"
  FOR SELECT
  USING (
    "MessageRecipient"."organizationId" = (SELECT app_org_id())
    AND "MessageRecipient"."userId" = current_setting('app.user_id', true)
  );

-- The sender writes the rows, in the same transaction as the message. Excludes
-- a self-mention (meaningless: the sender can already see the lead).
CREATE POLICY message_recipient_insert_author ON "MessageRecipient"
  FOR INSERT
  WITH CHECK (
    "MessageRecipient"."organizationId" = (SELECT app_org_id())
    AND "MessageRecipient"."userId" <> current_setting('app.user_id', true)
    AND current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC')
  );

-- No UPDATE policy: a grant is immutable. Editing who was mentioned would
-- silently change who can read a past note, so revocation is deliberately not
-- expressible; only the FK's ON DELETE CASCADE removes rows.

-- A mention grants the lead record (OWNER INSTRUCTION 2026-09-29: option A).
-- Separate permissive policy, so lead_select_telecaller and the manager/admin
-- branches are untouched. Self-contained - reads MessageRecipient's own columns.
CREATE POLICY lead_select_mentioned ON "Lead"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC')
    AND "Lead"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "MessageRecipient" mr
      WHERE mr."leadId" = "Lead"."id"
        AND mr."userId" = current_setting('app.user_id', true)
        AND mr."organizationId" = (SELECT app_org_id())
    )
  );

-- ...and the whole thread (option A). KEYED ON THE LEAD, not the message: the
-- first draft matched the mentioned message only, and the live probe showed the
-- exec could read the internal note but not the customer's message on the same
-- lead - a notification sending them to a thread they still could not read.
--
-- Consequence, deliberate: once mentioned on a lead, the recipient reads ALL
-- messages on that lead - past, present and future. That is what a grant means.
CREATE POLICY message_select_recipient ON "Message"
  FOR SELECT
  USING (
    "Message"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "MessageRecipient" mr
      WHERE mr."leadId" = "Message"."leadId"
        AND mr."userId" = current_setting('app.user_id', true)
        AND mr."organizationId" = (SELECT app_org_id())
        AND mr."leadId" IS NOT NULL
    )
  );

-- ── Booking (team-scoped via lead + denormalized org) ───────────────────────
ALTER TABLE "Booking" ENABLE ROW LEVEL SECURITY;

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): MANAGER's team check is
-- EXISTS-based against Team.managerId; the app.user_team_id GUC equality
-- fallback has been removed. ADMIN's clause is unchanged (already
-- unconditional, no team check).
CREATE POLICY booking_select_team ON "Booking"
  FOR SELECT
  USING (
    "Booking"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Booking"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'ADMIN')
          OR (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- The embedded ADMIN branch here (`l.teamId = app.user_team_id`) was dead
-- code (same reasoning as activity_insert_team) - harmless because
-- booking_write_admin below already grants ADMIN unconditional FOR ALL
-- access via Postgres's OR of overlapping permissive policies.
CREATE POLICY booking_write_team ON "Booking"
  FOR ALL
  USING (
    "Booking"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Booking"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  )
  WITH CHECK (
    "Booking"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Booking"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

-- T-BOOKING-ADMIN-WRITE (2026-09-11): allow ADMIN (and OWNER, which
-- downcasts to ADMIN at the RLS layer) to create/update/delete a Booking
-- for ANY lead. Mirrors the site_visit_insert_admin / message_insert_admin /
-- lead_insert_admin bypasses already shipped for the other via-lead tables.
-- The seed ADMIN/OWNER carry teamId=null -> app.user_team_id='' -> the
-- booking_write_team USING/WITH CHECK (l.teamId = '') rejects admin writes.
-- Postgres OR's overlapping FOR ALL policies: MANAGER still gets
-- team-equality enforcement, TELECALLER/SALES_EXEC still gate on ownerId.
CREATE POLICY booking_write_admin ON "Booking"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Reminder (ownerId-scoped; team visibility for managers) ─────────────────
ALTER TABLE "Reminder" ENABLE ROW LEVEL SECURITY;

CREATE POLICY reminder_select_owner ON "Reminder"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      "userId" = current_setting('app.user_id', true)
      OR current_setting('app.user_role', true) = 'ADMIN'
      OR current_setting('app.user_role', true) = 'MANAGER'
    )
  );

CREATE POLICY reminder_write_owner ON "Reminder"
  FOR ALL
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

-- T-CRONS (2026-09-07): explicit service-account policy so the reminder
-- cron (role=CRON_SERVICE) can claim any row regardless of owner. The
-- cron's updateMany(SCHEDULED → PROCESSING) was returning 0 rows because
-- reminder_write_owner is FOR ALL with userId=app.user_id and the cron
-- actor's userId='cron-service' doesn't match any real reminder's userId.
-- PostgreSQL OR's overlapping FOR ALL policies, so this policy is the
-- bypass for service-account jobs without removing the owner check for
-- real users.
--
-- Impersonation guard: the CRON_SERVICE branch requires BOTH
-- app.user_role='CRON_SERVICE' AND app.user_id='cron-service'. A user
-- who somehow sets app.user_role='CRON_SERVICE' but uses their own
-- userId cannot satisfy this AND clause, so they fall through to the
-- OR'd owner check and the bypass is denied. The cron is the only
-- legitimate caller of withRlsContext with role='CRON_SERVICE' (see
-- reminders.service.ts:tick), so userId='cron-service' is the
-- canonical service-account sentinel.
CREATE POLICY reminder_cron_service ON "Reminder"
  FOR ALL
  TO shadhil_app
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      (
        current_setting('app.user_role', true) = 'CRON_SERVICE'
        AND current_setting('app.user_id', true) = 'cron-service'
      )
      OR "userId" = current_setting('app.user_id', true)
    )
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND (
      (
        current_setting('app.user_role', true) = 'CRON_SERVICE'
        AND current_setting('app.user_id', true) = 'cron-service'
      )
      OR "userId" = current_setting('app.user_id', true)
    )
  );

-- ── Notification (only owner) ──────────────────────────────────────────────
ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;

CREATE POLICY notification_select_owner ON "Notification"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY notification_update_owner ON "Notification"
  FOR UPDATE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY notification_delete_owner ON "Notification"
  FOR DELETE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY notification_insert_owner ON "Notification"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

-- ── PushSubscription (only owner) ─────────────────────────────────────────
ALTER TABLE "PushSubscription" ENABLE ROW LEVEL SECURITY;

CREATE POLICY push_subscription_select_owner ON "PushSubscription"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY push_subscription_insert_owner ON "PushSubscription"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY push_subscription_update_owner ON "PushSubscription"
  FOR UPDATE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY push_subscription_delete_owner ON "PushSubscription"
  FOR DELETE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

-- ── PushNotification (only owner) ──────────────────────────────────────────
ALTER TABLE "PushNotification" ENABLE ROW LEVEL SECURITY;

CREATE POLICY push_notification_select_owner ON "PushNotification"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

CREATE POLICY push_notification_insert_owner ON "PushNotification"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "userId" = current_setting('app.user_id', true)
  );

-- ── AuditLog (admin sees all in org; others see their own) ─────────────────
ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;

CREATE POLICY auditlog_select_admin_or_owner ON "AuditLog"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR "userId" = current_setting('app.user_id', true)
    )
  );

CREATE POLICY auditlog_insert_any_authenticated ON "AuditLog"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_id', true) IS NOT NULL
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Consent (admin sees all in org; others see leads they own) ─────────────
ALTER TABLE "Consent" ENABLE ROW LEVEL SECURITY;

CREATE POLICY consent_select_admin_or_owner ON "Consent"
  FOR SELECT
  USING (
    "Consent"."organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR EXISTS (
        SELECT 1 FROM "Lead" l
        WHERE l.id = "Consent"."leadId"
          AND l."organizationId" = (SELECT app_org_id())
          AND (
            -- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): EXISTS-based
            -- Team.managerId check; the app.user_team_id GUC equality
            -- fallback has been removed.
            (current_setting('app.user_role', true) = 'MANAGER'
             AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
            OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
                AND (
                  l."ownerId" = current_setting('app.user_id', true)
                  OR l."coOwnerId" = current_setting('app.user_id', true)
                ))
          )
      )
    )
  );

-- The embedded ADMIN branch here (`l.teamId = app.user_team_id`) was dead
-- code (same reasoning as activity_insert_team) - unlike the other via-lead
-- tables, Consent never had a separate ADMIN INSERT bypass, so ADMIN could
-- never actually record a Consent row before this cutover. Fixed by adding
-- consent_insert_admin below (mirrors lead_insert_admin/message_insert_
-- admin/site_visit_write_admin), a genuine behavior fix, not just cleanup.
CREATE POLICY consent_insert_owner ON "Consent"
  FOR INSERT
  WITH CHECK (
    "Consent"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "Consent"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

CREATE POLICY consent_insert_admin ON "Consent"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
    -- T-CONSENT-ORG (2026-11-26): the row's org must be its LEAD's org, not
    -- only the actor's. Same predicate `consent_insert_owner` already carries.
    AND EXISTS (
      SELECT 1
        FROM "Lead" l
       WHERE l."id" = "Consent"."leadId"
         AND l."organizationId" = (SELECT app_org_id())
    )
  );

-- ────────────────────────────────────────────────────────────────────────────
-- T-CONSENT-ORG (2026-11-26): the column pair as a structural invariant.
-- ────────────────────────────────────────────────────────────────────────────
-- The policies above bind the app role only, so the owner role (BYPASSRLS:
-- every seed and every script) could still store a Consent row whose
-- organizationId names a tenant its lead does not belong to. The trigger closes
-- that for every writer, including an UPDATE.
--
-- SECURITY DEFINER so the check does not depend on the caller's own visibility
-- of the Lead: a legitimate writer may be unable to SELECT the lead whose org is
-- being verified, and treating "not found" as a rejection would refuse valid
-- writes.
CREATE OR REPLACE FUNCTION consent_org_matches_lead() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org TEXT;
BEGIN
  SELECT "organizationId" INTO v_org FROM "Lead" WHERE "id" = NEW."leadId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Consent.leadId % names no Lead', NEW."leadId"
      USING ERRCODE = '23503';
  END IF;
  IF NEW."organizationId" IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION
      'Consent.organizationId % is not its lead %''s org %',
      NEW."organizationId", NEW."leadId", v_org
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS consent_org_matches_lead_trg ON "Consent";
CREATE TRIGGER consent_org_matches_lead_trg
  BEFORE INSERT OR UPDATE OF "organizationId", "leadId" ON "Consent"
  FOR EACH ROW
  EXECUTE FUNCTION consent_org_matches_lead();

-- ────────────────────────────────────────────────────────────────────────────
-- Week 5 - ManagerAssignmentRule RLS (Plan §18 D2 + T-ARM-SCHEMA).
-- ────────────────────────────────────────────────────────────────────────────
-- The rules table is server-side state consulted by the engine at lead-
-- creation time (apps/backend/src/leads/leads.service.ts::create). Every
-- MANAGER needs to SELECT their team's rules so the engine can evaluate
-- them; ADMIN/OWNER see everything in the org. No INSERT/UPDATE/DELETE
-- policies - rule management is an admin-class concern, exercised today via
-- the seed/bootstrap path (DIRECT_DATABASE_URL bypasses RLS) and tomorrow
-- via a dedicated admin endpoint with its own RLS-friendly write path.
-- Until that endpoint ships, INSERT/UPDATE/DELETE return zero rows
-- (DEFAULT DENY) on the pooled role.
ALTER TABLE "ManagerAssignmentRule" ENABLE ROW LEVEL SECURITY;

-- T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): EXISTS-based
-- Team.managerId check; the app.user_team_id GUC equality fallback has
-- been removed.
CREATE POLICY managerassignmentrule_select_team ON "ManagerAssignmentRule"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      (
        current_setting('app.user_role', true) = 'MANAGER'
        AND EXISTS (
              SELECT 1 FROM "Team" t
              WHERE t."id" = "ManagerAssignmentRule"."teamId"
                AND t."managerId" = current_setting('app.user_id', true)
            )
      )
      OR current_setting('app.user_role', true) IN ('ADMIN', 'OWNER')
    )
  );
-- ────────────────────────────────────────────────────────────────────────────
-- AR-1 (2026-08-31): FORCE ROW LEVEL SECURITY.
-- ENABLE alone does NOT constrain the table owner - FORCE does. These run
-- after all policies; ALTER TABLE on an existing table is idempotent-safe
-- when wrapped in a guard via DO blocks (no-op if already forced).
-- Also grants the non-owner app role access (00-init.sql creates the role).
-- ────────────────────────────────────────────────────────────────────────────

-- 2026-11-28: the array below used to be a hand-written list of 27 names, and it
-- had rotted - Feedback, LeadFact, OutboundMessage, ProgressPhoto, ProjectOption,
-- ProjectStaffRole and WhatsappUnknownContact were ENABLED and not FORCED, which
-- is the drift this block was supposed to prevent. Ask the catalogue instead, so a
-- table added next year is covered without anyone remembering this file.
--
-- Caveat worth keeping: FORCE constrains the table OWNER only when that role is
-- not a superuser. `shadhil` is SUPERUSER with BYPASSRLS today, so these
-- statements make the invariant true without constraining that connection; see
-- TODOS.md.
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND c.relrowsecurity
  LOOP
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', t);
  END LOOP;
END
$$;

-- App role permissions: it owns nothing, so it needs SELECT/INSERT/UPDATE/
-- DELETE grants on every business table + sequences + Session/Account/
-- Verification (auth tables written by better-auth through the pooled path).
-- The migration (not this file) is the canonical application point when run
-- via prisma migrate; this block ALSO lives in the migration wrapper so a
-- plain `psql -f policies.sql` works identically.

-- Schema-level USAGE + CREATE grants for shadhil_app. Without USAGE on
-- `public`, the table-level GRANTs below are invisible to the role and
-- every app query fails with `42501 permission denied for schema public`
-- (or `42P01 relation does not exist`). Round 25 fix: explicit grants
-- added. CREATE is needed for Prisma's $executeRawUnsafe during bootstrap
-- migrations. Idempotent at the role level.
GRANT USAGE, CREATE ON SCHEMA public TO shadhil_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Lead','Activity','SiteVisit','Message','Booking','Reminder',
    'Notification','PushSubscription','PushNotification','AuditLog',
    'Consent','WebhookEvent','ManagerAssignmentRule','Team','Project',
    'Phase','Unit','StreamTicket','OutboundMessage',
    'ProjectOption','WhatsappUnknownContact','Organization',
    'TeamMember','ProjectTeam','MessageRecipient'
    -- NOTE: "Invite" is deliberately ABSENT here. It gets column-level UPDATE
    -- below, because a table-wide UPDATE grant would defeat the only defence
    -- against rewriting email/role/teamId (a WITH CHECK cannot see the OLD
    -- row). See the Invite block at the end of this file.
  ]
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO shadhil_app;', t);
  END LOOP;
END
$$;

-- Sequences (cuid is app-side; serial/backing sequences for safety)
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO shadhil_app;

-- Auth tables (better-auth writes these on the pooled URL too)
GRANT SELECT, INSERT, UPDATE, DELETE ON "User", "Session", "Account", "Verification" TO shadhil_app;

-- Jwks - better-auth's jwt() plugin key store. Added in migration
-- 20260831140000_add_jwks; original migration omitted the GRANTs
-- (Round 25 fix). Listed here for future psql -f policies.sql runs.
GRANT SELECT, INSERT, UPDATE, DELETE ON "Jwks" TO shadhil_app;

-- ────────────────────────────────────────────────────────────────────
-- T-E2b (2026-09-04): WebhookEvent + WhatsappUnknownContact RLS
-- ────────────────────────────────────────────────────────────────────
-- The RLS policies for these tables live in migration
-- 20260905000100_t_e2b_inbound_rls_and_grants/migration.sql.
-- This block adds the table-level GRANTs to shadhil_app (the role
-- migration runner / psql -f policies.sql may not have applied
-- them in a fresh deploy) and a mirror of the RLS policies so the
-- canonical policies.sql stays the source of truth for greenfield
-- deploys.
GRANT SELECT, INSERT, UPDATE, DELETE ON "WebhookEvent" TO shadhil_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "WhatsappUnknownContact" TO shadhil_app;

ALTER TABLE "WebhookEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WhatsappUnknownContact" ENABLE ROW LEVEL SECURITY;

-- CRON_SERVICE is a system role with no real user/org; withRlsContext sets
-- app.user_org_id to the target org ('ceid01lpfe1esm8jwsxid41k28' in the single-org
-- deploy) so these bypasses stay org-scoped.
CREATE POLICY webhook_cron_service_all ON "WebhookEvent"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY webhook_select_admin ON "WebhookEvent"
  FOR SELECT
  USING (
    (
      current_setting('app.user_role', true) = 'ADMIN'
      OR current_setting('app.user_role', true) = 'OWNER'
    )
    AND "organizationId" = (SELECT app_org_id())
  );

-- Outbound delivery feed: ADMIN/OWNER SELECT for the integrations
-- whatsapp-delivery page (2026-09-11). Without this, only CRON_SERVICE
-- (outbound_cron_service_select) can read OutboundMessage, so the ops feed
-- would return zero rows for staff. Org-scoped like the cron policy.
CREATE POLICY outbound_select_admin ON "OutboundMessage"
  FOR SELECT
  USING (
    (
      current_setting('app.user_role', true) = 'ADMIN'
      OR current_setting('app.user_role', true) = 'OWNER'
    )
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY webhook_update_admin ON "WebhookEvent"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- WhatsappUnknownContact.organizationId is NULLABLE (eng review Finding 3) -
-- org-less rows (legacy / pre-org) are kept visible to the system with
-- `"organizationId" IS NULL OR "organizationId" = app.user_org_id`, while
-- rows owned by a DIFFERENT org are never visible. This is the multi-org-safe
-- form: NULL rows belong to no org, so they cannot leak across tenants.
CREATE POLICY wa_unknown_cron_service_all ON "WhatsappUnknownContact"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND ("organizationId" IS NULL OR "organizationId" = (SELECT app_org_id()))
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND ("organizationId" IS NULL OR "organizationId" = (SELECT app_org_id()))
  );

-- Admin-class (ADMIN/OWNER/MANAGER) can see and update the follow-up
-- queue. The WhatsappUnknownContact table has no teamId column -
-- the queue is company-wide, not per-team - so the policy is just
-- role-based. T-E2b follow-up: telecallers see the result via the
-- converted Lead on the existing Leads page, not here.
CREATE POLICY wa_unknown_select_admin_class ON "WhatsappUnknownContact"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN ('ADMIN', 'OWNER', 'MANAGER')
    AND ("organizationId" IS NULL OR "organizationId" = (SELECT app_org_id()))
  );

CREATE POLICY wa_unknown_update_admin_class ON "WhatsappUnknownContact"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) IN ('ADMIN', 'OWNER', 'MANAGER')
    AND ("organizationId" IS NULL OR "organizationId" = (SELECT app_org_id()))
  )
  WITH CHECK (
    current_setting('app.user_role', true) IN ('ADMIN', 'OWNER', 'MANAGER')
    AND ("organizationId" IS NULL OR "organizationId" = (SELECT app_org_id()))
  );

-- T-E2b follow-up (2026-09-05): INSERT bypass for admin-class so
-- test fixtures and operator tools can seed PENDING rows. The
-- webhook (CRON_SERVICE) already has its own FOR-ALL policy.
-- DELETE is intentionally NOT added here - see migration
-- 20260905000300 for the rationale.
CREATE POLICY wa_unknown_insert_admin_class ON "WhatsappUnknownContact"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) IN ('ADMIN', 'OWNER', 'MANAGER')
    AND ("organizationId" IS NULL OR "organizationId" = (SELECT app_org_id()))
  );

-- ────────────────────────────────────────────────────────────────────
-- T-E2b (2026-09-04): Message INSERT bypass for CRON_SERVICE
-- ────────────────────────────────────────────────────────────────────
-- The WhatsApp inbound webhook handler creates Message rows
-- (channel=WHATSAPP, direction=INBOUND) when a lead replies. The
-- handler runs as CRON_SERVICE - no app.user_id is set, because
-- the sender is the lead (a customer), not an internal user. The
-- existing message_insert_team policy gates on app.user_id being
-- set to a staff member, which doesn't apply for inbound leads.
--
-- Adding this CRON_SERVICE bypass lets the handler insert messages
-- without needing to fake an internal user_id. The row's
-- visibility is still gated by the lead's existing select_team
-- policy (the Message row is visible to the lead's team only).
-- ────────────────────────────────────────────────────────────────────
-- T-E2b (2026-09-04): OutboundMessage CRON_SERVICE bypass (for the
-- outbound cron processor, apps/backend/src/whatsapp/outbound.cron.ts)
-- ────────────────────────────────────────────────────────────────────
-- The cron processor (OutboundCronService) runs as CRON_SERVICE and
-- needs full read+update on OutboundMessage rows to:
--   1. SELECT PENDING rows (claimPending → findMany)
--   2. UPDATE rows from PENDING → SENDING (the claim lease)
--   3. UPDATE rows from SENDING → SENT/FAILED/PENDING (after sendOne)
-- The existing outbound_update_cron_service policy only covers
-- UPDATE - not SELECT. Without a SELECT bypass, the cron's
-- findMany returns zero rows and no messages ever get sent.
-- The INSERT policy (outbound_insert_authenticated) already covers
-- the chat-service enqueue path; we don't change that. The DELETE
-- policy (outbound_delete_admin) is for operator cleanup.
--
-- CURRENT DEFINITION (2026-11-30, supersedes 20260904233000 and
-- 20261130120000_outbound_insert_org_scope). The original arm read only
-- `app.user_id IS NOT NULL`, so an authenticated actor from one tenant could
-- stamp a row for another; measured on production, a test-org token inserted a
-- row carrying the production org id and the cron would have sent it. Every
-- org comparison carries the tenant token, and this one now does too:
--
--   CREATE POLICY outbound_insert_authenticated ON "OutboundMessage"
--     FOR INSERT
--     WITH CHECK (
--       current_setting('app.user_id', true) IS NOT NULL
--       AND "organizationId" = (SELECT app_org_id())
--     );
CREATE POLICY outbound_cron_service_select ON "OutboundMessage"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY outbound_cron_service_insert ON "OutboundMessage"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ────────────────────────────────────────────────────────────────────
-- Message INSERT bypass for CRON_SERVICE
-- ────────────────────────────────────────────────────────────────────
-- The WhatsApp inbound webhook handler creates Message rows
-- (channel=WHATSAPP, direction=INBOUND) when a lead replies. The
-- handler runs as CRON_SERVICE - no app.user_id is set, because
-- the sender is the lead (a customer), not an internal user. The
-- existing message_insert_team policy gates on app.user_id being
-- set to a staff member, which doesn't apply for inbound leads.
--
-- Adding this CRON_SERVICE bypass lets the handler insert messages
-- without needing to fake an internal user_id. The row's
-- visibility is still gated by the lead's existing select_team
-- policy (the Message row is visible to the lead's team only).
CREATE POLICY message_insert_cron_service ON "Message"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  );

-- Message DELETE bypass for ADMIN/CRON_SERVICE (cleanup paths,
-- e.g. test fixtures, manual purges). Without this, the bare
-- shadhil_app role cannot delete Message rows at all - only
-- inheritance via Lead/OutboundMessage cascade works in
-- production. The chat test cleanup and the cron test cleanup
-- both rely on this policy.
CREATE POLICY message_delete_admin_or_cron ON "Message"
  FOR DELETE
  USING (
    (
      current_setting('app.user_role', true) = 'ADMIN'
      OR current_setting('app.user_role', true) = 'CRON_SERVICE'
    )
    AND "organizationId" = (SELECT app_org_id())
  );

-- OutboundMessage status updates from the WhatsApp status webhook
-- (delivered/read/failed) also run as CRON_SERVICE. The existing
-- outbound_update_team policy requires the actor to be a staff
-- member with lead visibility, which doesn't apply - the actor IS
-- the system. Add a CRON_SERVICE bypass.
CREATE POLICY outbound_update_cron_service ON "OutboundMessage"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  );

-- The inbound handler also needs to SELECT the Lead (to look it
-- up by phoneE164) and SELECT the existing WhatsappUnknownContact
-- row (for the upsert path). The existing lead_select_* policies
-- require staff-role context; add a CRON_SERVICE bypass so the
-- system can resolve "is this phone a known lead?" without
-- faking a staff user. The CRON_SERVICE role then writes
-- Message (via the CRON_SERVICE bypass above) - the Message row
-- inherits the lead's visibility through the message_select_team
-- policy, so staff still only see messages for leads they own.
CREATE POLICY lead_select_cron_service ON "Lead"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-OVERDUE-ALERTS (2026-09-18): the overdue-alert cron updates
-- Lead.lastOverduePushedAt (the every-1-hour dedupe stamp) for NEW + overdue
-- leads. lead_select_cron_service grants SELECT; without an UPDATE bypass the
-- cron's update() returns zero rows. Same impersonation guard as the reminder
-- cron policy (must be role=CRON_SERVICE AND user_id='cron-service').
CREATE POLICY lead_update_cron_service ON "Lead"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
    AND "organizationId" = (SELECT app_org_id())
  );

-- WhatsappUnknownContact SELECT for the upsert: the existing
-- cron_service_all policy already covers this (FOR ALL = all
-- commands), so no extra policy needed.

-- ── Project (registry - T-ProjectSwitch, 2026-09-05) ────────────────────────
-- ENABLE + policies landed in migration 20260905203000 (previously the
-- table had FORCE without ENABLE and zero policies - RLS was a no-op).
-- SELECT is open to every authenticated role (the sidebar switcher needs
-- the registry; RERA/CMDA are public-record fields) - but STILL org-gated
-- so an actor only sees their own org's projects. Writes are
-- ADMIN-class; OWNER-only delete is enforced ABOVE this layer in
-- ProjectsService (withRlsContext downcasts OWNER→ADMIN, so the GUC
-- cannot distinguish them - the service's JWT role check is the precise
-- wall, this policy is the second wall).
ALTER TABLE "Project" ENABLE ROW LEVEL SECURITY;

CREATE POLICY project_select_any_authenticated ON "Project"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY project_insert_admin ON "Project"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY project_update_admin ON "Project"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY project_delete_admin ON "Project"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── Team (T-TEAM-CRUD, 2026-09-13) ──────────────────────────────────────────
-- ENABLE + policies land in migration 20260913000000 - previously the
-- table had FORCE without ENABLE and zero policies, so RLS was a no-op
-- (Team access was only gated by app code). Mirrors Project's policy shape
-- exactly. SELECT is open to every authenticated role (the sidebar
-- TeamSwitcher + create-user dialog need the list) but still org-gated.
-- Writes are ADMIN-class; OWNER travels as ADMIN at this layer (rls.ts
-- downcast) - the service is the precise wall (ADMIN/OWNER check +
-- members/manager delete-guard).
ALTER TABLE "Team" ENABLE ROW LEVEL SECURITY;

CREATE POLICY team_select_any_authenticated ON "Team"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

-- Issue #7 slice 1 fix (2026-10-27): member-scoped ENGINEER SELECT.
-- The customer-progress membership join (ProjectTeam -> Team -> TeamMember)
-- needs the Team row itself; without this policy an assigned engineer 403s.
-- Mirrors project_team_select_engineer - org + role + membership check,
-- never org-wide. Ships in migration 20261027160000_engineer_team_select.
-- The membership check goes through the SECURITY DEFINER helper
-- team_member_exists(): a raw EXISTS subquery on "TeamMember" recurses
-- (TeamMember's own SELECT policy subqueries Team.managerId -> 42P17
-- infinite recursion), and the helper reads TeamMember outside RLS with
-- search_path locked. project_team_select_engineer (from the slice-1
-- migration) is revised to the same helper in the same migration - its
-- EXISTS shape would have recursed identically once Team opened up.
CREATE POLICY team_select_engineer ON "Team"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ENGINEER'
    AND team_member_exists("Team"."id", current_setting('app.user_id', true))
  );

CREATE POLICY team_insert_admin ON "Team"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY team_update_admin ON "Team"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY team_delete_admin ON "Team"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ── TeamMember / ProjectTeam (T-TEAM-AUTHORITATIVE, 2026-09-13) ─────────────
-- ENABLE + policies land in migration 20260913010000 - additive expand-phase
-- tables (see Decision Audit Trail #39 in IMPLEMENTATION-PLAN-v1.md). Both
-- tables are net-new; there is no legacy policy to migrate.
--
-- TeamMember SELECT is intentionally non-recursive (design doc requirement):
-- own memberships, teams the actor manages (Team.managerId - not a query
-- back into TeamMember, so no self-reference), or organization ADMIN. It
-- does NOT let an ordinary team member see who else is on their team via
-- this policy alone - that "who's on my team" view is a service-layer
-- concern (TeamAccessService) once the removal-flow endpoints exist; for
-- now this is the minimum safe SELECT surface for the additive backfill to
-- be verifiable without opening membership to every authenticated role.
ALTER TABLE "TeamMember" ENABLE ROW LEVEL SECURITY;

CREATE POLICY teammember_select_own_or_managed_or_admin ON "TeamMember"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR "userId" = current_setting('app.user_id', true)
      OR EXISTS (
        SELECT 1 FROM "Team" t
        WHERE t."id" = "TeamMember"."teamId"
          AND t."managerId" = current_setting('app.user_id', true)
      )
    )
  );

CREATE POLICY teammember_write_admin ON "TeamMember"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-MANAGER-MEMBERSHIP-WRITE (2026-09-13): a MANAGER may add/remove
-- TeamMember rows, but ONLY on teams they manage. This closes a gap where
-- the service + design doc granted the action while RLS rejected it:
-- TeamAccessService.canMutateTeam returns true for a MANAGER on a team they
-- lead, and the design doc's authorization matrix says
-- "Add/remove TeamMember | Managed teams only", but teammember_write_admin
-- is ADMIN-only - so a MANAGER's write failed with
-- `42501 new row violates row-level security policy`.
--
-- Scope is deliberately NARROWER than the phase_manager_write precedent
-- (which widens by role only): the matrix restricts a MANAGER to MANAGED
-- teams, so this mirrors lead_insert_manager / lead_select_manager's
-- `Team.managerId = app.user_id` EXISTS check rather than granting
-- org-wide write. A MANAGER therefore cannot touch another manager's team,
-- and cannot add themselves to a team they don't lead.
--
-- Postgres OR's overlapping permissive policies, so this is ADDITIVE
-- alongside teammember_write_admin: ADMIN (and OWNER, downcast to ADMIN in
-- rls.ts) keeps org-wide write; MANAGER gains managed-team write.
--
-- NOTE ON DELETE: FOR DELETE is gated by USING only. Before this policy a
-- MANAGER's deleteMany matched 0 rows and reported `count: 0` - a SILENT
-- no-op rather than an error (the RLS-hidden row is simply not matched).
-- Adding this policy makes the intent explicit: a MANAGER's delete on a
-- team they lead now actually deletes. Never treat `count: 0` from a
-- deleteMany/updateMany as proof the row was absent - it may mean the actor
-- could not see it (see references/known-runtime-bugs.md Bug 12).
CREATE POLICY teammember_write_manager ON "TeamMember"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Team" t
      WHERE t."id" = "TeamMember"."teamId"
        AND t."managerId" = current_setting('app.user_id', true)
    )
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Team" t
      WHERE t."id" = "TeamMember"."teamId"
        AND t."managerId" = current_setting('app.user_id', true)
    )
  );

-- ProjectTeam SELECT mirrors Project/Team's shape exactly: any authenticated
-- business role, org-gated. Writes are ADMIN-class for now; the eventual
-- Owner/Admin "Link team" / "Unlink" endpoints (UI3 in the design doc) are
-- the precise wall above this layer, same pattern as Project/Team.
ALTER TABLE "ProjectTeam" ENABLE ROW LEVEL SECURITY;

CREATE POLICY projectteam_select_any_authenticated ON "ProjectTeam"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY projectteam_write_admin ON "ProjectTeam"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-TEAM-ROUND-ROBIN (2026-10-08): ProjectTeam."lastAssignedAt" is the
-- auto-assign rotation cursor. It is NOT application-writable under the policy
-- above (ADMIN only); it advances through advance_project_team_cursor(), a
-- SECURITY DEFINER function created by migration
-- 20261008150000_project_team_round_robin, scoped to app.user_org_id.

-- ────────────────────────────────────────────────────────────────────────────
-- T-INV-SYNC (2026-09-15): Unit.status is DERIVED from the booking lifecycle.
-- ────────────────────────────────────────────────────────────────────────────
-- Unit.status used to be a hand-maintained duplicate of Booking.status, kept
-- in step by bookings.service.ts inside a user-scoped RLS transaction. The
-- Unit UPDATE policy below (unit_update_admin) is ADMIN-only, so for
-- MANAGER / SALES_EXEC / TELECALLER that write matched zero rows SILENTLY -
-- the inventory grid and the bookings list drifted apart with no error.
--
-- The sync now lives in a trigger on "Booking" whose function is SECURITY
-- DEFINER (owned by the table owner), so it is not subject to the caller's
-- RLS visibility: every role, script and cron gets the same result. The
-- function definitions + trigger are created by migration
-- 20260915060000_unit_status_sync; the policies below are unchanged in
-- intent - they are restated here so the canonical file states explicitly
-- that Unit.status is not an application-writable field.
--
-- unit_update_admin stays ADMIN-only ON PURPOSE: an admin may still mark a
-- unit SOLD/AVAILABLE off-pipeline (documented manual override), and that
-- manual edit is what the trigger overwrites the next time a booking on that
-- unit changes.
--
-- See also: "one_active_booking_per_unit" partial unique index (same
-- migration) - at most one HOLD/TOKEN/APPROVED booking per unit.

-- ── T-CRON-MULTITENANT (2026-10-09) ─────────────────────────────────────────
-- cron_list_org_ids(): SECURITY DEFINER, ids only, callable solely by the cron
-- service account (role=CRON_SERVICE AND user_id=cron-service). Lets system
-- crons iterate organizations instead of trusting PUBLIC_ORG_ID. Canonical copy
-- lives in migrations/20261009030000_cron_list_org_ids/migration.sql.

-- T-VISIT-REMINDER (2026-10-09): see migration 20261009050000_visit_reminders.
--   site_visit_select_cron_service / site_visit_update_cron_service:
--     role=CRON_SERVICE AND user_id='cron-service' AND org match.
--   org_update_admin: ADMIN/OWNER may update their own Organization row.

-- ────────────────────────────────────────────────────────────────────────────
-- Issue #7 slice 1 (2026-10-26): Customer progress - ProgressPhoto +
-- ProjectStaffRole. Live policies: migration 20261026160800 (this catalog
-- mirrors it; the migration is the shipped artifact).
-- ────────────────────────────────────────────────────────────────────────────
-- Access model: a site photo is visible to
--   * the project's staff, i.e. members of ProjectTeam-linked teams
--     (Unit has no projectId - the membership join goes
--     Unit.phaseId → Phase.projectId → ProjectTeam → TeamMember, plus the
--     Team.managerId arm so a team manager keeps the access of their team),
--   * ADMIN + OWNER org-wide (OWNER travels as ADMIN at the GUC layer).
-- Writes are FOUR-armed since 2026-11-29 (progress_photo_update / _delete):
-- ADMIN org-wide; the CREATOR on their own photo (createdBy = app.user_id, and
-- a capture role); the project's PHOTO_LEAD (also restricted to a capture role);
-- or the MANAGER of a team linked to the photo's project.
-- 2026-11-07: this catalog previously described a DIFFERENT set of policies
-- (progress_photo_write_member / _creator_update / _creator_delete /
-- _lead_write) that were never created in the database, and omitted the
-- Team.managerId arm from SELECT - so a fresh DB rebuilt from this file gave
-- a team manager an empty photo timeline with no error. Resynced verbatim
-- against migration 20261026160800; a diff of the two was empty afterwards.
-- PHOTO_LEAD is per-project (ProjectStaffRole.kind='PHOTO_LEAD') - never
-- per-team, because a team linked to multiple projects must not carry the
-- authority to sibling projects. Admin-only writes on the authority table.
-- Cross-project and sales-table (Lead/Message/Booking) denials are EMPTY
-- SET, by design - the service layer is the messaging wall.

ALTER TABLE "ProgressPhoto" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProgressPhoto" FORCE ROW LEVEL SECURITY;

-- 2026-11-29 SITE ROLE MATRIX: the four surfaces that stated this authority had
-- drifted (NestJS role list, web capture flag, INSERT policy, UPDATE/DELETE
-- policy). The shipped lists now live in
-- packages/api-types/src/site-authority.ts and the migration
-- 20261129120000_site_role_matrix is the database half:
--   CAPTURE_ROLES    = ENGINEER, MANAGER   (INSERT)
--   PHOTO_LEAD_ROLES = ENGINEER, MANAGER   (the lead arm is inert for any other role)
--   SITE_PAGE_ROLES  = ENGINEER, MANAGER, ADMIN, OWNER (page gate, not a policy)
-- TELECALLER / SALES_EXEC lost INSERT: they reach the route as ordinary team
-- members, and the first photo of the day per villa fires a buyer-facing
-- WhatsApp site update - a messaging permission must not ride on team
-- membership. A MANAGER inserts only on a villa assigned to an engineer on a
-- team they lead; UPDATE/DELETE gained the manager arm (fix what you can see).
-- progress-rls.test.ts parses the API lists and fails when these drift again.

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

-- 2. INSERT: capture roles only; a MANAGER on an assigned villa their team owns,
--    or on an unassigned villa of a project where they lead a team (2026-11-30).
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
ALTER TABLE "ProjectStaffRole" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProjectStaffRole" FORCE ROW LEVEL SECURITY;

CREATE POLICY project_staff_role_select_own_or_admin ON "ProjectStaffRole"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      "userId" = current_setting('app.user_id', true)
      OR current_setting('app.user_role', true) = 'ADMIN'
    )
  );

CREATE POLICY project_staff_role_write_admin ON "ProjectStaffRole"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY project_staff_role_delete_admin ON "ProjectStaffRole"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ENGINEER reads on the dependency surfaces (member-scoped, never org-wide):
-- migration 20261026160800 adds project_team_select_engineer, and the
-- unit/phase engineer policies alongside these (see unit_select_team_member /
-- phase_select_team_member). Project SELECT for engineers rides the same
-- ProjectTeam join added by that migration. REVISION: migration
-- 20261027160000_engineer_team_select rewrites project_team_select_engineer
-- to use the team_member_exists() SECURITY DEFINER helper (raw EXISTS on
-- TeamMember recursed with TeamMember's own policy once Team opened up) and
-- adds team_select_engineer on Team (see the Team block above).
--
-- Helper: progress_photo_creator_label(photo_id) SECURITY DEFINER resolves
-- (creator_name, creator_is_photo_lead) for a photo the caller can read -
-- visibility-predicated and fail-closed without GUCs (search_path locked).
--
-- BATCHED VARIANT (2026-11-09, migration 20261109180000): the timeline read
-- path calls progress_photo_creator_labels(TEXT[]) instead - one call per page
-- rather than one per photo. 50 sequential calls measured 117ms against 4ms
-- batched. The visibility predicate, the org gate and the fail-closed GUC guard
-- are unchanged and applied PER PHOTO; the only behavioural difference is that
-- a photo the caller cannot read contributes NO ROW instead of a (NULL, NULL)
-- row, which the mapper resolves to the same "Unknown" label.
-- The single-id function above stays: progress-rls.test.ts pins it, and it is
-- the readable reference for the access shape.

-- ────────────────────────────────────────────────────────────────────────────
-- LeadFact (T-LEAD-FACTS, 2026-11-05)
-- ────────────────────────────────────────────────────────────────────────────
-- Visibility mirrors Activity/SiteVisit/Message: org + a Lead the actor may
-- see, with MANAGER resolved through Team.managerId (multi-team) and staff
-- through owner/co-owner. ENGINEER has NO policy here on purpose - site staff
-- see progress photos, not leads, and permissive-by-absence denies.
--
-- DELETE is admin-only: the product never deletes a fact (a human dismisses
-- one). The policy exists for admin tooling and for test cleanup, which runs
-- as ADMIN; without it `deleteMany` returns 0 silently and rows leak between
-- test runs.
GRANT SELECT, INSERT, UPDATE, DELETE ON "LeadFact" TO shadhil_app;

ALTER TABLE "LeadFact" ENABLE ROW LEVEL SECURITY;

CREATE POLICY lead_fact_select_team ON "LeadFact"
  FOR SELECT
  USING (
    "LeadFact"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "LeadFact"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'ADMIN')
          OR (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

CREATE POLICY lead_fact_insert_team ON "LeadFact"
  FOR INSERT
  WITH CHECK (
    "LeadFact"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "LeadFact"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  );

CREATE POLICY lead_fact_insert_admin ON "LeadFact"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "LeadFact"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
    )
  );

CREATE POLICY lead_fact_update_team ON "LeadFact"
  FOR UPDATE
  USING (
    "LeadFact"."organizationId" = (SELECT app_org_id())
    AND EXISTS (
      SELECT 1 FROM "Lead" l
      WHERE l.id = "LeadFact"."leadId"
        AND l."organizationId" = (SELECT app_org_id())
        AND (
          (current_setting('app.user_role', true) = 'MANAGER'
              AND EXISTS (
                SELECT 1 FROM "Team" t
                WHERE t."id" = l."teamId"
                  AND t."managerId" = current_setting('app.user_id', true)
              ))
          OR (current_setting('app.user_role', true) IN ('TELECALLER', 'SALES_EXEC', 'MANAGER')
              AND (
                l."ownerId" = current_setting('app.user_id', true)
                OR l."coOwnerId" = current_setting('app.user_id', true)
              ))
        )
    )
  )
  WITH CHECK (
    "LeadFact"."organizationId" = (SELECT app_org_id())
  );

CREATE POLICY lead_fact_update_admin ON "LeadFact"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY lead_fact_delete_admin ON "LeadFact"
  FOR DELETE
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ════════════════════════════════════════════════════════════════════════════
-- Slice-1 ENGINEER policies (mirror of migration 20261026160800 +
-- 20261027160000). These were deployed but missing from this canonical file;
-- mirrored verbatim in the slice-2 change so the file matches the database.
-- ════════════════════════════════════════════════════════════════════════════
CREATE POLICY project_select_team_member ON "Project"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ENGINEER'
    AND EXISTS (
      SELECT 1 FROM "ProjectTeam" pt
      JOIN "TeamMember" tm ON tm."teamId" = pt."teamId"
      WHERE pt."projectId" = "Project"."id"
        AND tm."userId" = current_setting('app.user_id', true)
    )
  );

CREATE POLICY phase_select_team_member ON "Phase"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ENGINEER'
    AND EXISTS (
      SELECT 1 FROM "ProjectTeam" pt
      JOIN "TeamMember" tm ON tm."teamId" = pt."teamId"
      WHERE pt."projectId" = "Phase"."projectId"
        AND tm."userId" = current_setting('app.user_id', true)
    )
  );

CREATE POLICY project_team_select_engineer ON "ProjectTeam"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ENGINEER'
    AND team_member_exists("ProjectTeam"."teamId", current_setting('app.user_id', true))
  );

-- Narrowed 2026-11-10: an ENGINEER sees only the units assigned to them.
-- Replaces unit_select_team_member (any unit of a team-linked project).
CREATE POLICY unit_select_assigned_engineer ON "Unit"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ENGINEER'
    AND "assignedEngineerId" = current_setting('app.user_id', true)
  );

-- All unit ids of a project, visibility-independent (SECURITY DEFINER): the
-- notification inbox must still resolve the project's units for an engineer
-- who has just been unassigned (they can no longer read the Unit row).
CREATE OR REPLACE FUNCTION project_unit_ids(p_project_id TEXT)
  RETURNS SETOF TEXT
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT u."id"
    FROM "Unit" u
    JOIN "Phase" ph ON ph."id" = u."phaseId"
    WHERE ph."projectId" = p_project_id
      AND u."organizationId" = (SELECT app_org_id())
  $$;
REVOKE ALL ON FUNCTION project_unit_ids(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION project_unit_ids(TEXT) TO shadhil_app;

-- ════════════════════════════════════════════════════════════════════════════
-- Slice 2: CUSTOMER portal (migration 20261106160000_customer_portal_slice2)
--
-- READ-ONLY. No INSERT/UPDATE/DELETE policy exists for CUSTOMER anywhere.
-- Permissive-OR: every policy is FOR SELECT, org-gated, and gated on a
-- CUSTOMER-only predicate, so it cannot widen any staff role's reads.
-- Helpers are SECURITY DEFINER (RLS recursion, see team_member_exists above);
-- they compare u."role"::text because the migration adds the enum value in
-- the same transaction (55P04).
-- progress_photo_creator_label() gains a customer arm in the same migration
-- (CREATE OR REPLACE; the function body lives in that migration).
-- The spec's push_*_portal_service policies are intentionally NOT created:
-- PortalNotifier delivers under each recipient's own context.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION customer_lead_id() RETURNS TEXT
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT u."customerLeadId"
    FROM "User" u
    WHERE u."id" = current_setting('app.user_id', true)
      AND u."organizationId" = (SELECT app_org_id())
      AND u."role"::text = 'CUSTOMER'
      AND u."deletedAt" IS NULL
      AND u."customerLeadId" IS NOT NULL
  $$;
REVOKE ALL ON FUNCTION customer_lead_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_lead_id() TO shadhil_app;

-- T-PORTAL-PHONE (2026-11-26): the buyer's own mobile number, for the portal.
-- Lead has no CUSTOMER SELECT policy by design (internal notes, pricing,
-- ownership), and RLS cannot grant one column, so the portal reads exactly one
-- column through this function with the buyer's own context. It does not restate
-- "which lead is this buyer" - customer_lead_id() answers that - and it adds the
-- one condition that function cannot carry: nothing constrains
-- User.customerLeadId to point inside the user's own tenant.
CREATE OR REPLACE FUNCTION customer_self_phone() RETURNS TEXT
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT l."phone"
    FROM "Lead" l
    WHERE l."id" = customer_lead_id()
      AND l."organizationId" = (SELECT app_org_id())
  $$;
REVOKE ALL ON FUNCTION customer_self_phone() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_self_phone() TO shadhil_app;

CREATE OR REPLACE FUNCTION customer_can_read_unit(p_unit_id TEXT) RETURNS BOOLEAN
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
      SELECT 1
      FROM "Booking" b
      JOIN "Lead" l ON l."id" = b."leadId"
      WHERE b."unitId" = p_unit_id
        AND b."status" = 'APPROVED'
        AND b."organizationId" = (SELECT app_org_id())
        AND l."organizationId" = (SELECT app_org_id())
        AND b."leadId" = customer_lead_id()
    )
  $$;
REVOKE ALL ON FUNCTION customer_can_read_unit(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_can_read_unit(TEXT) TO shadhil_app;

CREATE OR REPLACE FUNCTION unit_customer_user_ids(p_unit_id TEXT) RETURNS SETOF TEXT
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT DISTINCT u."id"
    FROM "Booking" b
    JOIN "Lead" l ON l."id" = b."leadId"
    JOIN "User" u ON u."customerLeadId" = l."id"
    WHERE b."unitId" = p_unit_id
      AND b."status" = 'APPROVED'
      AND b."organizationId" = (SELECT app_org_id())
      AND l."organizationId" = (SELECT app_org_id())
      AND u."organizationId" = (SELECT app_org_id())
      AND u."role"::text = 'CUSTOMER'
      AND u."deletedAt" IS NULL
  $$;
REVOKE ALL ON FUNCTION unit_customer_user_ids(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION unit_customer_user_ids(TEXT) TO shadhil_app;

-- T-SITE-BUYER (2026-11-30): the buyer of a villa, for the site-update send.
-- A manager may now capture on an UNASSIGNED villa of a project they lead a team
-- on (20261129230000), but `booking_select_team` keys the manager arm on the
-- LEAD's team, so the buyer of such a villa was unreadable and every such update
-- was recorded SKIPPED_NO_BUYER - saved, never sent. This function answers one
-- question for one unit and returns at most one row. It widens nothing: the
-- Booking and Lead policies are unchanged, and site-update-buyer-rls.test.ts
-- asserts both directions (the buyer is readable, the booking is not).
-- Authority mirrors the capture arms of progress_photo_insert_member, because a
-- buyer read must never be wider than the capture that triggers it.
CREATE OR REPLACE FUNCTION site_update_buyer(p_unit_id TEXT)
RETURNS TABLE (lead_id TEXT, full_name TEXT, phone_e164 TEXT, phone TEXT)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    WITH me AS (
      SELECT NULLIF(current_setting('app.user_id', true), '')   AS user_id,
             NULLIF(current_setting('app.user_role', true), '') AS user_role
    ),
    latest AS (
      SELECT b."leadId" AS lead_id, b."unitId" AS unit_id
      FROM "Booking" b
      WHERE b."unitId" = p_unit_id
        AND b."organizationId" = (SELECT app_org_id())
        AND b."status" IN ('HOLD', 'TOKEN', 'APPROVED')
      ORDER BY b."createdAt" DESC
      LIMIT 1
    )
    SELECT l."id", l."name", l."phoneE164", l."phone"
    FROM latest
    JOIN "Lead" l   ON l."id" = latest.lead_id
    JOIN "Unit" u   ON u."id" = latest.unit_id
    JOIN "Phase" ph ON ph."id" = u."phaseId"
    CROSS JOIN me
    WHERE me.user_id IS NOT NULL
      AND l."organizationId" = (SELECT app_org_id())
      AND u."organizationId" = (SELECT app_org_id())
      AND (
        me.user_role = 'ADMIN'
        OR (
          me.user_role = 'ENGINEER'
          AND u."assignedEngineerId" = me.user_id
          AND EXISTS (
            SELECT 1 FROM "ProjectTeam" pt
            JOIN "TeamMember" tm ON tm."teamId" = pt."teamId"
            WHERE pt."projectId" = ph."projectId"
              AND pt."organizationId" = (SELECT app_org_id())
              AND tm."userId" = me.user_id
          )
        )
        OR (
          me.user_role = 'MANAGER'
          AND (
            -- (a) assigned villa: the assignee sits on a team they lead.
            (
              u."assignedEngineerId" IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM "ProjectTeam" pt
                JOIN "Team" t ON t."id" = pt."teamId"
                JOIN "TeamMember" tm ON tm."teamId" = t."id"
                WHERE pt."projectId" = ph."projectId"
                  AND pt."organizationId" = (SELECT app_org_id())
                  AND t."managerId" = me.user_id
                  AND t."deletedAt" IS NULL
                  AND tm."userId" = u."assignedEngineerId"
              )
            )
            -- (b) unassigned villa on a project they lead a team on.
            OR (
              u."assignedEngineerId" IS NULL
              AND EXISTS (
                SELECT 1 FROM "ProjectTeam" pt
                JOIN "Team" t ON t."id" = pt."teamId"
                WHERE pt."projectId" = ph."projectId"
                  AND pt."organizationId" = (SELECT app_org_id())
                  AND t."managerId" = me.user_id
                  AND t."deletedAt" IS NULL
              )
            )
            -- (c) they own or co-own the lead.
            OR l."ownerId" = me.user_id
            OR l."coOwnerId" = me.user_id
          )
        )
      )
  $$;
REVOKE ALL ON FUNCTION site_update_buyer(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION site_update_buyer(TEXT) TO shadhil_app;

-- True when the caller can read some unit in this phase / project (APPROVED
-- booking on their lead). Needed as helpers, not inline subqueries: Unit's
-- engineer policy already subqueries Phase, so a Phase policy that subqueried
-- Unit would form a policy cycle (42P17 "infinite recursion detected in
-- policy for relation Unit"). Found by the slice-1 progress-rls suite going
-- red the first time the customer policies were applied.
CREATE OR REPLACE FUNCTION customer_can_read_phase(p_phase_id TEXT) RETURNS BOOLEAN
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
      SELECT 1
      FROM "Unit" u
      WHERE u."phaseId" = p_phase_id
        AND u."organizationId" = (SELECT app_org_id())
        AND customer_can_read_unit(u."id")
    )
  $$;

REVOKE ALL ON FUNCTION customer_can_read_phase(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_can_read_phase(TEXT) TO shadhil_app;

CREATE OR REPLACE FUNCTION customer_can_read_project(p_project_id TEXT) RETURNS BOOLEAN
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
      SELECT 1
      FROM "Phase" ph
      JOIN "Unit" u ON u."phaseId" = ph."id"
      WHERE ph."projectId" = p_project_id
        AND u."organizationId" = (SELECT app_org_id())
        AND customer_can_read_unit(u."id")
    )
  $$;

REVOKE ALL ON FUNCTION customer_can_read_project(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_can_read_project(TEXT) TO shadhil_app;

CREATE POLICY booking_select_customer ON "Booking"
  FOR SELECT USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CUSTOMER'
    AND "status" = 'APPROVED'
    AND "leadId" = customer_lead_id()
  );

CREATE POLICY unit_select_customer ON "Unit"
  FOR SELECT USING (
    "organizationId" = (SELECT app_org_id())
    AND customer_can_read_unit("id")
  );

CREATE POLICY phase_select_customer ON "Phase"
  FOR SELECT USING (
    "organizationId" = (SELECT app_org_id())
    AND customer_can_read_phase("id")
  );

CREATE POLICY project_select_customer ON "Project"
  FOR SELECT USING (
    "organizationId" = (SELECT app_org_id())
    AND customer_can_read_project("id")
  );

CREATE POLICY progress_photo_select_customer ON "ProgressPhoto"
  FOR SELECT USING (
    "organizationId" = (SELECT app_org_id())
    AND customer_can_read_unit("unitId")
  );

-- ────────────────────────────────────────────────────────────────────────────
-- 2026-11-08: staff recipients of a site-update notification.
--
-- WHO: every PHOTO_LEAD on the project, plus the manager of every team linked
-- to it through ProjectTeam.
--
-- WHY A SECURITY DEFINER HELPER: recipient resolution must be independent of
-- what the uploader can see. project_staff_role_select_own_or_admin admits own
-- rows or ADMIN, and Team reads are scoped to the caller's own teams, so an
-- engineer running the query directly would resolve an EMPTY recipient list on
-- the very projects they photograph. The helper runs as the table owner (outside
-- RLS) and returns ids only - it grants no read of the rows themselves.
-- Same shape as unit_customer_user_ids() above.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION project_site_update_recipient_ids(p_project_id TEXT)
  RETURNS SETOF TEXT
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT DISTINCT u."id"
    FROM "ProjectStaffRole" psr
    JOIN "User" u ON u."id" = psr."userId"
    WHERE psr."projectId" = p_project_id
      AND psr."kind" = 'PHOTO_LEAD'
      AND psr."organizationId" = (SELECT app_org_id())
      AND u."organizationId" = (SELECT app_org_id())
      AND u."deletedAt" IS NULL
    UNION
    SELECT DISTINCT u."id"
    FROM "ProjectTeam" pt
    JOIN "Team" t ON t."id" = pt."teamId"
    JOIN "User" u ON u."id" = t."managerId"
    WHERE pt."projectId" = p_project_id
      AND pt."organizationId" = (SELECT app_org_id())
      AND t."deletedAt" IS NULL
      AND u."organizationId" = (SELECT app_org_id())
      AND u."deletedAt" IS NULL
  $$;

REVOKE ALL ON FUNCTION project_site_update_recipient_ids(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION project_site_update_recipient_ids(TEXT) TO shadhil_app;

-- ────────────────────────────────────────────────────────────────────────────
-- 2026-11-09 (migration 20261109120000_portal_handover_milestones):
-- ProjectMilestone. Buyer-visible project checkpoints. SELECT for staff,
-- ENGINEER (own projects) and CUSTOMER (customer_can_read_project). WRITE is
-- ADMIN only. No write arm for CUSTOMER or ENGINEER.
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE "ProjectMilestone" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProjectMilestone" FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON "ProjectMilestone" TO shadhil_app;

CREATE POLICY project_milestone_select_staff ON "ProjectMilestone"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC', 'CRON_SERVICE')
    AND "organizationId" = (SELECT app_org_id())
  );

CREATE POLICY project_milestone_select_engineer ON "ProjectMilestone"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ENGINEER'
    AND EXISTS (
      SELECT 1 FROM "ProjectTeam" pt
      JOIN "TeamMember" tm ON tm."teamId" = pt."teamId"
      WHERE pt."projectId" = "ProjectMilestone"."projectId"
        AND tm."userId" = current_setting('app.user_id', true)
    )
  );

CREATE POLICY project_milestone_select_customer ON "ProjectMilestone"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND customer_can_read_project("projectId")
  );

CREATE POLICY project_milestone_write_admin ON "ProjectMilestone"
  FOR ALL
  USING (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) = 'ADMIN'
    AND "organizationId" = (SELECT app_org_id())
  );

-- ────────────────────────────────────────────────────────────────────────────
-- Invite (2026-11-20) - staff invite links.
-- ────────────────────────────────────────────────────────────────────────────
-- Mirrors migration 20261120120000_staff_invites. This block IS the canonical
-- copy; the migration carries the same statements so `prisma migrate` is the
-- single schema-change entry point.
--
-- WHY THIS TABLE IS FENCED when User / Verification / StreamTicket are not:
-- accepting an invite has no JWT, so there is no app.user_org_id to scope by
-- until the row is read. Rather than leave the table open (and rely on a
-- service-layer filter being right in every future edit), the TOKEN ITSELF
-- becomes the scope: the accept path sets app.invite_token_hash and the token
-- arms match that exact column. A caller who does not hold the token matches
-- zero rows.
--
-- One unfenced read remains and cannot be avoided: the accept path must
-- resolve a presented token to an org BEFORE withRlsContext can be called (it
-- rejects an empty organizationId). That lookup is a unique-key probe by
-- tokenHash returning ids only - never email, name, or the token itself.

-- PRIVILEGE LAYER (see the note in the GRANT loop above). The app role can
-- read/insert/delete invites and update ONLY the lifecycle columns. It can
-- never write email / name / phone / role / teamId / organizationId /
-- tokenHash-after-issue beyond resend, which is how "an accepted invite cannot
-- be rewritten into a different person or privilege" is enforced where RLS
-- structurally cannot.
GRANT SELECT, INSERT, DELETE ON "Invite" TO shadhil_app;
GRANT UPDATE (
  "status",
  "expiresAt",
  "lastSentAt",
  "tokenHash",
  "acceptedAt",
  "acceptedByUserId",
  "revokedAt",
  "revokedById",
  "updatedAt"
) ON "Invite" TO shadhil_app;

ALTER TABLE "Invite" ENABLE ROW LEVEL SECURITY;

-- Recursion-safe "does this user manage this team". MUST NOT be a raw EXISTS
-- on "TeamMember": that table's SELECT policy subqueries "Team", so an
-- "Invite" policy -> "TeamMember" -> "Team" cycle raises 42P17. Same shape as
-- team_member_exists / project_unit_ids.
CREATE OR REPLACE FUNCTION team_manager_is_self(p_team_id TEXT, p_user_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM "Team" t
    WHERE t."id" = p_team_id
      AND t."managerId" = p_user_id
      AND t."deletedAt" IS NULL
  );
$$;

GRANT EXECUTE ON FUNCTION team_manager_is_self(TEXT, TEXT) TO shadhil_app;

-- ── The token pre-flight resolver ──────────────────────────────────────────
-- THE CHICKEN-AND-EGG, SOLVED PROPERLY.
--
-- The accept path has no JWT, so it has no app.user_org_id - and
-- invite_select_token requires one. A plain SELECT on the bare client
-- therefore returns ZERO rows under FORCE RLS (verified live: the bare client
-- sees 0 Invite rows). So the pre-flight lookup cannot be an ordinary query.
--
-- This function is that one deliberate hole, and it is as narrow as possible:
--   * input is the sha256 hash, never the raw token
--   * output is ids + status + deadline + the inviter - no email, no name,
--     no phone, no token echo
--   * SECURITY DEFINER with search_path pinned, EXECUTE granted only to
--     shadhil_app, exactly like team_member_exists / project_unit_ids
--   * STABLE (read-only), so it cannot be used to mutate anything
--
-- Holding a valid 256-bit token is what makes this return a row; a wrong hash
-- returns nothing. Everything AFTER this call runs inside withRlsContext under
-- the INVITE_ACCEPT policy set and is fully fenced.
CREATE OR REPLACE FUNCTION invite_resolve_token(p_token_hash TEXT)
RETURNS TABLE (
  "id"               TEXT,
  "organizationId"   TEXT,
  "teamId"           TEXT,
  "status"           "InviteStatus",
  "expiresAt"        TIMESTAMP(3),
  "invitedById"      TEXT,
  "organizationSlug" TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i."id"                AS "id",
         i."organizationId"    AS "organizationId",
         i."teamId"            AS "teamId",
         i."status"            AS "status",
         i."expiresAt"         AS "expiresAt",
         i."invitedById"       AS "invitedById",
         o."slug"              AS "organizationSlug"
  FROM "Invite" i
  JOIN "Organization" o ON o."id" = i."organizationId"
  WHERE i."tokenHash" = p_token_hash;
$$;

GRANT EXECUTE ON FUNCTION invite_resolve_token(TEXT) TO shadhil_app;

-- Admin class sees every invite in the org. OWNER travels as ADMIN (rls.ts).
CREATE POLICY invite_select_admin ON "Invite"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN ('ADMIN', 'OWNER')
  );

-- A manager sees invites into teams they lead, and nothing else.
CREATE POLICY invite_select_manager ON "Invite"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'MANAGER'
    AND "teamId" IS NOT NULL
    AND team_manager_is_self("Invite"."teamId", current_setting('app.user_id', true))
  );

-- The invitee's own row, with no JWT, matched by the token hash alone.
CREATE POLICY invite_select_token ON "Invite"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.invite_token_hash', true) IS NOT NULL
    AND "tokenHash" = current_setting('app.invite_token_hash', true)
  );

-- Admin-class write (create / resend / revoke).
CREATE POLICY invite_write_admin ON "Invite"
  FOR ALL
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN ('ADMIN', 'OWNER')
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN ('ADMIN', 'OWNER')
  );

-- Manager write, scoped to teams they lead (create / resend / revoke).
-- CONFIRMED 2026-11-20: revoke + resend are manager-allowed on a led team,
-- consistent with teammember_write_manager. Do not narrow one without the
-- other - the two surfaces would then disagree about who owns a team's people.
CREATE POLICY invite_write_manager ON "Invite"
  FOR ALL
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'MANAGER'
    AND "teamId" IS NOT NULL
    AND team_manager_is_self("Invite"."teamId", current_setting('app.user_id', true))
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'MANAGER'
    AND "teamId" IS NOT NULL
    AND team_manager_is_self("Invite"."teamId", current_setting('app.user_id', true))
  );

-- The accept path's single UPDATE: PENDING -> ACCEPTED, token-scoped.
CREATE POLICY invite_update_accept ON "Invite"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) = 'INVITE_ACCEPT'
    AND "organizationId" = (SELECT app_org_id())
    AND "tokenHash" = current_setting('app.invite_token_hash', true)
    AND "status" = 'PENDING'
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND "status" = 'ACCEPTED'
  );

-- Acceptance's TeamMember insert: the one team the invite names, for the one
-- user being created.
CREATE POLICY teammember_write_invite_accept ON "TeamMember"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'INVITE_ACCEPT'
    AND "organizationId" = (SELECT app_org_id())
    AND "teamId" = current_setting('app.invite_team_id', true)
    AND "userId" = current_setting('app.user_id', true)
  );

-- Acceptance's audit rows, same transaction as the action (AGENTS.md A2/G-1).
CREATE POLICY auditlog_insert_invite_accept ON "AuditLog"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'INVITE_ACCEPT'
    AND current_setting('app.user_id', true) IS NOT NULL
    AND "organizationId" = (SELECT app_org_id())
  );

-- T-WA-VISIT-REPLY (2026-11-28): the cron service account reads the audit rows
-- it writes. Without this, a system-actor audit insert fails with 42501 the
-- moment the writer asks for the row back (RETURNING is checked against SELECT),
-- which is every Prisma typed `create()`. Shipped in migration
-- 20261128074500_auditlog_cron_service_read; this catalog mirrors it.
CREATE POLICY auditlog_select_cron_service ON "AuditLog"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
    AND "organizationId" = (SELECT app_org_id())
  );


-- ────────────────────────────────────────────────────────────────────────────
-- Site update video (2026-11-23): StorageUsage, SiteUpdateDelivery,
-- ProjectStorageUsage.
-- Applied by 20261123120000_progress_photo_video and
-- 20261123140000_project_storage_usage. Added here afterwards because step 1
-- shipped its policies in the migration only; this file is the canonical copy.
-- ────────────────────────────────────────────────────────────────────────────
-- ── 8. Table-level GRANTs ──────────────────────────────────────────────────
-- Rule from issue #7 slice 1: model + GRANTs + policies in ONE migration. A new
-- table without its grant inserts nothing, silently.
GRANT SELECT, INSERT, UPDATE, DELETE ON "StorageUsage" TO shadhil_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "SiteUpdateDelivery" TO shadhil_app;

-- ── 9. RLS: ENABLE + FORCE ─────────────────────────────────────────────────
-- FORCE is what makes the policies bind the table OWNER too. Without it, a
-- connection that happens to arrive as the migration role bypasses everything.
ALTER TABLE "StorageUsage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StorageUsage" FORCE ROW LEVEL SECURITY;
ALTER TABLE "SiteUpdateDelivery" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SiteUpdateDelivery" FORCE ROW LEVEL SECURITY;

-- ── 10. StorageUsage policies ──────────────────────────────────────────────
-- READ is org-scoped: the ledger backs a visible cap indicator and discloses
-- nothing about another person's data, so every role in the org may see it.
--
-- WRITE is STAFF-only. The first draft scoped the write arms to the
-- organisation alone, and the step-1 proof suite showed what that admits: a
-- CUSTOMER login, and any actor holding the CRON_SERVICE marker with a real
-- user id, could advance `usedBytes`. The per-org cap is enforced by this
-- ledger, so a buyer could hand themselves unlimited storage by being in the
-- org. The repo already states the rule this violated: "NO WRITE ARM EXISTS FOR
-- CUSTOMER ON ANY TABLE" (20261106160000_customer_portal_slice2:38).
--
-- CRON_SERVICE and the other GUC-only markers are named nowhere in the staff
-- list on purpose. They are not staff roles; the cron has its own arm below,
-- which demands BOTH the role and the sentinel user id, so admitting the marker
-- here as well would let a forged role borrow a real user's id.
CREATE POLICY storage_usage_select_member ON "StorageUsage"
  FOR SELECT
  USING ("organizationId" = (SELECT app_org_id()));

CREATE POLICY storage_usage_insert_staff ON "StorageUsage"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  );

CREATE POLICY storage_usage_update_staff ON "StorageUsage"
  FOR UPDATE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  );

-- The purge cron decrements usage after deleting bytes. Both GUCs are required:
-- a caller who forges the role but keeps their own user id falls through and is
-- denied (same impersonation guard as reminder_cron_service).
CREATE POLICY storage_usage_cron_service ON "StorageUsage"
  FOR ALL
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );

-- ── 11. SiteUpdateDelivery policies ────────────────────────────────────────
-- Same membership join ProgressPhoto uses: Unit has no projectId, so the
-- project resolves through Phase, and membership is ProjectTeam -> TeamMember
-- or the linked team's manager. ADMIN is org-wide. An ENGINEER additionally has
-- to hold the villa (assignedEngineerId), matching the 2026-11-10 assignment
-- scoping rather than the looser team-membership arm.
--
-- Every write arm names the STAFF roles explicitly. A membership join alone
-- would admit a CUSTOMER who was added to a team by mistake, and the GUC-only
-- markers (CRON_SERVICE, PUBLIC_API, INVITE_ACCEPT) are not staff at all - the
-- cron has its own arm, which demands both the role and the sentinel user id.
CREATE POLICY site_update_delivery_select_member ON "SiteUpdateDelivery"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        current_setting('app.user_role', true) IN
          ('MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
        AND EXISTS (
          SELECT 1
          FROM "Unit" u
          JOIN "Phase" ph ON ph."id" = u."phaseId"
          JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
          WHERE u."id" = "SiteUpdateDelivery"."unitId"
            AND pt."organizationId" = (SELECT app_org_id())
            AND (
              current_setting('app.user_role', true) <> 'ENGINEER'
              OR u."assignedEngineerId" = current_setting('app.user_id', true)
            )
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
              )
            )
        )
      )
    )
  );

-- INSERT: the same member arm. The delivery row is written by whoever recorded
-- the update, so no separate creator binding is needed - unit membership is the
-- binding, and the org check is fail-closed for a NULL org GUC.
CREATE POLICY site_update_delivery_insert_member ON "SiteUpdateDelivery"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND (
      current_setting('app.user_role', true) = 'ADMIN'
      OR (
        current_setting('app.user_role', true) IN
          ('MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
        AND EXISTS (
          SELECT 1
          FROM "Unit" u
          JOIN "Phase" ph ON ph."id" = u."phaseId"
          JOIN "ProjectTeam" pt ON pt."projectId" = ph."projectId"
          WHERE u."id" = "SiteUpdateDelivery"."unitId"
            AND pt."organizationId" = (SELECT app_org_id())
            AND (
              current_setting('app.user_role', true) <> 'ENGINEER'
              OR u."assignedEngineerId" = current_setting('app.user_id', true)
            )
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
              )
            )
        )
      )
    )
  );

-- UPDATE is the send path (status, wamid, attempts) and the cron's claim. It is
-- ROLE-scoped rather than villa-scoped so a status flip never depends on the
-- villa still being assigned to the person who sent it, and STAFF-scoped rather
-- than org-scoped because a buyer has no business marking a delivery SENT.
CREATE POLICY site_update_delivery_update_staff ON "SiteUpdateDelivery"
  FOR UPDATE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  );

-- DELETE is an admin-class concern (cleanup of a bad batch), never a member one.
CREATE POLICY site_update_delivery_delete_admin ON "SiteUpdateDelivery"
  FOR DELETE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'ADMIN'
  );

-- The cron claim: both GUCs required, exactly like reminder_cron_service. The
-- delivery row is claimed by the outbound job under
-- withRlsContext({ userId: 'cron-service', role: 'CRON_SERVICE' }).
CREATE POLICY site_update_delivery_cron_service ON "SiteUpdateDelivery"
  FOR ALL
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );

-- ProjectStorageUsage
GRANT SELECT, INSERT, UPDATE, DELETE ON "ProjectStorageUsage" TO shadhil_app;

ALTER TABLE "ProjectStorageUsage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProjectStorageUsage" FORCE ROW LEVEL SECURITY;

CREATE POLICY project_storage_usage_select_member ON "ProjectStorageUsage"
  FOR SELECT
  USING ("organizationId" = (SELECT app_org_id()));

CREATE POLICY project_storage_usage_insert_staff ON "ProjectStorageUsage"
  FOR INSERT
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  );

CREATE POLICY project_storage_usage_update_staff ON "ProjectStorageUsage"
  FOR UPDATE
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) IN
      ('ADMIN', 'MANAGER', 'ENGINEER', 'SALES_EXEC', 'TELECALLER')
  );

CREATE POLICY project_storage_usage_cron_service ON "ProjectStorageUsage"
  FOR ALL
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  )
  WITH CHECK (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );
ALTER TABLE "Call" ENABLE ROW LEVEL SECURITY;
-- FORCE, not just ENABLE: test/rls-force.test.ts fails any table that enables
-- RLS without forcing it, because the owner would otherwise bypass policies.
ALTER TABLE "Call" FORCE ROW LEVEL SECURITY;
-- ── Call (telephony, slice 1) ─────────────────────────────────────────────


-- The webhook ingest runs as CRON_SERVICE and every Prisma write returns the
-- row it wrote (INSERT/UPDATE ... RETURNING). Postgres applies the SELECT
-- policy to RETURNING, so a cron arm on write alone is not enough: the insert
-- or update succeeds and the statement still fails with
-- "new row violates row-level security policy". Found by running the inbound
-- path against a real database on 2026-12-11, after slice 1 had already
-- deployed with only the insert and update arms.
DROP POLICY IF EXISTS call_select_cron_service ON "Call";
CREATE POLICY call_select_cron_service ON "Call"
  FOR SELECT
  USING (
    "organizationId" = (SELECT app_org_id())
    AND current_setting('app.user_role', true) = 'CRON_SERVICE'
    AND current_setting('app.user_id', true) = 'cron-service'
  );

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

-- ── Marketing Manager (2026-12-11) ──────────────────────────────────────────
-- Canonical copy of migration 20261211010100_marketing_manager_rls. A campaign
-- role that reads only the projects granted to it (ProjectStaffRole
-- kind='MARKETING'), never sees a buyer's contact fields, and has exactly one
-- write: lead_reassign_marketing(). There is deliberately NO UPDATE policy on
-- Lead for this role, so PATCH, the state machine, co-owner and delete all fail
-- at the database rather than only in the service.
--
-- app_marketing_project_ids() is STABLE and argument-free, so the planner hoists
-- it to one InitPlan per statement. If it ever stopped being hoisted, every
-- candidate lead row would pay a function call.
CREATE OR REPLACE FUNCTION app_marketing_project_ids() RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT COALESCE(array_agg(psr."projectId"), '{}'::text[])
    FROM "ProjectStaffRole" psr
    WHERE psr."userId" = NULLIF(current_setting('app.user_id', true), '')
      AND psr."kind" = 'MARKETING'
      AND psr."organizationId" = (SELECT app_org_id());
  $$;

REVOKE ALL ON FUNCTION app_marketing_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_marketing_project_ids() TO shadhil_app;

CREATE OR REPLACE FUNCTION marketing_project_telecallers(p_project_id text)
RETURNS TABLE (user_id text, full_name text, team_id text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT u."id" AS user_id, u."name" AS full_name, tm."teamId" AS team_id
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

REVOKE ALL ON FUNCTION marketing_project_telecallers(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION marketing_project_telecallers(text) TO shadhil_app;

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
  WHERE l."id" = p_lead_id AND l."organizationId" = v_org;

  IF v_project IS NULL THEN
    RAISE EXCEPTION 'lead % is not in this organization', p_lead_id USING ERRCODE = 'P0002';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "ProjectStaffRole" psr
    WHERE psr."userId" = v_caller AND psr."kind" = 'MARKETING'
      AND psr."projectId" = v_project AND psr."organizationId" = v_org
  ) THEN
    RAISE EXCEPTION 'not a marketing manager on this project' USING ERRCODE = '42501';
  END IF;

  SELECT u."role" INTO v_role
  FROM "User" u
  WHERE u."id" = p_target_user_id AND u."organizationId" = v_org AND u."deletedAt" IS NULL;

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
  SET "ownerId" = p_target_user_id,
      "coOwnerId" = NULL,
      "teamId" = p_target_team_id,
      "ownerType" = v_owner_type,
      "updatedAt" = now()
  WHERE "id" = p_lead_id AND "organizationId" = v_org;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'lead % was not updated', p_lead_id;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION lead_reassign_marketing(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lead_reassign_marketing(text, text, text) TO shadhil_app;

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

DROP POLICY IF EXISTS lead_insert_marketing ON "Lead";
CREATE POLICY lead_insert_marketing ON "Lead"
  FOR INSERT
  WITH CHECK (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND "projectId" = ANY (app_marketing_project_ids())
    AND "ownerId" <> current_setting('app.user_id', true)
    AND "teamId" IN (
      SELECT pt."teamId" FROM "ProjectTeam" pt WHERE pt."projectId" = "Lead"."projectId"
    )
  );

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
