// Telephony seam (FreJun Dialer, slice 1).
//
// One interface, one implementation. The point of the seam is that no FreJun
// wire detail (field names, status strings, base URLs, auth shape) escapes into
// business code: `calls.service` and `call-events.service` speak only the types
// below. Swapping providers later means writing one more class, not editing
// callers - and the vendor exit is a named risk in
// docs/planning/IMPLEMENTATION-PLAN-v1.md (P-2).
//
// The three verbs are deliberately small: place a call, ask for a recording
// URL, interpret an inbound webhook. Everything else is our own state.

/** Our own status vocabulary; the provider maps its strings into this. */
export type CallStatusName =
  'INITIATING' | 'RINGING' | 'ANSWERED' | 'COMPLETED' | 'MISSED' | 'FAILED' | 'BUSY';

export type TelephonyErrorCode =
  | 'NOT_CONFIGURED'
  | 'AGENT_NOT_PROVISIONED'
  | 'PROVIDER_AUTH'
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_REJECTED'
  | 'PROVIDER_UNAVAILABLE'
  | 'TIMEOUT';

/**
 * A provider failure with a stable code, so the API can translate it into an
 * HTTP status and the UI can show the reason instead of "something failed".
 * `providerMessage` is the vendor's own sentence, passed through for the log
 * and for the operator who has to read it, never for the customer.
 */
export class TelephonyError extends Error {
  constructor(
    readonly code: TelephonyErrorCode,
    message: string,
    readonly httpStatus?: number,
    readonly providerMessage?: string,
  ) {
    super(message);
    this.name = 'TelephonyError';
  }
}

export interface StartCallInput {
  /** Provider-side agent id (user_id), from User.frejunAgentId. */
  agentId: string;
  /** Customer number in E.164 with the leading +. */
  toE164: string;
  /** The single DID every call presents, E.164 with the leading +. */
  fromDid: string;
  /** Our Call row id; sent as transaction_id so the webhook can correlate. */
  callId: string;
  candidateName?: string;
}

export interface StartCallResult {
  providerCallId: string;
}

/**
 * What a shared seat needs pointed at a person (T-FREJUN-ROTA, 2026-12-12).
 *
 * The agent leg of a call follows the seat's registered number, so the rota is
 * expressed to the vendor as "this account's number is now THIS mobile, and
 * browser dialling is off". Both fields travel together: a number change alone
 * would leave the browser taking the leg, and `browserCalls: false` alone would
 * ring whichever number was last set by hand.
 */
export interface SeatTarget {
  /** The vendor account email. FreJun addresses a user PATCH by email. */
  email: string;
  /** E.164 with the leading +. */
  number: string;
  /** Whether the vendor should ring a browser session instead of `number`. */
  browserCalls: boolean;
}

/**
 * A vendor user resolved from an email.
 *
 * `userId` is the `user_id` FreJun returns from its users API, and it is the
 * value a placement must send as `agent_id`. It is deliberately NOT named
 * agentId here: the vendor has one field and two names for it depending on which
 * direction the data travels, and this type records which direction it is.
 */
export interface SeatUser {
  userId: string;
  name: string;
  email: string;
  phone: string | null;
}

/**
 * A webhook delivery, already parsed into our vocabulary. Null fields mean the
 * event did not carry them (FreJun omits `end_time` and `duration` on every
 * status except "completed", and `answer_time` except on answered/completed).
 */
export interface ParsedCallEvent {
  /** FreJun's call id. */
  providerCallId: string | null;
  /** Our Call id, echoed back from placement (`metadata.transaction_id`). */
  transactionId: string | null;
  /** The raw vendor event name, kept for the WebhookEvent row and for logs. */
  eventName: string;
  status: CallStatusName | null;
  /** The vendor's own status string, stored verbatim when we cannot map it. */
  rawStatus: string | null;
  direction: 'OUTBOUND' | 'INBOUND' | null;
  /** Agent email; our User lookup joins on this. */
  creatorEmail: string | null;
  /** The DID the call ran on. This is how a delivery is tied to an organisation. */
  virtualNumber: string | null;
  fromNumber: string | null;
  toNumber: string | null;
  startedAt: Date | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  /** Already divided by 1000; FreJun sends milliseconds. */
  durationSec: number | null;
  recordingUrl: string | null;
}

export interface TelephonyProvider {
  startCall(input: StartCallInput): Promise<StartCallResult>;
  /** A fresh, time-limited download URL. The provider expires them on purpose. */
  fetchRecordingUrl(providerCallId: string): Promise<{ url: string }>;
  /**
   * The vendor account behind an email, including the id a placement needs
   * (`agent_id`). Null when the vendor has no user with that email.
   *
   * WHY THE SEAM AND NOT A SCREEN: the id is only readable through the vendor's
   * API, never from its dashboard, so the CRM has to resolve it for the admin
   * instead of asking them to copy something they cannot see.
   */
  findUserByEmail?(email: string): Promise<SeatUser | null>;
  /**
   * Move a shared seat's number and browser-calling flag (T-FREJUN-ROTA,
   * 2026-12-12). UNUSED today: on an INR plan the vendor refuses placement with
   * browser calling off, so the agent leg is always the browser softphone and
   * there is no number to move. Kept on the seam, with its tests, because it is
   * a real vendor capability and is what a paid-seat-per-person move would use.
   * A provider without seats leaves it undefined. Rejects with TelephonyError.
   */
  updateSeat?(target: SeatTarget): Promise<void>;
  /** Null when the payload is not a call event we understand. */
  parseEvent(raw: unknown): ParsedCallEvent | null;
}

/**
 * DI token for the seam. Injecting by token (not by class) is what lets the
 * module swap FreJun for another carrier without every consumer changing.
 */
export const TELEPHONY_PROVIDER = Symbol('TELEPHONY_PROVIDER');
