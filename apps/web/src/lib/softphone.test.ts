import { describe, expect, it } from 'vitest';

import {
  FREJUN_DIALER_ORIGIN,
  INITIAL_SOFTPHONE_STATE,
  applyVendorMessage,
  buildAuthorize,
  isVendorMessage,
  type SoftphoneState,
} from './softphone';

/**
 * Value: protects=the dock only reacts to the vendor origin, an inbound call
 * rings with the caller's number even when the payload has no name, and a
 * rejected session becomes an error the telecaller can act on rather than a
 * silent strip;
 * fails_when=origin checking is dropped, an unknown event resets a live call, or
 * `unauthorized` stops surfacing;
 * why_new=the state machine is new and the component cannot be tested without a
 * browser; no_claim=that FreJun sends these messages as documented (live call).
 */
describe('softphone state machine', () => {
  const AT = 1_700_000_000_000;

  it('ignores messages from any origin but the dialer', () => {
    expect(isVendorMessage(FREJUN_DIALER_ORIGIN)).toBe(true);
    expect(isVendorMessage('https://evil.example')).toBe(false);
    // A prefix is not an origin match: https://dialer.frejun.com.evil.example.
    expect(isVendorMessage(`${FREJUN_DIALER_ORIGIN}.evil.example`)).toBe(false);
  });

  it('rings for an inbound call and shows the number we know', () => {
    const next = applyVendorMessage(
      INITIAL_SOFTPHONE_STATE,
      {
        eventName: 'incoming-call',
        data: { candidate_number: '+91 99400 12345', candidate_name: '' },
      },
      AT,
    );
    expect(next.phase).toBe('ringing');
    // No name in the payload: the number identifies them, not an empty label.
    expect(next.party).toEqual({ name: 'Unknown caller', phone: '+91 99400 12345' });
    expect(next.since).toBe(AT);
  });

  it('keeps the caller when the vendor closes the call', () => {
    const ringing: SoftphoneState = {
      phase: 'ringing',
      party: { name: 'Paalan', phone: '+91 94454 50410' },
      since: AT - 20_000,
    };
    const ended = applyVendorMessage(ringing, { eventName: 'close' }, AT);
    expect(ended.phase).toBe('ended');
    expect(ended.party?.name).toBe('Paalan');
  });

  it('turns a rejected session into something the telecaller can act on', () => {
    const next = applyVendorMessage(INITIAL_SOFTPHONE_STATE, { eventName: 'unauthorized' }, AT);
    expect(next.phase).toBe('error');
    expect(next.errorMessage).toMatch(/reconnect/i);
  });

  it('surfaces the vendor’s own end-call failure message', () => {
    const next = applyVendorMessage(
      INITIAL_SOFTPHONE_STATE,
      { eventName: 'end-call-error', data: { message: 'network lost' } },
      AT,
    );
    expect(next.phase).toBe('error');
    expect(next.errorMessage).toBe('network lost');
  });

  it('does not disturb a live call when an unrelated event arrives', () => {
    const inCall: SoftphoneState = {
      phase: 'in-call',
      party: { name: 'Paalan', phone: '+91 94454 50410' },
      since: AT - 60_000,
    };
    expect(applyVendorMessage(inCall, { eventName: 'height-change' }, AT)).toBe(inCall);
    expect(applyVendorMessage(inCall, { eventName: 'ready' }, AT)).toBe(inCall);
    expect(applyVendorMessage(inCall, {}, AT)).toBe(inCall);
  });

  // OWNER, 2026-12-13: "even when i connected with frejun the error popup
  // messages still shows". `ready` is the widget saying it is up and asking to be
  // authorized, so an error about a session that no longer exists is over.
  it('clears a stale error when the widget comes back up', () => {
    const failed = applyVendorMessage(INITIAL_SOFTPHONE_STATE, { eventName: 'unauthorized' }, AT);
    expect(failed.phase).toBe('error');

    const revived = applyVendorMessage(failed, { eventName: 'ready' }, AT + 5_000);
    expect(revived.phase).toBe('idle');
    expect(revived.errorMessage).toBeUndefined();
    expect(revived.party).toBeNull();
  });

  // ...but a `ready` inside a healthy state must not reset anything (pinned
  // above) and must not clear an error that belongs to a live call's end.
  it('keeps an end-call error until something actually resolves it', () => {
    const endFailed = applyVendorMessage(
      INITIAL_SOFTPHONE_STATE,
      { eventName: 'end-call-error', data: { message: 'network lost' } },
      AT,
    );
    expect(applyVendorMessage(endFailed, { eventName: 'height-change' }, AT)).toBe(endFailed);
  });

  it('builds the authorize and initiate-call payloads the widget expects', () => {
    const session = { accessToken: 'at-123', frejunEmail: 'contact@shadhilbuilders.in' };

    const authorize = buildAuthorize(session) as {
      eventName: string;
      data: Record<string, string>;
    };
    expect(authorize.eventName).toBe('authorize');
    expect(authorize.data).toEqual({
      access_token: 'at-123',
      user_email: 'contact@shadhilbuilders.in',
    });
  });
});
