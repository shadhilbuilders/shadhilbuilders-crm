'use client';

// Session plumbing - better-auth's useSession + our typed user extraction.
import { useCallback } from 'react';

import { authClient } from '@/lib/auth-client';

import { canCaptureMedia, hasSitePage } from '@shadhil/api-types';

import { sessionUserFromSession, type SessionUser } from '@/apis/client';

type SessionResult = {
  user: SessionUser | null;
  isPending: boolean;
  error: string | null;
  /**
   * Re-read the better-auth session (display name, role). Call after a
   * self-profile write so the app shell stops showing the old name.
   */
  refetchSession: () => Promise<void>;
};

/** The current signed-in user, typed, with role + teamId. */
export function useSessionUser(): SessionResult {
  const query = authClient.useSession();
  const data = (query ?? {}) as {
    data?: unknown;
    isPending?: boolean;
    error?: unknown;
    refetch?: () => Promise<void>;
  };
  const user = sessionUserFromSession(data.data);

  return {
    user,
    isPending: data.isPending === true,
    error: data.error !== null && data.error !== undefined ? 'Session unavailable' : null,
    // better-auth 1.7's react client exposes `refetch` on the same object that
    // carries `data`/`isPending` (verified in
    // better-auth/dist/client/react/index.d.mts). Needed after a self-profile
    // write: the sidebar/topbar read the display name from THIS session, not
    // from the users query, so without a refetch a saved name would leave the
    // shell showing the stale one until the next page load.
    //
    // Wrapped so a harness/binding without `refetch` degrades to a no-op
    // instead of throwing - the save itself has already succeeded at that point.
    refetchSession: useCallback(async () => {
      if (typeof data.refetch !== 'function') return;
      await data.refetch();
    }, [data.refetch]),
  };
}

// ---------------------------------------------------------------------------
// Role helpers (single source: DESIGN.md §4 permission matrix, Model C)
// ---------------------------------------------------------------------------

/** Admin-class sees everything cross-team; Manager is team-scoped. */
export function isAdminLike(role: Role | undefined): boolean {
  return role === 'ADMIN' || role === 'OWNER';
}

/** Manager: manages a team - sees team pipeline, approval queue. */
export function isManager(role: Role | undefined): boolean {
  return role === 'MANAGER';
}

/**
 * The campaign role (2026-12-11). Mirrors `isMarketingManager` in
 * apps/backend/src/users/roles.ts, which is the authority; this copy exists so
 * the UI stops offering surfaces the API refuses.
 */
export function isMarketingManager(role: Role | undefined): boolean {
  return role === 'MARKETING_MANAGER';
}

/**
 * May this role see a lead's phone and email?
 *
 * The server already returns null for this role (the projection in
 * leads.service), so this helper decides whether the screens that would render
 * a number are drawn at all. A UI-only hide is not the boundary: the boundary is
 * the mapper. This is the courtesy that keeps the page honest.
 */
export function canSeeLeadContactDetails(role: Role | undefined): boolean {
  return !isMarketingManager(role);
}

/** Lead import: admin/manager import anywhere they can see; marketing, granted projects. */
export function canImportLeads(role: Role | undefined): boolean {
  return (
    isAdminLike(role) ||
    isManager(role) ||
    role === 'TELECALLER' ||
    role === 'SALES_EXEC' ||
    isMarketingManager(role)
  );
}

/** Lead export carries the phone column, so the campaign role never gets it. */
export function canExportLeads(role: Role | undefined): boolean {
  return isAdminLike(role) || isManager(role);
}

/**
 * MANAGER, ADMIN, or OWNER - can manage a project's structure (staff
 * membership, phases). Mirrors apps/backend/src/users/roles.ts
 * `canManageProjectMembers`.
 */
export function canManageProjectMembers(role: Role | undefined): boolean {
  return isAdminLike(role) || role === 'MANAGER';
}

/**
 * Roles that can be linked to a project as working staff (TELECALLER /
 * SALES_EXEC / MANAGER). ADMIN/OWNER are excluded - you can't link an
 * admin/owner's "work" on a project in this model.
 */
export function isLinkableStaffRole(role: Role | undefined): boolean {
  return role === 'TELECALLER' || role === 'SALES_EXEC' || role === 'MANAGER';
}

/** Cross-role lead moves are ADMIN/OWNER/MANAGER only. */
export function canReassign(role: Role | undefined): boolean {
  return isAdminLike(role) || role === 'MANAGER';
}

/**
 * Booking approval is an ADMIN/OWNER act.
 *
 * MANAGER was revoked 2026-09-24 (owner decision) - it previously returned
 * `isAdminLike(role) || role === 'MANAGER'`, per the then-current DESIGN.md §4.
 * Approving (APPROVED *and* REJECTED - the same decision) now needs admin class.
 * Mirrors the service gate in BookingsService.transition() exactly, so the UI
 * never offers a control the API answers 403 for.
 *
 * Drives: the booking detail Actions card, the bookings list row menu, and the
 * dashboard PendingApprovalsCard. Cancel and "Move to Token" are NOT approval
 * and remain governed by canInitiateBookings / row visibility.
 */
