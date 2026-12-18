// ────────────────────────────────────────────────────────────────────────────
// Shadhil CRM - Dashboard stats DTOs (Zod)
// ────────────────────────────────────────────────────────────────────────────
// GET /api/dashboard/stats - one aggregate endpoint returning all KPI + chart
// data for the project work dashboard. Role-scoped server-side (mirrors
// leads/visits): TELECALLER/SALES_EXEC see own leads, MANAGER sees team,
// ADMIN/OWNER see all. `projectId` is OPTIONAL so the same endpoint can serve
// the cross-project /overview command center later (T-OVERVIEW-STATS) without
// a re-architecture.
//
// Data-confidence honesty (autoplan 2026-09-08, CEO F3): metrics that depend
// on data the team may not produce yet (avgTimeToFirstTouch from Activity,
// noShowRate from visit outcomes) return null/0 HONESTLY - never a fabricated
// number. The UI renders "-"/0 and the sub-label explains "no outcome data yet".
// ────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

/**
 * GET /api/dashboard/stats query. `projectId` is a real cuid2
 * (T-PROJID-CUID2, 2026-09-08) - the same format the [projectId] URL segment
 * and every other filter pin to. Optional: omit for cross-project stats.
 */
export const DashboardStatsQuerySchema = z.object({
  // Project.id is a plain string (cuid() default, but seed data uses
  // slug-like ids). Accept any non-empty string - NOT z.cuid2().
  projectId: z.string().min(1).optional(),
  /**
   * The operator's "today", in instants (2026-12-04).
   *
   * WHY. `visitsToday` was bucketed on the SERVER's day (`startOfToday(now)`,
   * and the container runs UTC) while the list beside it asked for the
   * BROWSER's day. In IST those two windows are 5.5 hours apart, so from 18:30Z
   * the card and the list were answering different questions - the reported
   * "KPI count does not match the visit list". Passing the window the list
   * actually used makes one number come from one definition.
   *
   * Both or neither: a half-specified window falls back to the server day.
   */
  visitsFrom: z.string().datetime({ offset: true }).optional(),
  visitsTo: z.string().datetime({ offset: true }).optional(),
  /**
   * The operator's day, for the follow-up lists - passed separately from the
   * visits window even though the page sends the same instants today, because the
   * two questions are independent: a manager may want the week's visits and only
   * today's follow-ups. Same both-or-neither rule as above.
   */
  followUpsFrom: z.string().datetime({ offset: true }).optional(),
  followUpsTo: z.string().datetime({ offset: true }).optional(),
});
export type DashboardStatsQuery = z.infer<typeof DashboardStatsQuerySchema>;

/**
 * One promised call-back, as the dashboard lists it (owner, 2026-12-18).
 *
 * `followUpAt` is the moment the customer asked for, written by the state
 * transition into `Lead.followUpAt` and cleared the moment the lead leaves
 * CALL_BACK. So a row here is ALWAYS live work: nothing already called back, won,
 * lost or spam can appear in these lists.
 */
export const LeadFollowUpSchema = z.object({
  id: z.string(),
  name: z.string(),
  phone: z.string(),
  state: z.string(),
  /** ISO instant of the promised call. */
  followUpAt: z.string().datetime({ offset: true }),
  ownerId: z.string(),
  ownerName: z.string().nullable(),
  /** The team's manager, when the lead files under a team that has one. */
  managerName: z.string().nullable(),
  projectId: z.string(),
});
export type LeadFollowUp = z.infer<typeof LeadFollowUpSchema>;

/** A single pipeline bucket: lead status + count. */
export const PipelineBucketSchema = z.object({
  status: z.string(),
  count: z.number().int().min(0),
});
export type PipelineBucket = z.infer<typeof PipelineBucketSchema>;

/** A single leads-over-time bucket: ISO date + count. */
export const LeadsOverTimeBucketSchema = z.object({
  date: z.string(),
  count: z.number().int().min(0),
});
export type LeadsOverTimeBucket = z.infer<typeof LeadsOverTimeBucketSchema>;

/** A single lead-source bucket: source + count. */
export const LeadSourceBucketSchema = z.object({
  source: z.string(),
  count: z.number().int().min(0),
});
export type LeadSourceBucket = z.infer<typeof LeadSourceBucketSchema>;

/** A single team-performance bucket: owner + count. */
export const TeamPerformanceBucketSchema = z.object({
  ownerId: z.string(),
  ownerName: z.string(),
  count: z.number().int().min(0),
});
export type TeamPerformanceBucket = z.infer<typeof TeamPerformanceBucketSchema>;

/** A single visits-this-week bucket: weekday label + count. */
export const VisitsThisWeekBucketSchema = z.object({
  day: z.string(),
  count: z.number().int().min(0),
});
export type VisitsThisWeekBucket = z.infer<typeof VisitsThisWeekBucketSchema>;

