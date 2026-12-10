// T-SSE-ORIGIN (2026-12-10): the origin gate on the SSE proxy.
//
// This is the check that was silently refusing every production browser stream
// (403 "Origin not allowed") because the allowlist defaulted to localhost and no
// deployment ever set ALLOWED_SSE_ORIGINS. The tests below pin the fix from both
// sides: same-origin must pass without any configuration, and a foreign origin
// must still be refused.
import { afterEach, describe, expect, it } from 'vitest';

import { isAllowedSseOrigin, requestOrigin } from './sse-origin';

function headersOf(init: Record<string, string>): Headers {
  return new Headers(init);
}

const saved = process.env.ALLOWED_SSE_ORIGINS;

afterEach(() => {
  if (saved === undefined) delete process.env.ALLOWED_SSE_ORIGINS;
  else process.env.ALLOWED_SSE_ORIGINS = saved;
});

describe('requestOrigin', () => {
  it('builds the origin from Host and the forwarded protocol', () => {
    expect(
      requestOrigin(headersOf({ host: 'crm.shadhilbuilders.in', 'x-forwarded-proto': 'https' })),
    ).toBe('https://crm.shadhilbuilders.in');
  });

  it('takes the first protocol when a proxy appends a list', () => {
    expect(
      requestOrigin(headersOf({ host: 'crm.example.com', 'x-forwarded-proto': 'https, http' })),
    ).toBe('https://crm.example.com');
  });

  it('assumes https when the protocol header is absent', () => {
    expect(requestOrigin(headersOf({ host: 'crm.example.com' }))).toBe('https://crm.example.com');
  });

  it('returns null without a Host header', () => {
    expect(requestOrigin(headersOf({}))).toBeNull();
  });
});

describe('isAllowedSseOrigin', () => {
  it('allows a same-origin request with no ALLOWED_SSE_ORIGINS configured', () => {
    // The production case: nothing set, a real browser on the real host.
    delete process.env.ALLOWED_SSE_ORIGINS;
    expect(
      isAllowedSseOrigin(
        headersOf({
          host: 'crm.shadhilbuilders.in',
          'x-forwarded-proto': 'https',
          origin: 'https://crm.shadhilbuilders.in',
        }),
      ),
    ).toBe(true);
  });

  it('refuses a foreign origin even when the host is ours', () => {
    delete process.env.ALLOWED_SSE_ORIGINS;
    expect(
      isAllowedSseOrigin(
        headersOf({ host: 'crm.shadhilbuilders.in', origin: 'https://evil.example' }),
      ),
    ).toBe(false);
  });

  it('allows the configured cross-origin clients (the Expo app)', () => {
    process.env.ALLOWED_SSE_ORIGINS = 'https://app.shadhilbuilders.in';
    expect(
      isAllowedSseOrigin(
        headersOf({ host: 'crm.shadhilbuilders.in', origin: 'https://app.shadhilbuilders.in' }),
      ),
    ).toBe(true);
  });

  it('keeps the localhost dev defaults working', () => {
    delete process.env.ALLOWED_SSE_ORIGINS;
    expect(
      isAllowedSseOrigin(headersOf({ host: 'localhost:3000', origin: 'http://localhost:8081' })),
    ).toBe(true);
  });

  it('allows a request with no Origin at all (curl, server-to-server)', () => {
    expect(isAllowedSseOrigin(headersOf({ host: 'crm.shadhilbuilders.in' }))).toBe(true);
  });

  it('refuses an origin that matches neither the host nor the list', () => {
    process.env.ALLOWED_SSE_ORIGINS = 'https://app.shadhilbuilders.in';
    expect(
      isAllowedSseOrigin(
        headersOf({ host: 'crm.shadhilbuilders.in', origin: 'http://192.168.1.9:3000' }),
      ),
    ).toBe(false);
  });
});