export function canApproveBookings(role: Role | undefined): boolean {
  return isAdminLike(role);
}

/**
 * T-BOOK-ROLES (2026-09-15): "Initiate booking" - SuperAdmin / Admin / Manager
 * / Sales Exec. TELECALLER was added on 2026-12-08 and removed again on
 * 2026-12-10 (owner): a booking takes the unit off the market, and the
 * telecaller's lane ends at the visit. Mirrors the service gate in
 * BookingsService.create(), so the UI never offers an action the API answers
 * 403 for. Approving a booking stays admin/owner (`canApproveBookings`).
 */
export function canInitiateBookings(role: Role | undefined): boolean {
  return isAdminLike(role) || role === 'MANAGER' || role === 'SALES_EXEC';
}

/** Audit log: admin + owner read (DESIGN.md §4). */
export function canViewAudit(role: Role | undefined): boolean {
  return isAdminLike(role);
}

/**
 * Lead deletion (autoplan 2026-09-07 D14): OWNER/ADMIN only. Mirrors the
 * `lead_delete_admin` RLS policy (policies.sql:82-84) EXACTLY - the RLS
 * layer has no MANAGER (or OWNER) DELETE policy, so any wider gate here
 * would turn a manager's delete into a silent 0-row write (P2025 → 500).
 *
 * This is a deliberate product gate, not an oversight waiting on a TODO
 * (the old comment pointed at a "T-RLSMGR" entry that does not exist; checked
 * 2026-11-30). A manager who cannot delete can still reassign, which is the
 * recovery path that was agreed. Widening it means a new DELETE policy on
 * Lead plus a review, and nobody has asked for that.
 */
export function canDeleteLeads(role: Role | undefined): boolean {
  return isAdminLike(role);
}

/**
 * T-E2b follow-up queue (admin-only). ADMIN/OWNER/MANAGER triage
 * inbound WhatsApp messages from unknown numbers (PENDING →
 * CONVERTED → Lead, or PENDING → SPAM). TELECALLER / SALES_EXEC
 * see the converted leads in the regular Lead Inbox instead.
 */
export function canConvertWhatsappUnknownContact(role: Role | undefined): boolean {
  return isAdminLike(role) || role === 'MANAGER';
}

/**
 * The WhatsApp inbox is open to everyone who works a lead (2026-12-10).
 *
 * Mirrors the backend gate (`canUseWhatsappInbox` in
 * apps/backend/src/users/roles.ts) and the Message RLS policies, which are the
 * real limit: ADMIN/OWNER see the org, MANAGER sees their teams and their own
 * leads, TELECALLER and SALES_EXEC see only the leads they own or co-own.
 *
 * It used to be manager-and-above, so the telecaller who answers WhatsApp could
 * not open the thread the customer had just written in.
 */
export function canUseWhatsappInbox(role: Role | undefined): boolean {
  return isAdminLike(role) || isManager(role) || role === 'TELECALLER' || role === 'SALES_EXEC';
}

/**
 * Feedback triage (2026-12-04, owner): MANAGER/ADMIN/OWNER.
 *
 * The page is a WORK surface now (`/{orgSlug}/feedback`), not an admin one -
 * a manager reads the complaint and decides what happens. Mirrors the RLS
 * policies `feedback_select_org_reader` / `feedback_update_org_reader`; a nav
 * gate wider than the policy would render rows the database refuses.
 */
export function canTriageFeedback(role: Role | undefined): boolean {
  return isAdminLike(role) || isManager(role);
}

/** Users module: admin-class creates any role below; manager → staff only.
 *  ENGINEER (issue #7) is the exception: OWNER/ADMIN only, never MANAGER -
 *  site-staff provisioning is an admin act (mirrors assertCanCreateRole). */
export function canManageUsers(role: Role | undefined): boolean {
  return isAdminLike(role) || role === 'MANAGER';
}

/** ENGINEER create/change is OWNER/ADMIN-only (issue #7; never MANAGER). */
export function canManageEngineers(role: Role | undefined): boolean {
  return isAdminLike(role);
}

