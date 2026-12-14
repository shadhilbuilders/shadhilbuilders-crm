// FreJun Dialer implementation of the telephony seam.
//
// FACTS THIS FILE ENCODES (all verified against the live account, not guessed):
//   * Management endpoints are /api/v2 and take `Authorization: Api-Key <key>`.
//   * Call placement is /api/v1/integrations/call-to-voip/ and ALSO takes the
//     API key. The docs say Bearer there; Bearer returns
//     `401 token_not_valid`, so the docs are wrong and this is the working form.
//   * Webhook payload status strings are not enumerated in the docs, so the
//     mapper is defensive: it recognises the documented call-log statuses by
//     substring and returns null (never throws) for anything new. A 500 on an
//     unknown event would make FreJun retry a payload we can never accept.
//   * `duration` is MILLISECONDS. `call_creator` is an email, not a user id.

import { Injectable, Logger } from '@nestjs/common';

import {
  TelephonyError,
  type ParsedCallEvent,
  type StartCallInput,
  type StartCallResult,
  type TelephonyProvider,
  type CallStatusName,
  type SeatTarget,
  type SeatUser,
} from './telephony.provider';

/** Placement has no v2 equivalent in the reference; this is the only path. */
const CALL_PLACEMENT_PATH = '/api/v1/integrations/call-to-voip/';
const TIMEOUT_MS = 12_000;

/**
 * The vendor origin, overridable so the rota can be exercised against a local
 * stub without touching the live account (T-FREJUN-ROTA, 2026-12-12). Prod
 * leaves this unset; nothing else reads it.
 */
function origin(): string {
  const override = process.env['FREJUN_API_BASE'];
  return typeof override === 'string' && override.length > 0
    ? override.replace(/\/+$/, '')
    : 'https://api.frejun.com';
}

/** v2 management path. */
function v2(path: string): string {
  return `${origin()}/api/v2${path}`;
}

/**
 * FreJun wants a destination with the country code. `Lead.phoneE164` stores
 * bare digits by design (the `Lead_phone_equals_phoneE164` CHECK enforces it),
 * so the `+91` is added here and nowhere else: inlining it at call sites is how
 * you end up with `+91+919...` in production.
 */
export function toFrejunE164(phone: string): string {
  const digits = phone.replace(/[^\d]/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  if (phone.trim().startsWith('+') && digits.length >= 11) return `+${digits}`;
  throw new TelephonyError(
    'PROVIDER_REJECTED',
    `Not a dialable Indian number: length ${digits.length}`,
  );
}

/**
 * FreJun is not consistent about how it spells a number: `call-to-voip` accepts
 * `+918645625049`, `918645625049` and `8645625049`, and the webhook echoes back
 * whatever the dashboard holds. The organisation is found by comparing this
 * value to `Organization.telephonyDid`, which is stored canonically, so the
 * payload is normalised before the lookup. A value that is not a phone number
 * at all (a virtual-number id, say) is compared as it arrived.
 */
export function normaliseWebhookNumber(raw: string | null): string | null {
  if (raw === null) return null;
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length < 10) return raw.trim();
  try {
    return toFrejunE164(raw);
  } catch {
    return raw.trim();
  }
}

const STATUS_RULES: ReadonlyArray<readonly [RegExp, CallStatusName]> = [
  [/user-busy|\bbusy\b/i, 'BUSY'],
  [/not[-_ ]?answer|no[-_ ]?answer|missed/i, 'MISSED'],
  [/answer/i, 'ANSWERED'],
  [/complet|hangup|hang-up|disconnect/i, 'COMPLETED'],
  [/fail|not[-_ ]?initiat|not[-_ ]?avail|not[-_ ]?reach|blocked/i, 'FAILED'],
  [/ring/i, 'RINGING'],
  [/initiat|ongoing|in[-_ ]?progress/i, 'INITIATING'],
];

/** Exported for the test that pins the mapping table. */
export function mapFrejunStatus(raw: string | null | undefined): CallStatusName | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  for (const [pattern, status] of STATUS_RULES) if (pattern.test(raw)) return status;
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

@Injectable()
export class FrejunProvider implements TelephonyProvider {
  private readonly logger = new Logger(FrejunProvider.name);

