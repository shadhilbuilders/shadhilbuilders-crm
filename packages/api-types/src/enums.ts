// ────────────────────────────────────────────────────────────────────────────
// Shadhil CRM - Enums (Zod)
// ────────────────────────────────────────────────────────────────────────────
// Zod enum schemas for every Prisma model enum. The SAME Zod schema validates
// payloads in NestJS pipes AND Next.js route handlers, so a request rejected
// by the API is also rejected by the BFF before it hits the wire.
//
// Source of truth: packages/database/prisma/schema.prisma
// When Prisma adds/removes an enum value, update the matching Zod enum here
// in lockstep.
// ────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

// ────────────────────────────────────────────────────────────────────────────
// Auth / RBAC
// ────────────────────────────────────────────────────────────────────────────

/** User role. Single primary role per user (A6) - no v1 role switching. */
export const RoleSchema = z.enum([
  'OWNER',
  'ADMIN',
  'MANAGER',
  'SALES_EXEC',
  'TELECALLER',
  'ENGINEER', // issue #7 slice 1: site-staff (upload progress photos only)
  'CUSTOMER', // issue #8 slice 2: buyer (read-only portal; needs customerLeadId)
  // 2026-12-11: campaign role. Sees only projects granted through
  // ProjectStaffRole kind='MARKETING'; contact fields are stripped server-side.
  'MARKETING_MANAGER',
]);
export type Role = z.infer<typeof RoleSchema>;

/**
 * Roles an actor may SET on another user (Round 20, rename 21). OWNER
 * appears here ONLY so zod accepts it - the users module rejects every
 * assignment of it at runtime; the single owner exists via seed/migration
 * only.
 */
export const AssignableRoleSchema = RoleSchema.exclude(['OWNER']);

// ────────────────────────────────────────────────────────────────────────────
// Lead module
// ────────────────────────────────────────────────────────────────────────────

/** Lead pipeline state (Model C state machine, IMPLEMENTATION-PLAN §3). */
export const LeadStateSchema = z.enum([
  'NEW',
  'CONTACTED',
  'VISIT_REQUESTED',
  'VISIT_SCHEDULED',
  'VISITED',
  'NEGOTIATION',
  'BOOKING_INITIATED',
  'WON',
  'LOST',
  'RNR',
  // CALL ATTEMPT OUTCOMES (owner, 2026-12-18). Three outcomes of a dial, three
  // next actions: RNR = it rang, nobody picked up; UNRESPONSIVE = we reached them
  // and they went quiet; CALL_BACK = they asked for a specific time, which is why
  // it carries `Lead.followUpAt` and why the dashboard counts follow-ups.
  //
  // All three are LIVE states, not terminal ones: the rep calls again and moves
  // the lead on. RNR used to be terminal (admin-only to reopen), which made a
  // ring-out a dead deal.
  'UNRESPONSIVE',
  'CALL_BACK',
  'RESCHEDULED',
  'NO_SHOW',
  'SPAM',
]);
export type LeadState = z.infer<typeof LeadStateSchema>;

/** Owning role for a lead. Used by RLS + ownership transitions. */
export const LeadOwnerTypeSchema = z.enum(['TELECALLER', 'SALES_EXEC', 'MANAGER', 'ADMIN']);
export type LeadOwnerType = z.infer<typeof LeadOwnerTypeSchema>;

/** Activity timeline entry type. STATUS_CHANGE auto-emitted by state machine. */
export const ActivityTypeSchema = z.enum([
  'CALL',
  'NOTE',
  'STATUS_CHANGE',
  'VISIT',
  'EMAIL',
  'ASSIGNMENT',
]);
export type ActivityType = z.infer<typeof ActivityTypeSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Visit module
// ────────────────────────────────────────────────────────────────────────────

/** Site-visit status. RESCHEDULED spawns a new SiteVisit row. */
export const VisitStatusSchema = z.enum([
  'SCHEDULED',
  'RESCHEDULED',
  'COMPLETED',
  'NO_SHOW',
  'CANCELLED',
]);
export type VisitStatus = z.infer<typeof VisitStatusSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Chat module
// ────────────────────────────────────────────────────────────────────────────

