// ────────────────────────────────────────────────────────────────────────────
// Shadhil CRM - Team DTOs (Zod)
// ────────────────────────────────────────────────────────────────────────────
// The Team table is the staffing group (manager + members, via User.teamId).
// These shapes back the ADMIN/OWNER org-Teams pages:
//   GET /api/teams       -> TeamListItem[] (list; every authenticated role,
//                           RLS-scoped - used by the create-user dialog).
//   GET /api/teams/:id   -> TeamDetail (ADMIN/OWNER only; simple roster).
//
// T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): TeamDetail's members no
// longer carry a per-member `projects` list - that was ProjectMember-
// derived, and ProjectMember was retired (design doc: "per-user project
// exceptions" are Not in Scope). Project staffing is exclusively team-based
// now (see team-membership.ts's ProjectTeamRowSchema) - "which projects is
// this member on" is the SAME answer for every member of a team (whichever
// projects the TEAM is linked to via ProjectTeam), so it belongs on the
// per-project Staff page, not duplicated per-row on the team roster.
// ────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

/**
 * Row shape for GET /api/teams (the create-user dialog + admin switcher).
 * `memberCount` = number of users whose teamId points at this team.
 * `managerName` = the team manager's display name (null when unassigned).
 */
export const TeamListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  defaultAssigneeId: z.string().nullable().optional(),
  memberCount: z.number().int().min(0),
  managerId: z.string().nullable().optional(),
  managerName: z.string().nullable(),
  // T-AUTOASSIGN (2026-09-17): how this team routes NEW leads. Surfaced on the
  // list item so the admin roster/edit UI can toggle it.
  autoAssignLeads: z.boolean().optional(),
  // T-TEAM-LEADS-CLOSED (2026-12-04): the team-level off switch, surfaced so
  // the Teams page can show and flip it. false = this team receives no leads.
  acceptsLeads: z.boolean().optional(),
  // T-REPORTS-TO-OWNER (2026-10-06): the org OWNER's display name - a
  // MANAGER always reports to the OWNER (fixed, never assignable), so
  // "who does this team's manager report to" is the same answer for every
  // team in the org. Null only when the org somehow has no OWNER row.
  ownerName: z.string().nullable().optional(),
});
export type TeamListItem = z.infer<typeof TeamListItemSchema>;

/** One team member on the roster. */
export const TeamMemberRowSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(), // RoleSchema
  // T-AUTOASSIGN (2026-09-17): relative routing weight for the auto-assign
  // lead engine (higher = biased toward more leads). Default 1.
  weight: z.number().int().min(0),
  // T-MAXOPENLEADS (2026-09-28): hard ceiling on open leads before auto-assign
  // stops routing here. null = no cap. Distinct from `weight`, which only
  // decides the share among members who are still eligible.
  maxOpenLeads: z.number().int().min(0).nullable(),
  /** Photo (2026-11-24): the storage key, and the URL the server resolved for
   *  it. Both null when the member has no photo. */
  avatarKey: z.string().nullable().optional(),
  imageUrl: z.string().nullable().optional(),
});
export type TeamMemberRow = z.infer<typeof TeamMemberRowSchema>;

/**
 * GET /api/teams/:id body - the roster for the org-Teams page.
 * `manager` mirrors the manager's basic identity (null when unassigned).
 * Members are User rows whose teamId matches this team, ordered by name.
 */
export const TeamDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  manager: z
    .object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
    })
    .nullable(),
  members: z.array(TeamMemberRowSchema),
  // T-AUTOASSIGN (2026-09-17): carried so the edit-team dialog's auto-assign
  // switch reflects the team's actual setting (was silently false before).
  autoAssignLeads: z.boolean().optional(),
  // T-TEAM-LEADS-CLOSED (2026-12-04): true unless the team was switched off as
  // a lead destination.
  acceptsLeads: z.boolean().optional(),
  // T-REPORTS-TO-OWNER (2026-10-06): the org OWNER identity - this team's
  // manager reports to the OWNER (fixed, never assignable). Null only when
  // the org somehow has no OWNER row.
  owner: z
    .object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
    })
    .nullable(),
});
export type TeamDetail = z.infer<typeof TeamDetailSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Team CRUD + reassign (T-TEAM-CRUD, 2026-09-13)
// ────────────────────────────────────────────────────────────────────────────
//   POST   /api/teams                    -> ADMIN/OWNER only
//   PATCH  /api/teams/:id                -> ADMIN/OWNER only
//   DELETE /api/teams/:id                -> ADMIN/OWNER only; 409 when the
//                                            team still has members or an
//                                            active manager
//   POST   /api/teams/:id/reassign-members -> ADMIN/OWNER only; omit
//                                            `userIds` to move every member
//                                            (bulk one-click), pass ids to
//                                            move only those members

