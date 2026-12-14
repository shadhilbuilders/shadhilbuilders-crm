import { z } from 'zod';

// Telephony DTOs (FreJun slice 1). Kept in api-types so the web app and the
// backend agree on one shape, the same as every other resource in this repo.

export const StartCallDtoSchema = z.object({
  leadId: z.string().min(1, 'leadId is required'),
});
export type StartCallDto = z.infer<typeof StartCallDtoSchema>;

export const CallStatusSchema = z.enum([
  'INITIATING',
  'RINGING',
  'ANSWERED',
  'COMPLETED',
  'MISSED',
  'FAILED',
  'BUSY',
]);
export type CallStatusDto = z.infer<typeof CallStatusSchema>;

export const CallDirectionSchema = z.enum(['OUTBOUND', 'INBOUND']);
export type CallDirectionDto = z.infer<typeof CallDirectionSchema>;

export const RecordingStatusSchema = z.enum(['NONE', 'PENDING', 'READY', 'FAILED']);
export type RecordingStatusDto = z.infer<typeof RecordingStatusSchema>;

/**
 * What the UI gets back. `recordingAvailable` is derived, not stored: a key
 * exists only once the archive job has the bytes, and the player must not
 * offer a URL the media route will 404 on.
 */
export interface CallDto {
  id: string;
  leadId: string;
  userId: string | null;
  direction: CallDirectionDto;
  status: CallStatusDto;
  fromNumber: string;
  toNumber: string;
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  recordingStatus: RecordingStatusDto;
  recordingAvailable: boolean;
  /**
   * Same-origin BFF path for the archived audio, or null when there is nothing
   * to play. Built server-side by the media display policy so the browser never
   * invents a storage key or talks to the provider.
   */
  recordingUrl: string | null;
  failureReason: string | null;
}

/** Why the Call action is disabled. Null means it can be pressed. */
export type CallBlockedReason =
  | 'TELEPHONY_NOT_CONFIGURED'
  | 'AGENT_NOT_PROVISIONED'
  | 'LEAD_HAS_NO_PHONE'
  | 'LEAD_BUSY'
  | 'AGENT_BUSY'
  /**
   * The org's single FreJun seat is on a call, and this telecaller would be the
   * second one dialling through it (T-FREJUN-ROTA, 2026-12-12). Distinct from
   * AGENT_BUSY: the block is the seat, not this person.
   */
  | 'TELEPHONY_SEAT_BUSY'
  | 'NOT_YOUR_LEAD';

// Softphone consent (2026-12-12). The browser posts back what FreJun's consent
// window handed it: a one-time `code` and the vendor account's `email`. The
// backend exchanges it and never returns the refresh token.
export const FreJunConnectDtoSchema = z.object({
  code: z.string().min(1, 'code is required'),
  email: z.string().email('email must be the FreJun account email'),
});
export type FreJunConnectDto = z.infer<typeof FreJunConnectDtoSchema>;

/**
 * What GET /api/telephony/softphone-session returns. Short-lived by design: the
 * iframe authorizes with `accessToken`, and `expiresAt` lets the dock ask again
 * before the call dies.
 */
export interface SoftphoneSessionDto {
  connected: true;
  accessToken: string;
  frejunEmail: string;
  expiresAt: string;
  /** The org's single virtual number, which the widget dials out from. */
  virtualNumber: string;
}

/**
 * The softphone's state for this user.
 *
 * "Nobody has connected FreJun yet" is the NORMAL case, so it is a 200 with a
 * reason rather than a 4xx: a failing request on every page load puts an error
 * in every visitor's console and teaches everyone to ignore console errors.
 */
export type SoftphoneUnavailableReason =
  | 'NOT_CONNECTED'
  | 'NOT_CONFIGURED'
  | 'RECONNECT_REQUIRED'
  /**
   * An admin switched calling off for this office (Organization.telephonyEnabled).
   * Distinct from the other three because it is not something the telecaller can
   * fix, and because the UI must NOT open the softphone dock for it - the answer
   * is a toast, not a bottom strip that says the same thing and stays there.
   */
  | 'CALLS_DISABLED';

export type SoftphoneSessionState =
  | SoftphoneSessionDto
  | {
      connected: false;
      reason: SoftphoneUnavailableReason;
      /** Written for a person; safe to show verbatim. */
      message: string;
    };

// ── The shared seat's rota (T-FREJUN-ROTA, 2026-12-12) ─────────────────────
//
// One FreJun seat can serve the whole org only while one telecaller dials at a
// time: whoever is "on duty" is whose mobile the seat rings. This is the shape
// of that state. It stays meaningful only while some telecallers have no
// personal agent id; once everyone has one, `sharedSeatInUse` goes false and
// the screen says so instead of pretending a rota still matters.