  private get apiKey(): string {
    const key = process.env['FREJUN_API_KEY'];
    if (typeof key !== 'string' || key.length === 0) {
      throw new TelephonyError('NOT_CONFIGURED', 'FREJUN_API_KEY is unset');
    }
    return key;
  }

  async startCall(input: StartCallInput): Promise<StartCallResult> {
    const body = {
      agent_id: input.agentId,
      dstn_number: input.toE164,
      virtual_number: input.fromDid,
      candidate_name: input.candidateName ?? null,
      // Both ids travel with the call: the webhook echoes transaction_id, and
      // call_id is FreJun's own handle afterwards.
      candidate_id: input.callId,
      transaction_id: input.callId,
    };

    const response = await this.post(`${origin()}${CALL_PLACEMENT_PATH}`, body);
    const data = asRecord(response['data']);
    const providerCallId =
      asString(data['call_id']) ?? asString(response['call_id']) ?? asString(response['data']);
    if (providerCallId === null) {
      // A 2xx with no id is a provider change we must not paper over: without
      // it, webhook correlation falls back to transaction_id only.
      this.logger.warn('FreJun accepted a call without returning a call id');
    }
    return { providerCallId: providerCallId ?? input.callId };
  }

  async fetchRecordingUrl(providerCallId: string): Promise<{ url: string }> {
    // The call-log record carries `recording_url`; there is no per-recording
    // endpoint in the v2 reference. Asking again is the documented recovery
    // when a webhook's URL has expired.
    const url = `${v2('/integrations/calls/')}?call_id=${encodeURIComponent(providerCallId)}`;
    const response = await this.get(url);
    const data = asRecord(response['data']);
    const rows = Array.isArray(data['results']) ? data['results'] : [];
    const first = asRecord(rows[0]);
    const recording = asString(first['recording_url']);
    if (recording === null) {
      throw new TelephonyError('PROVIDER_REJECTED', 'No recording on this call yet', 404);
    }
    return { url: recording };
  }

  parseEvent(raw: unknown): ParsedCallEvent | null {
    const payload = asRecord(raw);
    const eventName = asString(payload['event']);
    if (eventName === null) return null;
    if (!eventName.startsWith('call.')) return null;

    const metadata = asRecord(payload['metadata']);
    const durationMs = typeof payload['duration'] === 'number' ? payload['duration'] : null;
    const callType = asString(payload['call_type'])?.toUpperCase() ?? null;
    const direction =
      callType === 'INBOUND' ? 'INBOUND' : callType === 'OUTBOUND' ? 'OUTBOUND' : null;

    // WHICH NUMBER IS THE CALLER DEPENDS ON THE DIRECTION (2026-12-12).
    //
    // Verified against a real inbound payload:
    //   call_type=inbound, candidate_number=+919****0410 (the customer who
    //   rang us), creator_number=+917****1508 (the agent's own phone, the one
    //   FreJun bridged the call to), virtual_number=+918****5049 (our DID).
    //
    // Reading creator_number as the caller is how a customer calling back
    // matched the AGENT's mobile, found no lead, and vanished. For an outbound
    // call the same fields mean the opposite: the agent created it, and the
    // candidates are the people being dialled.
    const creator = asString(payload['creator_number']);
    const candidate = asString(payload['candidate_number']);
    const virtual = normaliseWebhookNumber(asString(payload['virtual_number']));
    const fromNumber = direction === 'INBOUND' ? (candidate ?? creator) : (virtual ?? creator);
    const toNumber =
      direction === 'INBOUND'
        ? (asString(payload['virtual_number']) ?? creator)
        : (candidate ?? creator);

    return {
      providerCallId: asString(payload['call_id']),
      transactionId: asString(metadata['transaction_id']),
      eventName,
      status: mapFrejunStatus(asString(payload['call_status'])),
      rawStatus: asString(payload['call_status']),
      direction,
      creatorEmail: asString(payload['call_creator']),
      virtualNumber: virtual,
      fromNumber,
      toNumber,
      startedAt: asDate(payload['start_time']),
      answeredAt: asDate(payload['answer_time']),
      endedAt: asDate(payload['end_time']),
      durationSec: durationMs === null ? null : Math.round(durationMs / 1000),
      recordingUrl: asString(payload['recording_url']),
    };
  }

