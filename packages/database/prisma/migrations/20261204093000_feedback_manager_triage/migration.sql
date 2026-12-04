/*
  Feedback triage widened to MANAGER (2026-12-04, owner).

  WHY. The triage inbox moved from the ADMIN namespace (`/{orgSlug}/admin/feedback`)
  to the WORK surface (`/{orgSlug}/feedback`) so a manager can work it: the person
  who reads a 1-star complaint and decides what happens is as often a manager as
  the owner. The admin namespace 403s every non-admin role, so the page was
  unreachable for them even before its RLS policy was considered.

  The policy pair was ADMIN-only and, worse, the SELECT arm carried NO org term
  at all - an ADMIN in org A could read org B's feedback by id. Both arms are
  replaced here with:

      role IN ('ADMIN', 'MANAGER') AND "organizationId" = (SELECT app_org_id())

  OWNER still travels as ADMIN (the locked Round-21 downcast in withRlsContext),
  so "manager, admin and owner" is exactly what this grants. TELECALLER,
  SALES_EXEC, ENGINEER and the PUBLIC_API service marker get nothing: the public
  landing-page path keeps its INSERT-only arm.

  IDEMPOTENT ON PURPOSE. `DROP POLICY IF EXISTS` + `CREATE` means a hand-applied
  copy (applied directly to production during the incident, before the deploy
  records it) does not make `prisma migrate deploy` fail on a duplicate name.
*/

DROP POLICY IF EXISTS feedback_select_admin ON "Feedback";
DROP POLICY IF EXISTS feedback_update_admin ON "Feedback";
DROP POLICY IF EXISTS feedback_select_org_reader ON "Feedback";
DROP POLICY IF EXISTS feedback_update_org_reader ON "Feedback";

-- Manager/admin read: the triage list and any detail read.
CREATE POLICY feedback_select_org_reader ON "Feedback"
  FOR SELECT
  USING (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  );

-- Status triage (NEW -> REVIEWED -> ARCHIVED). The ONLY update; feedback content
-- stays immutable, which the service enforces by accepting just `status`.
CREATE POLICY feedback_update_org_reader ON "Feedback"
  FOR UPDATE
  USING (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  )
  WITH CHECK (
    current_setting('app.user_role', true) IN ('ADMIN', 'MANAGER')
    AND "organizationId" = (SELECT app_org_id())
  );