export const SetTelephonyDutySchema = z.object({
  /** The CRM user taking the shared FreJun session. */
  userId: z.string().min(1, 'userId is required'),
});
export type SetTelephonyDuty = z.infer<typeof SetTelephonyDutySchema>;

export interface TelephonyDutyState {
  /** The shared seat's FreJun user id, or null when none is configured. */
  seatAgentId: string | null;
  seatEmail: string | null;
  /** Who holds the shared FreJun session right now. */
  dutyUserId: string | null;
  dutyUserName: string | null;
  dutyUserPhone: string | null;
  /**
   * ISO when an admin marked that person on duty; null when nobody has been
   * marked. Not a provider confirmation: the CRM makes no vendor call, because
   * the FreJun login is what routes the call.
   */
  markedAt: string | null;
  /**
   * True when at least one active telecaller still has no `frejunAgentId`, so
   * the rota actually routes something. False means per-person seats have taken
   * over and this whole screen is history.
   */
  sharedSeatInUse: boolean;
  /** How many active users have a personal agent id. Drives the copy. */
  perAgentCount: number;
}

// ── One call at a time on the shared account (T-SEAT-LOCK, 2026-12-12) ──────
//
// One FreJun seat carries one browser call, so the org's Call button has to know
// when the line is taken. This state is read through the cron policy, because a
// telecaller's own row policy cannot see a colleague's call (call_select_team).
//
// Every projection here is deliberately narrow: names, ids and a direction.
// Phone numbers never leave the call row for this screen.

/**
 * How long a call may stay in a live status before the CRM stops treating it as
 * live. A terminal webhook can be lost; without a bound, one dropped delivery
 * locks the whole office out of dialling with no way back in the UI.
 *
 * PER-STATUS SINCE 2026-12-13, and the old single 10-minute number was wrong in
 * both directions. Measured on the owner's own machine: a click-to-call whose
 * webhooks could not reach the CRM sat INITIATING for the full ten minutes, so
 * the Call button read "On a call" long after the phone had rung out. And an
 * ANSWERED call that ran past ten minutes stopped counting as live while two
 * people were still talking, so a colleague could dial into it.
 *
 * The bound is a property of the STATUS, not of the call:
 *   INITIATING  90s  - the agent's phone should ring within seconds of the
 *                      placement POST; if the provider has not said RINGING by
 *                      then, nothing is happening.
 *   RINGING    120s  - an unanswered ring is over well before this.
 *   ANSWERED     4h  - a runaway bound only. A real conversation must never be
 *                      swept, and no legitimate call lasts four hours.
 */
export const SEAT_INITIATING_MAX_AGE_MS = 90 * 1000;
export const SEAT_RINGING_MAX_AGE_MS = 120 * 1000;
export const SEAT_ANSWERED_MAX_AGE_MS = 4 * 60 * 60 * 1000;

/**
 * @deprecated Use the per-status constants above. Kept only for the one caller
 * that still needs a single outer bound (the missed-call alert window); nothing
 * that decides "is the line free" may use it.
 */
export const SEAT_CALL_MAX_AGE_MS = 10 * 60 * 1000;

/** The call that currently holds the shared account, if any. */
export interface TelephonySeatState {
  busy: boolean;
  callId: string | null;
  /** Who is on the call. Null when the row carries no user. */
  userId: string | null;
  userName: string | null;
  leadId: string | null;
  leadName: string | null;
  direction: 'INBOUND' | 'OUTBOUND' | null;
  /** ISO when the call started, so the screen can show how long it has run. */
  since: string | null;
}

/**
 * The shared FreJun account, resolved from the email an admin typed.
 *
 * WHY THIS EXISTS (owner, 2026-12-14: "for agent id, i didn't find the user_id
 * in frejun official dashboard"): FreJun's dashboard never prints the agent id.
 * It is the `user_id` field of GET /api/v2/integrations/users/, visible only
 * through the API - so asking an admin to copy it out of a screen is asking for
 * something no screen shows. The CRM holds the API key, so it asks for the id
 * itself and fills the field.
 */
export type TelephonySeatLookup =
  | { found: true; userId: string; name: string; email: string; phone: string | null }
  | { found: false; message: string };

/**
 * The sentence a colleague sees while someone else holds the line.
 *
 * One builder for both sides: the server returns this text in its 409 and the
 * button shows it before the click, so the two can never drift into different
 * wording for the same situation.
 */
export function seatBusyMessage(seat: TelephonySeatState): string {
  if (!seat.busy) return '';
  const who = seat.userName ?? 'Someone';
  if (seat.leadName === null) return `${who} is on a call. Wait for it to end, then dial.`;
  return `${who} is speaking to ${seat.leadName}. Wait for their call to end, then dial.`;
}
