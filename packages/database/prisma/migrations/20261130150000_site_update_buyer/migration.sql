-- ────────────────────────────────────────────────────────────────────────────
-- A manager's capture reaches the buyer of an unassigned villa (2026-11-30)
-- ────────────────────────────────────────────────────────────────────────────
-- THE HOLE. Since 2026-11-29 a MANAGER may capture on a villa nobody owns yet,
-- provided they lead a team on that villa's project. The capture lands, and then
-- the buyer-facing delivery is refused with SKIPPED_NO_BUYER, because the only
-- thing the service can read a buyer through is `Booking`, and
-- `booking_select_team` shows a booking to a manager only when they manage the
-- LEAD's team (`Team.managerId` over `Lead.teamId`). The villa's assignee and the
-- buyer's lead team are unrelated facts: a villa can be unassigned while its
-- buyer sits on any team in the org.
--
-- So the outcome was correct-by-policy and wrong-for-the-client: the manager
-- photographs the site, the update is saved, the buyer is never told. Measured
-- on production before this migration: the delivery row read SKIPPED_NO_BUYER
-- with reason "no booking buyer for unit ...", while the same villa's booking and
-- lead existed and pointed at a real WhatsApp number.
--
-- WHAT THIS ADDS, AND WHAT IT DOES NOT. One SECURITY DEFINER function that
-- answers ONE question for ONE unit: "who is the buyer of this villa, given who
-- is asking?". It returns at most one row (the newest booking) and nothing else:
-- no ids of other bookings, no lists, no browse. It is not a policy change:
-- `booking_select_team` and `lead_select_*` are untouched, so the manager's
-- Bookings and Leads screens still show exactly what they showed before, and a
-- test asserts that (site-update-buyer-rls.test.ts).
--
-- WHO MAY ASK. The same people the capture path already lets write a photo on
-- that villa - a buyer read cannot be wider than the capture that triggers it:
--   ADMIN (OWNER downcasts to ADMIN at the RLS layer),
--   ENGINEER assigned to the villa and on a team linked to its project,
--   MANAGER leading a team that owns the assigned engineer (assigned villa),
--   MANAGER leading a team linked to the project (unassigned villa, the new case),
--   MANAGER who owns or co-owns the lead.
-- Everyone else gets zero rows: another org, another team's manager who only
-- sits on a team, an engineer with no membership, a CUSTOMER, and a session with
-- no app.user_id set at all.
--
-- WHY A FUNCTION rather than a policy. A SELECT arm for "the buyer of a villa I
-- may photograph" would make the whole Booking and Lead rows browsable, which is
-- a real widening (amounts, notes, every other booking on that lead). The
-- function reads the row as the owner, applies the authority test itself, and
-- hands back four columns.
--
-- Rollout is safe in either order: the service falls back to the ordinary RLS
-- read when this function is missing (error 42883), so deploying the service
-- first, or the migration first, changes nothing until both are live.
-- Canonical copy: packages/database/prisma/rls/policies.sql.
-- ────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION site_update_buyer(p_unit_id TEXT)
RETURNS TABLE (lead_id TEXT, full_name TEXT, phone_e164 TEXT, phone TEXT)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    WITH me AS (
      SELECT NULLIF(current_setting('app.user_id', true), '')   AS user_id,
             NULLIF(current_setting('app.user_role', true), '') AS user_role
    ),
    -- The newest ACTIVE booking of the villa, whichever team its lead sits on.
    -- Same ordering rule the service used before this function existed, plus the
    -- status filter that rule was missing: with one active booking per unit
    -- enforced by `one_active_booking_per_unit`, a NEWER cancelled or rejected
    -- booking would otherwise win and the message would go to somebody who no
    -- longer owns the villa.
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
    JOIN "Lead" l  ON l."id" = latest.lead_id
    JOIN "Unit" u  ON u."id" = latest.unit_id
    JOIN "Phase" ph ON ph."id" = u."phaseId"
    CROSS JOIN me
    WHERE me.user_id IS NOT NULL
      AND l."organizationId" = (SELECT app_org_id())
      AND u."organizationId" = (SELECT app_org_id())
      AND (
        me.user_role = 'ADMIN'
        -- ENGINEER: the villa is theirs, on a team linked to its project.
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
            -- (a) Assigned villa: the assignee sits on a team this manager leads.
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
            -- (b) Unassigned villa on a project this manager leads a team on.
            --     THE CASE THIS MIGRATION EXISTS FOR.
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
            -- (c) They own or co-own the lead, whatever the team says.
            OR l."ownerId" = me.user_id
            OR l."coOwnerId" = me.user_id
          )
        )
      )
  $$;

-- Owner-only execution, the same posture as every other helper here.
REVOKE ALL ON FUNCTION site_update_buyer(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION site_update_buyer(TEXT) TO shadhil_app;

-- ────────────────────────────────────────────────────────────────────────────
-- OWNERSHIP: the function must belong to `shadhil_rls`, and this is not cosmetic.
-- MEASURED 2026-11-30: created by `prisma migrate deploy` (which runs as
-- shadhil_owner, NOBYPASSRLS), the function read `Booking` through the CALLER's
-- policies, so the manager it was written for got zero rows and a second, quieter
-- bug appeared - ENGINEER has no Booking SELECT policy at all, so an assigned
-- engineer's own capture would have lost its buyer too. Handed to `shadhil_rls`
-- the same call returns the row.
--
-- Migrations run as shadhil_owner, which is deliberately NOT a member of
-- shadhil_rls (membership would let the migration credential SET ROLE into a
-- bypass and undo the owner split), so this only takes effect where the caller may
-- hand the function over: a superuser run, as in a fresh bootstrap. Everywhere
-- else `scripts/rls-post-migrate.sql` does it immediately after `migrate deploy`,
-- which deploy-coolify.yml runs. Same shape as 20261128160000_tenant_tokens.
-- ────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shadhil_rls') THEN
    RAISE NOTICE 'shadhil_rls does not exist yet; ownership is set by owner-role-bootstrap.sql';
  ELSIF NOT pg_has_role(current_user, 'shadhil_rls', 'MEMBER') THEN
    RAISE NOTICE 'cannot hand site_update_buyer() to shadhil_rls as %; scripts/rls-post-migrate.sql must run next',
                 current_user;
  ELSE
    EXECUTE 'ALTER FUNCTION site_update_buyer(TEXT) OWNER TO shadhil_rls';
    RAISE NOTICE 'site_update_buyer() owned by shadhil_rls';
  END IF;
END
$$;
