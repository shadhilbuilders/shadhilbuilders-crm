/*
  Team-level "accepts leads" switch (2026-12-04, owner).

  WHY. A team can be a reporting/staffing unit that should not receive work - the
  owner wants to switch it off from the Teams page, and when it is off NO lead is
  assigned to that team by any path: not by an admin naming it, not by the
  round-robin, not by auto-assign, and not by the team's own manager.

  Default true, so every existing row keeps behaving exactly as it does today and
  a deploy changes nothing until somebody flips a switch.

  No policy change: the column lives on Team, whose RLS already scopes reads and
  writes per organization. The routing guard is application-level (leads.service
  and the auto-assign pool), because it is a business rule, not a visibility rule.
*/

ALTER TABLE "Team" ADD COLUMN IF NOT EXISTS "acceptsLeads" BOOLEAN NOT NULL DEFAULT true;