  /**
   * Point the shared seat at a person (T-FREJUN-ROTA, 2026-12-12).
   *
   * PATCH /api/v2/integrations/user/?email=... with BOTH fields every time. The
   * seat is one account, so "whose phone" and "phone or browser" are one
   * decision: sending the number alone leaves the browser taking the agent leg,
   * and sending the flag alone rings whatever number was set by hand last.
   *
   * `status` (ONLINE/AWAY) is deliberately not touched. It governs whether the
   * account receives calls at all, and handing the rota over is not a logout.
   */
  async updateSeat(target: SeatTarget): Promise<void> {
    const url = `${v2('/integrations/user/')}?email=${encodeURIComponent(target.email)}`;
    await this.send(url, {
      method: 'PATCH',
      body: JSON.stringify({ number: target.number, browser_calls: target.browserCalls }),
    });
  }

  /**
   * The seat's `user_id`, resolved from its email (2026-12-14).
   *
   * VERIFIED AGAINST THE LIVE ACCOUNT: GET /api/v2/integrations/users/?email=
   * with the Api-Key header returns { data: [ { user_id, first_name,
   * last_name, email, phone } ] }; the same path under /api/v1/ answers 500
   * "Something went wrong", so the version matters. `user_id` is the value a
   * placement sends as `agent_id`, and the vendor's dashboard never shows it -
   * which is exactly why this lookup exists.
   *
   * The exact email is matched again here, case-insensitively: `email` is a
   * filter on the vendor side, not a promise that only one user comes back.
   */
  async findUserByEmail(email: string): Promise<SeatUser | null> {
    const url = `${v2('/integrations/users/')}?email=${encodeURIComponent(email)}`;
    const response = await this.get(url);
    // The live payload is { success, message, data: [ user, ... ] }; the nested
    // form is accepted too because the v2 reference documents `data.results` for
    // its other list endpoints and a future change there must not look like
    // "no such user".
    const direct = response['data'];
    const nested = asRecord(direct)['data'] ?? asRecord(direct)['results'];
    const rows = Array.isArray(direct) ? direct : Array.isArray(nested) ? nested : [];
    const wanted = email.trim().toLowerCase();
    for (const row of rows) {
      const user = asRecord(row);
      const found = asString(user['email']);
      if (found === null || found.toLowerCase() !== wanted) continue;
      const userId = asString(user['user_id']);
      if (userId === null) continue;
      const first = asString(user['first_name']) ?? '';
      const last = asString(user['last_name']) ?? '';
      const name = `${first} ${last}`.trim();
      return {
        userId,
        name: name.length > 0 ? name : found,
        email: found,
        phone: asString(user['phone']),
      };
    }
    return null;
  }

  private async post(url: string, body: unknown): Promise<Record<string, unknown>> {
    return this.send(url, { method: 'POST', body: JSON.stringify(body) });
  }

  private async get(url: string): Promise<Record<string, unknown>> {
    return this.send(url, { method: 'GET' });
  }

  private async send(
    url: string,
    init: { method: string; body?: string },
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(url, {
        method: init.method,
        body: init.body,
        signal: controller.signal,
        headers: {
          Authorization: `Api-Key ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new TelephonyError('TIMEOUT', `FreJun did not answer within ${TIMEOUT_MS}ms`);
      }
      throw new TelephonyError('PROVIDER_UNAVAILABLE', `FreJun request failed: ${String(error)}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const payload = asRecord(parsed);

    if (response.ok) return payload;

    const message = asString(payload['message']) ?? text.slice(0, 300);
    this.logger.warn(`FreJun ${init.method} ${url} -> ${response.status}: ${message}`);
    if (response.status === 401 || response.status === 403) {
      throw new TelephonyError(
        'PROVIDER_AUTH',
        'FreJun rejected the API key',
        response.status,
        message,
      );
    }
    if (response.status === 429) {
      throw new TelephonyError(
        'PROVIDER_RATE_LIMIT',
        'FreJun rate limit',
        response.status,
        message,
      );
    }
    if (response.status >= 500) {
      throw new TelephonyError(
        'PROVIDER_UNAVAILABLE',
        'FreJun is unavailable',
        response.status,
        message,
      );
    }
    throw new TelephonyError(
      'PROVIDER_REJECTED',
      message || 'FreJun rejected the request',
      response.status,
      message,
    );
  }
}