/** Inbound = from customer. Outbound = from staff. */
export const MessageDirectionSchema = z.enum(['IN', 'OUT']);
export type MessageDirection = z.infer<typeof MessageDirectionSchema>;

/** Channel the message traversed. WhatsApp carries externalId for dedup. */
export const MessageChannelSchema = z.enum(['WHATSAPP', 'IN_APP']);
export type MessageChannel = z.infer<typeof MessageChannelSchema>;

/**
 * Thread discriminator. CUSTOMER = staff<->customer (IN/OUT, may enqueue
 * WhatsApp). INTERNAL = staff-only note on the lead thread (always OUT,
 * never enqueues WhatsApp). Defaults to CUSTOMER so existing callers
 * (webhook, BFF) keep working unchanged.
 */
export const MessageKindSchema = z.enum(['CUSTOMER', 'INTERNAL']);
export type MessageKind = z.infer<typeof MessageKindSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Bookings module
// ────────────────────────────────────────────────────────────────────────────

/** Booking lifecycle. HOLD → TOKEN → APPROVED is the happy path. */
export const BookingStatusSchema = z.enum(['HOLD', 'TOKEN', 'APPROVED', 'REJECTED', 'CANCELLED']);
export type BookingStatus = z.infer<typeof BookingStatusSchema>;

/**
 * Booking statuses that still CLAIM their unit. The app-layer mirror of the
 * partial unique index `one_active_booking_per_unit` and of the
 * `unit_recompute_status` trigger's CASE (both in migration
 * 20260915060000_unit_status_sync). REJECTED and CANCELLED are terminal: they
 * release the unit. Three definitions of one rule on purpose - the DB owns it,
 * the app mirrors it, and any drift shows up as a unit whose status disagrees
 * with its own booking list.
 */
export const ACTIVE_BOOKING_STATUSES = ['HOLD', 'TOKEN', 'APPROVED'] as const;
export type ActiveBookingStatus = (typeof ACTIVE_BOOKING_STATUSES)[number];

/** Unit inventory state. */
export const UnitStatusSchema = z.enum(['AVAILABLE', 'HOLD', 'TOKEN', 'SOLD']);
export type UnitStatus = z.infer<typeof UnitStatusSchema>;

/**
 * Construction stage recorded with a progress capture (2026-11-08).
 *
 * DECLARATION ORDER IS THE PROGRESS ORDER. The buyer's stepper and the note
 * sheet's stage picker render in exactly this order, so never re-sort it. The
 * Prisma enum in packages/database/prisma/schema.prisma is the source of truth
 * and mirrors this list value for value.
 */
export const ConstructionStageSchema = z.enum([
  'NOT_STARTED',
  'FOUNDATION',
  'STRUCTURE',
  'MASONRY',
  'PLASTERING',
  'WATERPROOFING',
  'FLOORING',
  'FINISHING',
  'READY',
]);
export type ConstructionStage = z.infer<typeof ConstructionStageSchema>;

/** Per-project option set discriminator (facing/BHK picker values). */
export const ProjectOptionTypeSchema = z.enum(['FACING', 'BHK']);
export type ProjectOptionType = z.infer<typeof ProjectOptionTypeSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Reminders module
// ────────────────────────────────────────────────────────────────────────────

/** Reminder category. Cron processor uses type to pick delivery channel. */
export const ReminderTypeSchema = z.enum([
  'PRE_VISIT_STAFF',
  'PRE_VISIT_CUSTOMER',
  'RESCHEDULE_FOLLOWUP',
  'NO_SHOW_STAFF',
]);
export type ReminderType = z.infer<typeof ReminderTypeSchema>;

/** Reminder execution state. */
export const ReminderStatusSchema = z.enum(['SCHEDULED', 'SENT', 'FAILED', 'CANCELLED']);
export type ReminderStatus = z.infer<typeof ReminderStatusSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Push notifications
// ────────────────────────────────────────────────────────────────────────────

