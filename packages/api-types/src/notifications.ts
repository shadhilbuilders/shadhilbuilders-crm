// ────────────────────────────────────────────────────────────────────────────
// Shadhil CRM - Notifications module DTOs (Zod)
// ────────────────────────────────────────────────────────────────────────────
// The in-app inbox uses the Notification model directly (no separate
// InAppNotification - eng review C2). SSE channel: user:<id>:notifications.
// ────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

/**
 * PATCH /api/notifications/mark-read - mark a batch as read.
 * Empty array = mark all as read.
 */
export const MarkReadDtoSchema = z.object({
  notificationIds: z.array(z.string().cuid2()).default([]),
});
export type MarkReadDto = z.infer<typeof MarkReadDtoSchema>;

/**
 * GET /api/notifications query filter.
 */
export const NotificationFilterDtoSchema = z.object({
  unreadOnly: z.boolean().default(false),
  type: z.string().optional(),
  // Filter by notification-type prefix (e.g. 'lead' matches lead.created,
  // lead.transition, lead.reassigned). Enables the Leads/Bookings/Visits
  // filter tabs, which each span multiple concrete types.
  typePrefix: z.string().optional(),
  // Project.id is a plain string (cuid() default, but seed data uses
  // slug-like ids). Accept any non-empty string - NOT z.cuid2().
  projectId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});
export type NotificationFilterDto = z.infer<typeof NotificationFilterDtoSchema>;

/**
 * Notification types that belong to the ORGANIZATION, not to a project
 * (2026-11-21).
 *
 * THE CONTRACT THIS ENCODES. The notifications page always sends the active
 * project id, and the backend narrows the inbox to that project's lead and unit
 * ids. A notification with neither anchor would be inserted and then
 * permanently invisible - the bug the `unitId` arm was added to fix for site
 * photos. Org-level events are the deliberate exception: they are exempt from
 * that narrowing, and the web links them to an org-scoped page.
 *
 * ONE list, consumed by BOTH sides, because the failure mode of drift is silent:
 * the backend would hide the row or the web would render a dead link, and
 * neither shows up as an error. Add a type here when a new org-level event
 * ships, never one side at a time.
 *
 * `feedback.created`: a public feedback submission. `progress.*` types are
 * project-scoped (site staff only) and must NOT be added here.
 */
export const ORG_LEVEL_NOTIFICATION_TYPES = [
  'feedback.created',
  // 2026-12-08: an inbound from a number that is not a lead yet has no lead and
  // no project to hang off (WhatsappUnknownContact.organizationId is the only
  // tenant column). Without this arm the row would be written and then hidden
  // by the active-project filter the inbox always sends.
  'chat.unknown-contact',
] as const;

export type OrgLevelNotificationType = (typeof ORG_LEVEL_NOTIFICATION_TYPES)[number];

/**
 * Call notifications (T-SEAT-LOCK, 2026-12-12).
 *
 * These carry a leadId, so they are NOT org-level: the active-project filter must
 * still narrow them. What they need is a shared name, because the backend writes
 * the string and the web decides what to do with it, and a typo on either side
 * fails silently - the row is written and nothing happens.
 *
 * `call.missed`: a customer called and nobody picked up.
 * `call.incoming`: a customer is ringing right now; the lead's assignee is paged.
 */
export const CALL_NOTIFICATION_TYPES = ['call.missed', 'call.incoming'] as const;

export type CallNotificationType = (typeof CALL_NOTIFICATION_TYPES)[number];

/**
 * Follow-up notifications (owner, 2026-12-18): the promised call-back is due.
 *
 * ONE name for a row the cron writes and the web renders, because a typo on
 * either side fails silently - the notification is inserted and the click goes
 * nowhere. It carries a `leadId`, so it is project-scoped like every other
 * lead-anchored type: the active-project filter must keep narrowing it.
 */
export const FOLLOW_UP_NOTIFICATION_TYPES = ['lead.follow_up.due'] as const;

export type FollowUpNotificationType = (typeof FOLLOW_UP_NOTIFICATION_TYPES)[number];

