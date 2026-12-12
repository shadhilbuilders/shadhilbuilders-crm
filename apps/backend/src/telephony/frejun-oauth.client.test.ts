import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FREJUN_CONSENT_ORIGIN,
  FreJunOAuthClient,
  FreJunOAuthError,
  buildAuthorizeUrl,
} from './frejun-oauth.client';

/**
 * Value: protects=the consent URL carries our client id and a state, and the
 * token exchange sends the client secret as Basic auth exactly as FreJun
 * documents, parsing `expires_in` into a real lifetime;
 * fails_when=the secret stops being base64(client:secret), a missing client id
 * silently builds a URL that consent will reject, or a non-200 is treated as
 * success;
 * why_new=new client, and every softphone session depends on it;
 * seam=fetch is stubbed; no_claim=FreJun accepting the code (live vendor call).
 */
describe('FreJunOAuthClient', () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env.FREJUN_CLIENT_ID = 'client-abc';
    process.env.FREJUN_CLIENT_SECRET = 'secret-xyz';
    delete process.env.FREJUN_OAUTH_BASE;
    delete process.env.FREJUN_REDIRECT_URI;
  });
  afterEach(() => {
    process.env = { ...original };
  });

  it('builds a consent URL that names our client and our redirect', () => {
    const url = new URL(buildAuthorizeUrl('state-123'));
    expect(url.origin).toBe(FREJUN_CONSENT_ORIGIN);
    expect(url.pathname).toBe('/oauth/authorize/');
    expect(url.searchParams.get('client_id')).toBe('client-abc');
    expect(url.searchParams.get('state')).toBe('state-123');
    // The literal URL registered on the FreJun OAuth app. If this changes,
    // consent redirects to a page that does not exist and the user sees a
    // mismatch instead of a window.
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://api.crm.shadhilbuilders.in/api/telephony/oauth/callback',
    );
  });

  it('lets the redirect be overridden for a preview deployment', () => {
    process.env.FREJUN_REDIRECT_URI = 'https://preview.example/api/telephony/oauth/callback';
    const url = new URL(buildAuthorizeUrl('s'));
    expect(url.searchParams.get('redirect_uri')).toContain('preview.example');
  });

  it('refuses to build one with no client id, instead of a URL consent will reject', () => {
    delete process.env.FREJUN_CLIENT_ID;
    expect(() => buildAuthorizeUrl('s')).toThrow(/FREJUN_CLIENT_ID/);
  });

  it('exchanges a code with the secret as Basic auth, never in the query', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 3600,
      }),
    }));
    const client = new FreJunOAuthClient(fetchImpl as unknown as typeof fetch);

    const tokens = await client.exchangeCode('the-code');

    expect(tokens).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresInSec: 3600 });
    const [calledUrl, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toContain('/oauth/token/');
    expect(calledUrl).toContain('code=the-code');
    expect(calledUrl).not.toContain('secret-xyz');
    const auth = (init.headers as Record<string, string>).Authorization;
    expect(auth).toBe(`Bearer ${Buffer.from('client-abc:secret-xyz').toString('base64')}`);
  });

  it('treats a missing expires_in as short-lived rather than eternal', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'at', refresh_token: 'rt' }),
    }));
    const client = new FreJunOAuthClient(fetchImpl as unknown as typeof fetch);
    const tokens = await client.exchangeCode('c');
    // Never "forever": the cost of refreshing early is one request.
    expect(tokens.expiresInSec).toBe(300);
  });

  it('throws a typed error on a vendor rejection', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ success: false, message: 'invalid code' }),
    }));
    const client = new FreJunOAuthClient(fetchImpl as unknown as typeof fetch);
    await expect(client.exchangeCode('bad')).rejects.toThrow(FreJunOAuthError);
    await expect(client.exchangeCode('bad')).rejects.toThrow(/invalid code/);
  });

  it('throws when the account has no client credentials at all', async () => {
    delete process.env.FREJUN_CLIENT_SECRET;
    const client = new FreJunOAuthClient(vi.fn() as unknown as typeof fetch);
    await expect(client.exchangeCode('c')).rejects.toThrow(
      /FREJUN_CLIENT_ID and FREJUN_CLIENT_SECRET/,
    );
  });
});
