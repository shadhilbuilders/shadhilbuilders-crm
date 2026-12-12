// ────────────────────────────────────────────────────────────────────────────
// Shadhil CRM - Organization DTOs (Zod)
// ────────────────────────────────────────────────────────────────────────────
// The Organization is the multi-tenant axis (see schema.prisma `Organization`
// model). These shapes back the slug-based URL routing:
//   GET /organizations/by-slug/:slug -> Organization (server layout resolves
//                                       the [orgSlug] segment to the org; the
//                                       page then uses org.id for id-keyed
//                                       APIs/hooks).
// ────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';

/**
 * Shape returned by GET /organizations/by-slug/:slug. Slug is the public
 * URL identity; `id` is the internal tenant key carried on every row via
 * `organizationId` (and threaded to the client via context so pages keep
 * using id-keyed hooks/APIs unchanged).
 */
export const OrganizationSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
});
export type Organization = z.infer<typeof OrganizationSchema>;

// ── Organization settings (T-VISIT-REMINDER, 2026-10-09) ─────────────────────
/** Bounds for how long before a visit the reminder fires. Mirrors the DB CHECK. */
export const VISIT_REMINDER_MIN_MINUTES = 5;
export const VISIT_REMINDER_MAX_MINUTES = 1440;

// ── Telephony (FreJun, 2026-12-11) ──────────────────────────────────────────
/**
 * The organisation's virtual number, in the one shape the webhook can rely on:
 * `+91` and ten digits.
 *
 * FreJun echoes back whatever its dashboard holds - `+918645625049`,
 * `918645625049` and `8645625049` are all accepted by its dial endpoint - so
 * the webhook normalises the payload before comparing it to this column. Storing
 * the canonical form here is what makes that comparison exact; a second spelling
 * in the column would match nothing.
 */
export const TELEPHONY_DID_PATTERN = /^\+91[6-9]\d{9}$/;
export const TELEPHONY_DID_MESSAGE =
  'Enter the number as +91 followed by ten digits, for example +918645625049.';
export const TelephonyDidSchema = z
  .string()
  .trim()
  .regex(TELEPHONY_DID_PATTERN, TELEPHONY_DID_MESSAGE);

export const OrganizationSettingsSchema = z.object({
  visitReminderLeadMinutes: z
    .number()
    .int()
    .min(VISIT_REMINDER_MIN_MINUTES)
    .max(VISIT_REMINDER_MAX_MINUTES),
  /**
   * Whether this organisation may place and receive calls. Off means the dialer
   * refuses with TELEPHONY_NOT_CONFIGURED and every webhook is acknowledged and
   * ignored, so a half-configured org cannot log calls against nothing.
   */
  telephonyEnabled: z.boolean(),
  /** Null until a number is assigned. Null means "no calls", same as disabled. */
  telephonyDid: TelephonyDidSchema.nullable(),
  /**
   * The shared FreJun seat (T-FREJUN-ROTA, 2026-12-12).
   *
   * `frejunAgentId` on the account, used for every call from a telecaller who
   * has no personal agent id of their own. Null means there is no shared seat
   * and each telecaller must be provisioned individually.
   */
  telephonySeatAgentId: z.string().trim().min(1).max(64).nullable(),
  /**
   * The FreJun account email that owns that seat. FreJun addresses a user PATCH
   * BY EMAIL, so without this the rota cannot be synced to the vendor at all.
   */
  telephonySeatEmail: z.email().trim().toLowerCase().max(254).nullable(),
});
export type OrganizationSettings = z.infer<typeof OrganizationSettingsSchema>;

/** PATCH body: every field optional, at least one required. */
export const UpdateOrganizationSettingsSchema = OrganizationSettingsSchema.partial().refine(
  (v) => Object.keys(v).length > 0,
  { message: 'Provide at least one setting to change' },
);
export type UpdateOrganizationSettings = z.infer<typeof UpdateOrganizationSettingsSchema>;

/**
 * The cross-field rule a settings form cannot express field by field.
 *
 * Switching telephony on with no number is the state that looks configured and
 * then fails every call, so it is refused with an explanation rather than saved.
 * Returns null when the pair is valid. Shared so the web card and any future
 * surface give the same answer, and so the rule is testable without a DOM.
 */
export function telephonySettingsError(input: { enabled: boolean; did: string }): string | null {
  const did = input.did.trim();
  if (did === '') {
    return input.enabled
      ? 'Add the number before switching telephony on. Calls have to come from somewhere.'
      : null;
  }
  return TelephonyDidSchema.safeParse(did).success ? null : TELEPHONY_DID_MESSAGE;
}