/** A single bookings-by-status bucket: status + count. */
export const BookingsByStatusBucketSchema = z.object({
  status: z.string(),
  count: z.number().int().min(0),
});
export type BookingsByStatusBucket = z.infer<typeof BookingsByStatusBucketSchema>;

/**
 * Full dashboard stats payload. Every field is a real aggregate - no fake
 * data. Metrics with no underlying rows return 0 (counts) or null
 * (avgTimeToFirstTouch) so the UI can render the honest empty state.
 */
export const DashboardStatsSchema = z.object({
  kpis: z.object({
    newLeadsToday: z.number().int().min(0),
    overdueLeads: z.number().int().min(0),
    /**
     * Visits today, split by whether the work is still ahead of you.
     *
     * One number could not serve two readers. A dashboard card sits next to a
     * list of things to do, so a bare count of "visits today" that includes
     * COMPLETED reads as work waiting when the list, correctly, shows none.
     * `visitsToday = visitsTodayOpen + visitsTodayDone`; OPEN is SCHEDULED,
     * DONE is COMPLETED or NO_SHOW. CANCELLED and RESCHEDULED count as neither,
     * because a withdrawn visit is not work that happens today.
     */
    visitsToday: z.number().int().min(0),
    visitsTodayOpen: z.number().int().min(0),
    visitsTodayDone: z.number().int().min(0),
    visitsThisWeek: z.number().int().min(0),
    bookingsOnHold: z.number().int().min(0),
    // % of visits in the last 7 days that were NO_SHOW. 0 when no outcome
    // data exists (honest "no signal", not "0% no-show").
    noShowRate: z.number().min(0).max(100),
    // Minutes from Lead.createdAt to first Activity (STATUS_CHANGE/CALL).
    // null when no activity rows exist in scope.
    avgTimeToFirstTouch: z.number().min(0).nullable(),
  }),
  pipeline: z.array(PipelineBucketSchema),
  leadsOverTime: z.array(LeadsOverTimeBucketSchema),
  leadSources: z.array(LeadSourceBucketSchema),
  teamPerformance: z.array(TeamPerformanceBucketSchema),
  visitsThisWeek: z.array(VisitsThisWeekBucketSchema),
  bookingsByStatus: z.array(BookingsByStatusBucketSchema),
  /**
   * Promised call-backs (owner, 2026-12-18): "show all follow ups leads and today
   * follow ups leads on the dashboard for easy access".
   *
   * Two lists, not one filtered list, because they answer different questions:
   * `today` is the day's work and belongs beside the visits, `all` is everything
   * still outstanding for when a rep plans the week. `allCount` is the true total
   * even when `all` is truncated, so the card can say "50 of 87" rather than
   * showing a shortened list as if it were the whole queue.
   */
  followUps: z.object({
    today: z.array(LeadFollowUpSchema),
    all: z.array(LeadFollowUpSchema),
    todayCount: z.number().int().min(0),
    allCount: z.number().int().min(0),
    /** True when `all` was cut to the page size. */
    allTruncated: z.boolean(),
  }),
});
export type DashboardStats = z.infer<typeof DashboardStatsSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Cross-project overview (T-OVERVIEW-STATS, autoplan 2026-09-08)
// ────────────────────────────────────────────────────────────────────────────
// GET /api/dashboard/overview - the admin/owner command center. Cross-project
// (no projectId filter), ADMIN/OWNER only (service guard). Returns the KPIs
// and charts the /overview page needs in one role-scoped query.
// ────────────────────────────────────────────────────────────────────────────

/** A single users-by-role bucket: role + count. */
export const UsersByRoleBucketSchema = z.object({
  role: z.string(),
  count: z.number().int().min(0),
});
export type UsersByRoleBucket = z.infer<typeof UsersByRoleBucketSchema>;

/** A single audit-timeline bucket: ISO date + count. */
export const AuditTimelineBucketSchema = z.object({
  date: z.string(),
  count: z.number().int().min(0),
});
export type AuditTimelineBucket = z.infer<typeof AuditTimelineBucketSchema>;

/**
 * Full cross-project overview payload. Every field is a real aggregate - no
 * fake data. Metrics with no underlying rows return 0 (counts) so the UI can
 * render the honest empty state.
 */
export const DashboardOverviewStatsSchema = z.object({
  kpis: z.object({
    totalLeads: z.number().int().min(0),
    reassignments7d: z.number().int().min(0),
    auditEvents24h: z.number().int().min(0),
    usersByRole: z.array(UsersByRoleBucketSchema),
  }),
  pipeline: z.array(PipelineBucketSchema),
  visitsThisWeek: z.array(VisitsThisWeekBucketSchema),
  auditTimeline: z.array(AuditTimelineBucketSchema),
});
export type DashboardOverviewStats = z.infer<typeof DashboardOverviewStatsSchema>;