/**
 * Notification types that ONLY the triage roles may be served (2026-11-21,
 * widened to MANAGER 2026-12-04).
 *
 * WHY THIS IS A SEPARATE LIST FROM "org-level". The two axes are different
 * questions and conflating them is a real leak:
 *
 *   - ORG-LEVEL means "not attached to a project", so the active-project filter
 *     must not hide it. `feedback.created` is org-level.
 *   - TRIAGE-ONLY means "only the roles that can work the inbox may see it at
 *     all": ADMIN, OWNER and MANAGER. A public feedback submission is triaged at
 *     `/{orgSlug}/feedback`, which admits exactly those three, so the same three
 *     are paged for a new one. A TELECALLER holding a leftover row would be
 *     pointed at a page the backend refuses them row by row.
 *
 * Why MANAGER and not only the admin class: the inbox moved to the Work sidebar
 * because the person who reads a 1-star complaint and decides what happens is as
 * often a manager as the owner. Paging admins for a queue managers are expected
 * to work is how a queue goes unread.
 *
 * Resolving the audience at EMIT time (live ADMIN/OWNER/MANAGER rows) is
 * necessary but NOT sufficient: a Notification row is keyed by `userId` and
 * outlives the role that earned it. Demote a MANAGER to TELECALLER and their
 * existing `feedback.created` rows are still theirs - so the list, the unread
 * badge and the SSE stream would keep serving rows that link to a page they
 * cannot open. The role gate therefore has to be applied on every READ path as
 * well, which is what this list is for.
 */
export const TRIAGE_ONLY_NOTIFICATION_TYPES = [
  'feedback.created',
  // Same audience, same reason: only the roles that can open the WhatsApp inbox
  // (MANAGER, ADMIN, OWNER - `canUseWhatsappInbox`) may be served a row that
  // names an unknown number. A demoted user keeps their old rows, so the gate
  // has to be applied on every read path, not just at emit time.
  'chat.unknown-contact',
] as const;

export type TriageOnlyNotificationType = (typeof TRIAGE_ONLY_NOTIFICATION_TYPES)[number];

/** ADMIN, OWNER or MANAGER - the roles the feedback triage inbox admits. */
function mayTriage(role: string | null | undefined): boolean {
  return role === 'ADMIN' || role === 'OWNER' || role === 'MANAGER';
}

/**
 * Types the viewer's role must never be served.
 *
 * `null` = no restriction (a triage role: ADMIN, OWNER, MANAGER). An ARRAY,
 * possibly empty in principle, is a real restriction - callers must express it
 * as `type: { notIn: [...] }`, never treat it as "no filter". Used by all three
 * read paths: the REST list, the unread badge count, and the SSE stream fetcher.
 * One helper so they can never disagree about who sees what.
 */
export function notificationTypesHiddenFrom(role: string | null | undefined): string[] | null {
  return mayTriage(role) ? null : [...TRIAGE_ONLY_NOTIFICATION_TYPES];
}

/** True when `type` is an org-level notification (no project anchor needed). */
export function isOrgLevelNotificationType(type: string | null | undefined): boolean {
  return (
    typeof type === 'string' && (ORG_LEVEL_NOTIFICATION_TYPES as readonly string[]).includes(type)
  );
}

/**
 * SSE event shape for the notifications channel.
 */
export const NotificationEventSchema = z.object({
  id: z.string().cuid2(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  leadId: z.string().cuid2().nullable().optional(),
  /** Site-update notifications anchor to a unit, not a lead (2026-11-08). */
  unitId: z.string().nullable().optional(),
  /**
   * The project this row belongs to, denormalized so the inbox can filter on an
   * equality instead of resolving the project's lead ids on every read. Null
   * only for rows written before the column existed and for org-level events
   * (`feedback.created`), which belong to no project.
   */
  projectId: z.string().nullable().optional(),
  read: z.boolean().default(false),
  createdAt: z.string().datetime({ offset: true }),
});
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;

/**
 * POST /api/push/subscribe - register a push subscription.
 * WEB uses VAPID, IOS/Android route through Expo Push.
 */
export const RegisterPushDtoSchema = z.object({
  endpoint: z.string().url(),
  p256dh: z.string().min(1),
  auth: z.string().min(1),
  platform: z.enum(['WEB', 'IOS', 'ANDROID']),
});
export type RegisterPushDto = z.infer<typeof RegisterPushDtoSchema>;
