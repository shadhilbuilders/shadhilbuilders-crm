import { afterEach, describe, expect, it, vi } from 'vitest';

import { mapFrejunStatus, toFrejunE164 } from './frejun.provider';
import { FrejunProvider } from './frejun.provider';

// Pure-function tests: no network, no env beyond what each case sets. The
// payloads below are the shapes FreJun documents for `call.status` and
// `call.recording`, which is what the parser will see in production.

describe('toFrejunE164', () => {
  it('adds +91 to a bare 10-digit number', () => {
    expect(toFrejunE164('9876543210')).toBe('+919876543210');
  });

  it('accepts 12 digits that already carry the country code', () => {
    expect(toFrejunE164('919876543210')).toBe('+919876543210');
  });

  it('leaves an already-E.164 number alone', () => {
    expect(toFrejunE164('+919876543210')).toBe('+919876543210');
  });

  it('refuses a number that cannot be dialled', () => {
    expect(() => toFrejunE164('12345')).toThrow(/Not a dialable/);
  });
});

describe('mapFrejunStatus', () => {
  // The docs list the call-log statuses but not the exact webhook strings, so
  // this table is the contract: recognisable synonyms map, everything else is
  // null (stored raw, never thrown).
  it.each([
    ['answered', 'ANSWERED'],
    ['Call completed', 'COMPLETED'],
    ['user-busy', 'BUSY'],
    ['not-answered', 'MISSED'],
    ['user-not-answered', 'MISSED'],
    ['call-initiating...', 'INITIATING'],
    ['user-not-available', 'FAILED'],
  ])('maps %s to %s', (raw, expected) => {
    expect(mapFrejunStatus(raw)).toBe(expected);
  });

  it('returns null for an unknown or empty status', () => {
    expect(mapFrejunStatus('something-new')).toBeNull();
    expect(mapFrejunStatus(null)).toBeNull();
  });
});