// ────────────────────────────────────────────────────────────────────────────
// GET /api/dashboard/exceptions - the admin/owner problem inbox (2026-09-17).
// Cross-project (no projectId filter), ADMIN/OWNER only (service guard,
// mirrors getOverviewStats). Renders the /overview problem-and-resolution
// surface: one array per problem class, each row a specific issue. Rows carry
// `projectId` so the cross-project page can deep-link via the useProjects()
// registry. Every number is real - "last touched" is Lead.updatedAt (Prisma
// @updatedAt bumps on each state transition). No fabricated values.
// ────────────────────────────────────────────────────────────────────────────

/** A lead sitting without a touch, sorted oldest first. */
export const IdleLeadExceptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  phone: z.string(),
  status: z.string(),
  ownerId: z.string(),
  ownerName: z.string().nullable(),
  projectId: z.string(),
  /** Lead.updatedAt - the maintained "last touched" timestamp. */
  lastTouchedAt: z.string(),
  /** Whole days since lastTouchedAt (0 = touched today). */
  idleDays: z.number().int().min(0),
  /** Bucket label for grouping/filtering. */
  bucket: z.enum(['overdue', 'idle-1-3', 'idle-4-7', 'idle-8-14', 'idle-15-30', 'idle-30-plus']),
});
export type IdleLeadException = z.infer<typeof IdleLeadExceptionSchema>;

/** A visit that has slipped - scheduled for today or earlier, outcome not logged. */
export const VisitRiskExceptionSchema = z.object({
  id: z.string(),
  leadId: z.string(),
  leadName: z.string(),
  /**
   * The LEAD's state (T-VISIT-RISK-STATUS, 2026-09-28). Carried so the card can
   * show it: the visit's own `status` only ever says SCHEDULED/RESCHEDULED, so
   * without this the operator sees a settled deal listed as an open risk and has
   * no way to tell why. Terminal leads are now filtered out server-side, so in
   * practice this is an active state - but the field is what makes that visible
   * rather than trusted.
   */
  leadStatus: z.string(),
  projectId: z.string(),
  scheduledFor: z.string(),
  status: z.string(),
  userName: z.string().nullable(),
  /** Why this visit needs attention. @see VisitRiskReasonSchema for the exact meaning. */
  reason: z.enum(['overdue-past-due', 'scheduled-today']),
});
export type VisitRiskException = z.infer<typeof VisitRiskExceptionSchema>;

/** A booking whose money is not moving - token paid but approval held, or nothing paid. */
export const BookingMoneyExceptionSchema = z.object({
  id: z.string(),
  leadName: z.string(),
  unitNumber: z.string().nullable(),
  projectId: z.string(),
  amount: z.string(),
  tokenAmount: z.string().nullable(),
  status: z.string(),
  /** Days since the booking was created. */
  ageDays: z.number().int().min(0),
  /** Whether it is waiting on a manager (token paid) or the customer (no token). */
  reason: z.enum([
    'token-paid-awaiting-approval',
    'hold-no-token',
    /**
     * T-TOKEN-GATE (2026-09-28): a booking sitting in TOKEN with no amount
     * recorded. It is a DATA DEFECT, not a queue item: `tokenAmount` was never
     * written by the HOLD -> TOKEN transition (it recorded the status and nothing
     * else), so these rows exist in production data and were previously reported
     * as `hold-no-token` - which is backwards, since the booking IS token-marked.
     *
     * Surfacing it is the point: the fix for an existing row is an operator
     * entering the amount actually received (correcting from the record - a bank
     * entry or a receipt - is exactly what a human can do and the schema cannot,
     * because no payment table exists to derive it from).
     */
    'token-recorded-missing-amount',
  ]),
  /** Days the approval or the token has been outstanding (0 if not yet). */
  stuckDays: z.number().int().min(0),
});
export type BookingMoneyException = z.infer<typeof BookingMoneyExceptionSchema>;

/** A staff member whose own leads have all gone quiet, or who is overloaded. */
export const TeamHealthExceptionSchema = z.object({
  userId: z.string(),
  userName: z.string(),
  role: z.string(),
  /** Quiet: newest touch across their active leads. Overloaded: leads assigned but untouched. */
  kind: z.enum(['quiet', 'overloaded']),
  /** Days since their most recently touched active lead (0 if touched today). */
  quietDays: z.number().int().min(0),
  /** Active leads they own (non-terminal). */
  activeLeadCount: z.number().int().min(0),
});
export type TeamHealthException = z.infer<typeof TeamHealthExceptionSchema>;

/**
 * Full exceptions payload. One array per problem class; empty array = no
 * problem of that class today (a real "all clear", not a failed load).
 */
export const DashboardExceptionsSchema = z.object({
  idleLeads: z.array(IdleLeadExceptionSchema),
  visitRisk: z.array(VisitRiskExceptionSchema),
  bookingMoney: z.array(BookingMoneyExceptionSchema),
  teamHealth: z.array(TeamHealthExceptionSchema),
});
export type DashboardExceptions = z.infer<typeof DashboardExceptionsSchema>;