/** Target push platform. */
export const PushPlatformSchema = z.enum(['WEB', 'IOS', 'ANDROID']);
export type PushPlatform = z.infer<typeof PushPlatformSchema>;

/** Push delivery status. */
export const PushStatusSchema = z.enum(['PENDING', 'DELIVERED', 'FAILED']);
export type PushStatus = z.infer<typeof PushStatusSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Compliance (DPDP)
// ────────────────────────────────────────────────────────────────────────────

/** DPDP Act consent categories captured at lead creation. */
export const ConsentTypeSchema = z.enum(['MARKETING', 'DATA_PROCESSING', 'COMMUNICATION']);
export type ConsentType = z.infer<typeof ConsentTypeSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Webhooks
// ────────────────────────────────────────────────────────────────────────────

/** Inbound webhook source. */
export const WebhookSourceSchema = z.enum(['WHATSAPP', 'FREJUN', 'META_LEADGEN']);
export type WebhookSource = z.infer<typeof WebhookSourceSchema>;

/** Outbound WhatsApp message delivery status (via the status webhook). */
export const OutboundStatusSchema = z.enum([
  'PENDING',
  'SENDING',
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
]);
export type OutboundStatus = z.infer<typeof OutboundStatusSchema>;

/** Outbound send mechanism. */
export const OutboundSendTypeSchema = z.enum(['FREEFORM', 'TEMPLATE']);
export type OutboundSendType = z.infer<typeof OutboundSendTypeSchema>;

// ────────────────────────────────────────────────────────────────────
// T-E2b follow-up queue (Week 7 admin UI)
// ────────────────────────────────────────────────────────────────────

/**
 * Lifecycle of a WhatsappUnknownContact. PENDING is the active
 * follow-up queue (telecaller/admin calls the person, then picks
 * CONVERT or SPAM). CONVERTED links to a Lead via convertedToLeadId.
 * SPAM is a soft-delete (wrong number / bot / not interested).
 */
export const WhatsappUnknownContactStatusSchema = z.enum(['PENDING', 'CONVERTED', 'SPAM']);
export type WhatsappUnknownContactStatus = z.infer<typeof WhatsappUnknownContactStatusSchema>;

// ────────────────────────────────────────────────────────────────────
// Feedback (public submissions, 2026-09-11)
// ────────────────────────────────────────────────────────────────────

/**
 * Triage state of a public feedback submission. NEW is the untouched
 * inbox; REVIEWED is acknowledged; ARCHIVED is done. Mirrors the landing
 * page's old Supabase `status` column ("new" | "reviewed" | "archived").
 */
export const FeedbackStatusSchema = z.enum(['NEW', 'REVIEWED', 'ARCHIVED']);
export type FeedbackStatus = z.infer<typeof FeedbackStatusSchema>;

// ────────────────────────────────────────────────────────────────────────────
// Convenience union - every enum schema, exported for runtime validation.
// ────────────────────────────────────────────────────────────────────────────

export const ALL_ENUM_SCHEMAS = {
  Role: RoleSchema,
  LeadState: LeadStateSchema,
  LeadOwnerType: LeadOwnerTypeSchema,
  ActivityType: ActivityTypeSchema,
  VisitStatus: VisitStatusSchema,
  MessageDirection: MessageDirectionSchema,
  MessageChannel: MessageChannelSchema,
  BookingStatus: BookingStatusSchema,
  UnitStatus: UnitStatusSchema,
  ConstructionStage: ConstructionStageSchema,
  ReminderType: ReminderTypeSchema,
  ReminderStatus: ReminderStatusSchema,
  PushPlatform: PushPlatformSchema,
  PushStatus: PushStatusSchema,
  ConsentType: ConsentTypeSchema,
  WebhookSource: WebhookSourceSchema,
  WhatsappUnknownContactStatus: WhatsappUnknownContactStatusSchema,
  FeedbackStatus: FeedbackStatusSchema,
};
