// ────────────────────────────────────────────────────────────────────────────
// Site media authority (2026-11-29, role-matrix change)
// ────────────────────────────────────────────────────────────────────────────
// ONE statement of who may do what with site photos and video. Three surfaces
// read it: the NestJS service (assertUnitAccess / setPhotoLead / timeline), the
// web app (nav + capture controls), and - restated in SQL - the RLS migration
// 20261129120000_site_role_matrix. packages/database/test/progress-rls.test.ts
// parses the migration and fails when the two lists disagree, because a rule
// written on two surfaces is a bug waiting for its first user.
//
// Why capture is narrower than reading:
//   * The first photo of the day per villa fires a WhatsApp site update to that
//     villa's buyer. Anyone who can upload can put a message on a buyer's phone,
//     so capture is a buyer-facing permission, not an internal one.
//   * TELECALLER and SALES_EXEC have no Site updates page at all. They kept
//     upload rights in the service by accident (they are ordinary team members),
//     which the UI merely hid. Removed here and in the RLS insert policy.
// ────────────────────────────────────────────────────────────────────────────
import type { Role } from './enums';

/**
 * Roles that may capture (upload) a photo or a video.
 *
 * MANAGER is here on the owner's instruction (2026-11-29) on the villas their
 * teams supervise. `docs/designs/customer-progress-portal.md` originally said
 * site upload is "NOT by MANAGER-role users"; the doc carries an amendment and
 * this constant is the shipped truth.
 */
export const CAPTURE_ROLES = ['ENGINEER', 'MANAGER'] as const satisfies readonly Role[];

/** Roles that get a Site updates page at all (mirrors SiteUnitsService's scopes). */
export const SITE_PAGE_ROLES = [
  'ENGINEER',
  'MANAGER',
  'ADMIN',
  'OWNER',
] as const satisfies readonly Role[];

/**
 * Roles that may HOLD the per-project photo-lead flag.
 *
 * A flag is only useful to someone with a site surface. Granting it to a
 * TELECALLER used to be possible (the only check was "staffed on the project")
 * and produced a success toast for authority nobody could exercise.
 */
export const PHOTO_LEAD_ROLES = ['ENGINEER', 'MANAGER'] as const satisfies readonly Role[];

export function canCaptureMedia(role: Role | undefined): boolean {
  return role !== undefined && (CAPTURE_ROLES as readonly Role[]).includes(role);
}

export function hasSitePage(role: Role | undefined): boolean {
  return role !== undefined && (SITE_PAGE_ROLES as readonly Role[]).includes(role);
}

export function canLeadPhotos(role: Role | undefined): boolean {
  return role !== undefined && (PHOTO_LEAD_ROLES as readonly Role[]).includes(role);
}