/**
 * POST /api/teams body. `managerId` must reference an existing `MANAGER`
 * user who does not already lead a different (active) team - the service
 * enforces both, this schema only validates shape.
 */
export const CreateTeamDtoSchema = z.object({
  name: z
    .string({
      error: 'Name is required',
    })
    .trim()
    .min(1)
    .max(120),
  managerId: z.cuid2().nullable().optional(),
  // T-AUTOASSIGN (2026-09-17): how this team routes NEW leads. When true,
  // new leads auto-assign to the least-loaded telecaller across ALL project
  // teams (openLeads/weight). When false/omitted, new leads land owned by the
  // team's manager (manager owns until handoff). Default false.
  autoAssignLeads: z.boolean().optional(),
  // T-TEAM-LEADS-CLOSED (2026-12-04): the team-level off switch. False = this
  // team receives NO leads from any path (explicit pick, round-robin, auto-
  // assign, or its own manager). Omitted = keep the current value; new teams
  // default to true.
  acceptsLeads: z.boolean().optional(),
});
export type CreateTeamDto = z.infer<typeof CreateTeamDtoSchema>;

/**
 * PATCH /api/teams/:id body - partial. Omitted fields keep their value;
 * explicit `null` for `managerId` clears the manager (required before the
 * team can be deleted). Mirrors UpdateProjectDto's partial-with-nullable
 * pattern.
 */
export const UpdateTeamDtoSchema = CreateTeamDtoSchema.partial();
export type UpdateTeamDto = z.infer<typeof UpdateTeamDtoSchema>;

/**
 * PATCH /api/teams/:teamId/members/:userId body - update a member's routing
 * weight for the auto-assign engine. ADMIN/OWNER (or the team's manager)
 * only. Weight is a positive int; 0 disables the member from receiving
 * auto-assigned leads (the engine filters weight <= 0).
 */
export const UpdateTeamMemberWeightDtoSchema = z.object({
  weight: z.number().int().min(0),
});
export type UpdateTeamMemberWeightDto = z.infer<typeof UpdateTeamMemberWeightDtoSchema>;

/**
 * PATCH /api/teams/:teamId/members/:userId/cap (T-MAXOPENLEADS, 2026-09-28).
 * Set or clear a member's hard ceiling on open leads for auto-assign.
 * ADMIN/OWNER (or the team's manager) only.
 *
 * `null` clears the cap (unlimited). 0 means "send them nothing", which is a
 * meaningful ceiling rather than an absence of one - hence nullable rather than
 * optional-with-a-default.
 */
export const UpdateTeamMemberCapDtoSchema = z.object({
  maxOpenLeads: z.number().int().min(0).nullable(),
});
export type UpdateTeamMemberCapDto = z.infer<typeof UpdateTeamMemberCapDtoSchema>;

/** DELETE has no body; the id param is validated in the controller. */

/**
 * POST /api/teams/:id/reassign-members body. Omitting `userIds` reassigns
 * every current member of the source team (the one-click "reassign all"
 * action that unblocks delete); a non-empty array reassigns only those
 * members (the per-member "move to another team" action on the roster).
 */
export const ReassignTeamMembersDtoSchema = z.object({
  targetTeamId: z.cuid2(),
  userIds: z.array(z.cuid2()).min(1).optional(),
});
export type ReassignTeamMembersDto = z.infer<typeof ReassignTeamMembersDtoSchema>;

/**
 * POST /api/teams/:id/members body - ADD existing staff (TELECALLER /
 * SALES_EXEC) to the team. Additive: it never removes a user from another
 * team (use reassign-members for a move). Users already on the team are
 * skipped and reported, not an error.
 */
export const AddTeamMembersDtoSchema = z.object({
  userIds: z.array(z.cuid2()).min(1).max(100),
});
export type AddTeamMembersDto = z.infer<typeof AddTeamMembersDtoSchema>;

export interface AddTeamMembersResult {
  /** Memberships actually created. */
  added: number;
  /** Requested users who were already on the team (skipped). */
  alreadyMembers: number;
}