// Role rank for the users surface (mirrors apps/backend/src/users/roles.ts
// RANK). Higher = more authority. An actor can edit/delete/change-role a
// target they strictly outrank. ENGINEER (issue #7) sits below SALES_EXEC:
// site staff hold no CRM authority outranking anything but their own role,
// and MANAGER may NOT create/change them (spec: OWNER/ADMIN only).
const ROLE_RANK: Record<Role, number> = {
  OWNER: 4,
  ADMIN: 3,
  MANAGER: 2,
  TELECALLER: 1,
  SALES_EXEC: 1,
  ENGINEER: 1,
  CUSTOMER: 0,
  // 2026-12-11: 0 like CUSTOMER. Provisioning is the admin class only
  // (assertCanCreateRole/assertCanChangeRole), so this rank is never the gate -
  // it exists so the map stays exhaustive. NOTE: this table duplicates
  // apps/backend/src/users/roles.ts RANK and already disagreed with it on
  // CUSTOMER (0 here, 1 there). Tracked in TODOS.md; delete one of them.
  MARKETING_MANAGER: 0,
};

/** True when the actor strictly outranks the target role (users surface). */
export function outranks(actor: Role | undefined, target: Role): boolean {
  if (actor === undefined) return false;
  return ROLE_RANK[actor] > ROLE_RANK[target];
}

/**
 * Site-staff surface (2026-11-08): these roles document construction progress
 * and never see money or bookings.
 *
 * Drives: the `/site` home page and the `/site/[unitId]` capture route (both
 * redirect everyone else to `/inventory`), the Nav entry swap, and the hidden
 * money columns on the inventory grid. RLS is the wall - this is the courtesy
 * that keeps the UI honest about where a role works.
 */
export function isSiteRole(role: Role | undefined): boolean {
  return role === 'ENGINEER' || role === 'TELECALLER';
}

/**
 * Site-ONLY roles (2026-11-08): `/site` is their whole product, so `/inventory`
 * is not merely un-advertised for them - it is CLOSED.
 *
 * ENGINEER is the only site-only role: no lead work exists for it (DESIGN.md §1
 * makes TELECALLER the first-touch lead owner, and they only GAIN the site
 * surface). `isSiteRole` covers the surfaces a role GAINS; this covers the one
 * they may not open at all, so the nav filter, the `/dashboard` guard and the
 * `InventoryRouteGate` can never disagree about which role is which.
 */
export function isSiteOnlyRole(role: Role | undefined): boolean {
  return role === 'ENGINEER';
}

/**
 * Roles with a Site updates page (2026-11-10): the engineer (captures), plus
 * MANAGER/ADMIN/OWNER (review). TELECALLER is deliberately out.
 * Do NOT widen `isSiteRole` instead - the inventory page uses that to hide the
 * money columns, which admins and managers must keep.
 *
 * 2026-11-29: the list lives in @shadhil/api-types (SITE_PAGE_ROLES) because the
 * NestJS page gate and this nav gate must not be able to disagree. Import-time
 * parity is pinned by session.test.ts.
 */
export function canViewSiteUpdates(role: Role | undefined): boolean {
  return hasSitePage(role);
}

/**
 * Capture roles (2026-11-29): ENGINEER on assigned villas, MANAGER on the villas
 * of the engineers on the teams they lead. Same shipped list the API enforces
 * (CAPTURE_ROLES); this function only decides whether the controls render.
 */
export function canCaptureSitePhotos(role: Role | undefined): boolean {
  return canCaptureMedia(role);
}

/** Telecaller is the only role that schedules + confirms visits (Model C). */ export function canScheduleVisits(
  role: Role | undefined,
): boolean {
  return isAdminLike(role) || role === 'MANAGER' || role === 'TELECALLER';
}

/**
 * Who may book a visit from the LEAD page. Telecaller + managers (as above) plus
 * the SALES_EXEC, who books the repeat visit after "Request visit again" (the
 * lead stays with the exec; backend reserves VISIT_REQUESTED -> VISIT_SCHEDULED
 * for them). Deliberately separate from `canScheduleVisits`: the dashboard queue
 * pins that one against its own role list and must not start offering the exec
 * a button on telecaller-lane rows.
 */
export function canScheduleLeadVisit(role: Role | undefined): boolean {
  return canScheduleVisits(role) || role === 'SALES_EXEC';
}

/** Exec conducts/log outcomes; telecaller can mark NO_SHOW only. */
export function canLogVisitOutcome(
  role: Role | undefined,
  // Kept in the signature on purpose: the rule is per-OUTCOME, and the day some
  // role is allowed one outcome but not another this argument is where it goes.
  // Today every role that can record one can record all of them.
  _outcome: 'COMPLETED' | 'NO_SHOW' | 'CANCELLED' | 'RESCHEDULED',
): boolean {
  if (role === undefined) return false;
  if (isAdminLike(role) || isManager(role)) return true;
  // 2026-12-04 (owner): "a telecaller can do the work for a sales exec as well".
  // A telecaller may attend the site and record any outcome, so the panel offers
  // what the API accepts. Before this the split (telecaller schedules, exec
  // conducts) hid "Mark completed" from the one person who was actually there.
  if (role === 'SALES_EXEC' || role === 'TELECALLER') return true;
  return false;
}

type Role = SessionUser['role'];
export type { Role, SessionUser };