describe('FrejunProvider.parseEvent', () => {
  const provider = new FrejunProvider();

  it('parses a call.status payload into our vocabulary', () => {
    const parsed = provider.parseEvent({
      event: 'call.status',
      call_id: 'cs_01H',
      call_status: 'Call completed',
      call_type: 'outbound',
      call_creator: 'agent@example.com',
      candidate_number: '+919876543210',
      virtual_number: '+918645625049',
      start_time: '2026-12-11T10:00:00.000000+05:30',
      answer_time: '2026-12-11T10:00:10.000000+05:30',
      end_time: '2026-12-11T10:02:10.000000+05:30',
      duration: 120000,
      metadata: { transaction_id: 'our-call-id', job_id: null, reference_id: null },
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.providerCallId).toBe('cs_01H');
    expect(parsed!.transactionId).toBe('our-call-id');
    expect(parsed!.status).toBe('COMPLETED');
    expect(parsed!.rawStatus).toBe('Call completed');
    expect(parsed!.direction).toBe('OUTBOUND');
    expect(parsed!.creatorEmail).toBe('agent@example.com');
    expect(parsed!.virtualNumber).toBe('+918645625049');
    // 120000ms must become 120 seconds, not 120000.
    expect(parsed!.durationSec).toBe(120);
    expect(parsed!.answeredAt).toBeInstanceOf(Date);
  });

  it('survives a status event that omits the optional fields', () => {
    const parsed = provider.parseEvent({
      event: 'call.status',
      call_id: 'cs_01H',
      call_status: 'call-initiating',
      call_type: 'outbound',
      metadata: {},
    });
    expect(parsed!.endedAt).toBeNull();
    expect(parsed!.durationSec).toBeNull();
    expect(parsed!.answeredAt).toBeNull();
  });

  it('parses a call.recording payload and carries the URL', () => {
    const parsed = provider.parseEvent({
      event: 'call.recording',
      call_id: 'cs_01H',
      recording_url: 'https://files.frejun.com/rec/abc.mp3',
      call_type: 'outbound',
      virtual_number: '+918645625049',
      metadata: { transaction_id: 'our-call-id' },
    });
    expect(parsed!.recordingUrl).toBe('https://files.frejun.com/rec/abc.mp3');
    expect(parsed!.status).toBeNull();
  });

  it('normalises the virtual number however FreJun spells it', () => {
    const spellings = [
      '+918645625049',
      '918645625049',
      '8645625049',
      '+91 86456 25049',
      ' +918645625049 ',
    ];
    const seen = spellings.map(
      (virtual_number) =>
        provider.parseEvent({ event: 'call.status', virtual_number })?.virtualNumber,
    );
    expect(new Set(seen)).toEqual(new Set(['+918645625049']));
  });

  it('leaves a value that is not a phone number alone', () => {
    const parsed = provider.parseEvent({ event: 'call.status', virtual_number: 'e4bLkzX' });
    expect(parsed?.virtualNumber).toBe('e4bLkzX');
    expect(provider.parseEvent({ event: 'call.status' })?.virtualNumber).toBeNull();
  });

  it('names the CALLER as the from-number on an inbound call, not the agent', () => {
    // The exact shape of the first real inbound call. candidate_number is the
    // customer who rang us; creator_number is the agent's own mobile, the phone
    // FreJun bridged to. Reading creator_number as the caller is how that
    // customer matched the agent's number, found no lead and vanished.
    const parsed = provider.parseEvent({
      event: 'call.status',
      call_id: 'Xw06A6w',
      call_status: 'Inbound call initiated',
      call_type: 'inbound',
      candidate_number: '+919876500410',
      creator_number: '+919876501508',
      virtual_number: '+918645625049',
      metadata: {},
    });

    expect(parsed!.direction).toBe('INBOUND');
    expect(parsed!.fromNumber).toBe('+919876500410');
    expect(parsed!.toNumber).toBe('+918645625049');
  });

  it('keeps the outbound reading: the dialled customer is the to-number', () => {
    const parsed = provider.parseEvent({
      event: 'call.status',
      call_id: 'cs_out',
      call_status: 'Call completed',
      call_type: 'outbound',
      candidate_number: '+919876500410',
      creator_number: '+919876501508',
      virtual_number: '+918645625049',
      metadata: {},
    });

    expect(parsed!.direction).toBe('OUTBOUND');
    expect(parsed!.fromNumber).toBe('+918645625049');
    expect(parsed!.toNumber).toBe('+919876500410');
  });

  it('ignores anything that is not a call event', () => {
    expect(provider.parseEvent({ event: 'contact.updated' })).toBeNull();
    expect(provider.parseEvent({})).toBeNull();
    expect(provider.parseEvent(null)).toBeNull();
  });
});

/**
 * T-FREJUN-ROTA (2026-12-12): the shared seat is moved with a PATCH that must
 * carry BOTH the number and the browser flag, and its refusal must keep the
 * vendor's own sentence - that sentence is the only thing that explains why an
 * admin's rota change did not take.
 */
describe('FrejunProvider.updateSeat', () => {
  function withFetch(responder: (url: string, init: RequestInit) => Response): {
    calls: Array<{ url: string; init: RequestInit }>;
  } {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubEnv('FREJUN_API_KEY', 'test-key');
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return responder(url, init);
    });
    return { calls };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('patches the user by email with the number and browser flag together', async () => {
    const { calls } = withFetch(
      () =>
        new Response(JSON.stringify({ success: true, data: { user_id: '50aVB9g' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    await new FrejunProvider().updateSeat({
      email: 'contact@shadhilbuilders.in',
      number: '+919445321010',
      browserCalls: false,
    });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.init.method).toBe('PATCH');
    expect(call.url).toContain('/api/v2/integrations/user/');
    expect(call.url).toContain('email=contact%40shadhilbuilders.in');
    expect(JSON.parse(String(call.init.body))).toEqual({
      number: '+919445321010',
      // Never omitted: a bare number change leaves the browser taking the leg.
      browser_calls: false,
    });
  });

  it('surfaces the vendor message when it refuses', async () => {
    withFetch(
      () =>
        new Response(JSON.stringify({ message: 'This number is on a DNC list' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    await expect(
      new FrejunProvider().updateSeat({
        email: 'contact@shadhilbuilders.in',
        number: '+919445321010',
        browserCalls: false,
      }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_REJECTED',
      providerMessage: 'This number is on a DNC list',
    });
  });
});

describe('FrejunProvider.findUserByEmail', () => {
  // The payload below is copied from a LIVE response on 2026-12-14 (with the
  // phone masked): GET /api/v2/integrations/users/?email= answers with
  // { success, message, data: [ … ] } and the id lives in `user_id`. The same
  // path under /api/v1/ answers 500 "Something went wrong", so both the version
  // and the shape are pinned here.
  const livePayload = {
    success: true,
    message: 'Successfully retrieved users for organization',
    data: [
      {
        first_name: 'Shadhil',
        last_name: 'Builders',
        email: 'contact@shadhilbuilders.in',
        is_active: true,
        virtual_numbers: [{ id: 62214, number: '8645625049', default_calling_number: true }],
        date_joined: '2026-12-10T20:38:47.474474',
        roles: ['Owner'],
        user_id: '50aVB9g',
        phone: '+917****7877',
        status: 'ONLINE',
      },
    ],
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('reads user_id out of the live v2 users payload', async () => {
    const calls: string[] = [];
    vi.stubEnv('FREJUN_API_KEY', 'test-key');
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(livePayload), { status: 200 });
    });

    await expect(
      new FrejunProvider().findUserByEmail('contact@shadhilbuilders.in'),
    ).resolves.toEqual({
      userId: '50aVB9g',
      name: 'Shadhil Builders',
      email: 'contact@shadhilbuilders.in',
      phone: '+917****7877',
    });
    expect(calls[0]).toContain('/api/v2/integrations/users/');
    expect(calls[0]).toContain('email=contact%40shadhilbuilders.in');
  });

  it('matches the email case-insensitively, since the filter is the vendor’s', async () => {
    vi.stubEnv('FREJUN_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify(livePayload), {
          status: 200,
        }),
    );

    await expect(
      new FrejunProvider().findUserByEmail('CONTACT@shadhilbuilders.in'),
    ).resolves.toMatchObject({ userId: '50aVB9g' });
  });

  it('returns null when the vendor answers with a different account', async () => {
    vi.stubEnv('FREJUN_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify(livePayload), {
          status: 200,
        }),
    );

    await expect(new FrejunProvider().findUserByEmail('nobody@example.in')).resolves.toBeNull();
  });
});
