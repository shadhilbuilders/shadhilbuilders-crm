import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FreJunOAuthError, type OAuthTokens } from './frejun-oauth.client';
import { encryptToken } from './token-crypto';

// withRlsContext is stubbed: the policy itself is proven against real Postgres
// in frejun-credential.rls.db.test.ts, which is the only place that can tell a
// rejection from a success. Here the subject is the credential lifecycle.
// vi.mock is hoisted above the imports, so the service below is constructed
// against the stub.
const h = vi.hoisted(() => ({ tx: {} as Record<string, unknown> }));

vi.mock('@shadhil/database', () => ({
  withRlsContext: async (_prisma: unknown, _ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn(h.tx),
  rlsContextFrom: () => ({ userId: 'u1', role: 'TELECALLER', organizationId: 'org1' }),
}));

import { FreJunCredentialsService, NeedsReconnectError } from './frejun-credentials.service';

const KEY = randomBytes(32).toString('base64');
const ACTOR = {
  sub: 'u1',
  role: 'TELECALLER',
  organizationId: 'org1',
  email: 'bala@shadhilbuilders.in',
} as never;

const TOKENS: OAuthTokens = {
  accessToken: 'fj_access_secret',
  refreshToken: 'fj_refresh_secret',
  expiresInSec: 3600,
};

function harness(row: Record<string, unknown> | null = null) {
  const upsert = vi.fn(async () => undefined);
  const update = vi.fn(async () => undefined);
  const deleteMany = vi.fn(async () => ({ count: 1 }));
  const findUnique = vi.fn(async () => row);
  const orgFindUnique = vi.fn(async () => ({ telephonyDid: '+918****5049' }));
  h.tx = {
    freJunCredential: { upsert, update, deleteMany, findUnique },
    organization: { findUnique: orgFindUnique },
  };

  const oauth = {
    exchangeCode: vi.fn(async () => TOKENS),
    refresh: vi.fn(async () => TOKENS),
  };
  const service = new FreJunCredentialsService({ $client: {} } as never, oauth);
  return { service, oauth, upsert, update, deleteMany, findUnique, orgFindUnique };
}

/**
 * Value: protects=a consenting user's tokens are stored as ciphertext, the
 * session hands the browser a live access token, and an unrenewable grant
 * becomes NEEDS_RECONNECT instead of a softphone that looks connected and is not;
 * fails_when=a token is written in plaintext, the refresh path is skipped near
 * expiry, a refused refresh is swallowed, or a wrong key becomes a 500;
 * why_new=new service, and the credential table is inert without it;
 * seam=none; no_claim=the vendor accepting a code or a refresh (fetch stubbed),
 * and the policy itself (live-DB suite).
 */
describe('FreJunCredentialsService', () => {
  const original = process.env.FREJUN_TOKEN_KEY;

  beforeEach(() => {
    process.env.FREJUN_TOKEN_KEY = KEY;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.FREJUN_TOKEN_KEY;
    else process.env.FREJUN_TOKEN_KEY = original;
  });

  const encrypt = (plaintext: string) => encryptToken(plaintext);

  it('stores ciphertext, never the token itself', async () => {
    const { service, upsert } = harness();
    const result = await service.connect(ACTOR, 'code-123', 'contact@shadhilbuilders.in');

    expect(result.frejunEmail).toBe('contact@shadhilbuilders.in');
    const call = (upsert.mock.calls[0] as unknown[])[0] as {
      create: Record<string, string>;
    };
    const written = JSON.stringify(call);
    expect(written).not.toContain(TOKENS.accessToken);
    expect(written).not.toContain(TOKENS.refreshToken);
    expect(call.create.accessTokenEnc?.startsWith('v1:')).toBe(true);
    expect(call.create.refreshTokenEnc?.startsWith('v1:')).toBe(true);
  });

  it('writes nothing at all when the key is missing', async () => {
    delete process.env.FREJUN_TOKEN_KEY;
    const { service, upsert } = harness();
    await expect(service.connect(ACTOR, 'code-123', 'contact@shadhilbuilders.in')).rejects.toThrow(
      /FREJUN_TOKEN_KEY/,
    );
    // Fail closed: no row, and no fallback to plaintext.
    expect(upsert).not.toHaveBeenCalled();
  });

  it('hands out a live token without refreshing when it is fresh', async () => {
    const { service, oauth } = harness({
      frejunEmail: 'contact@shadhilbuilders.in',
      accessTokenEnc: encrypt('live-token'),
      refreshTokenEnc: encrypt('refresh-token'),
      accessExpiresAt: new Date(Date.now() + 30 * 60_000),
    });

    const session = await service.session(ACTOR);
    expect(session.accessToken).toBe('live-token');
    // The DID is read from the organisation, never from the browser.
    expect(session.virtualNumber).toBe('+918****5049');
    expect(oauth.refresh).not.toHaveBeenCalled();
  });

  it('refuses a session when the office has no number to dial from', async () => {
    const { service, orgFindUnique } = harness({
      frejunEmail: 'contact@shadhilbuilders.in',
      accessTokenEnc: encrypt('live-token'),
      refreshTokenEnc: encrypt('refresh-token'),
      accessExpiresAt: new Date(Date.now() + 30 * 60_000),
    });
    orgFindUnique.mockResolvedValueOnce({ telephonyDid: null } as never);

    await expect(service.session(ACTOR)).rejects.toBeInstanceOf(NeedsReconnectError);
  });

  it('refreshes a token that is about to expire, and re-encrypts both', async () => {
    const { service, oauth, update } = harness({
      frejunEmail: 'contact@shadhilbuilders.in',
      accessTokenEnc: encrypt('dying-token'),
      refreshTokenEnc: encrypt('old-refresh'),
      // Inside the 60s skew: the iframe must never authorize with this.
      accessExpiresAt: new Date(Date.now() + 10_000),
    });

    const session = await service.session(ACTOR);
    expect(oauth.refresh).toHaveBeenCalledWith('old-refresh');
    expect(session.accessToken).toBe(TOKENS.accessToken);

    const call = (update.mock.calls[0] as unknown[])[0] as { data: Record<string, string> };
    expect(call.data.accessTokenEnc?.startsWith('v1:')).toBe(true);
    expect(JSON.stringify(call)).not.toContain(TOKENS.accessToken);
  });

  it('says reconnect when there is no grant at all', async () => {
    const { service } = harness(null);
    await expect(service.session(ACTOR)).rejects.toBeInstanceOf(NeedsReconnectError);
  });

  it('says reconnect when the refresh is refused, instead of retrying forever', async () => {
    const { service, oauth } = harness({
      frejunEmail: 'contact@shadhilbuilders.in',
      accessTokenEnc: encrypt('dying'),
      refreshTokenEnc: encrypt('revoked'),
      accessExpiresAt: new Date(Date.now() - 1000),
    });
    oauth.refresh.mockRejectedValueOnce(new FreJunOAuthError('invalid grant', 401));

    await expect(service.session(ACTOR)).rejects.toBeInstanceOf(NeedsReconnectError);
  });

  it('says reconnect when the row cannot be decrypted under this key', async () => {
    const sealed = encrypt('sealed-under-another-key');
    process.env.FREJUN_TOKEN_KEY = randomBytes(32).toString('base64');
    const { service } = harness({
      frejunEmail: 'contact@shadhilbuilders.in',
      accessTokenEnc: sealed,
      refreshTokenEnc: sealed,
      accessExpiresAt: new Date(Date.now() + 30 * 60_000),
    });

    await expect(service.session(ACTOR)).rejects.toBeInstanceOf(NeedsReconnectError);
  });

  it('answers "not configured" instead of failing when the key is missing', async () => {
    delete process.env.FREJUN_TOKEN_KEY;
    const { service } = harness(null);
    // The page asks on every load. This must be a 200 with a reason, or every
    // visitor gets an error in their console for an operator's missing key.
    const state = await service.sessionState(ACTOR);
    expect(state).toMatchObject({ connected: false, reason: 'NOT_CONFIGURED' });
  });

  it('answers "reconnect" for a user with no grant, not an exception', async () => {
    const { service } = harness(null);
    const state = await service.sessionState(ACTOR);
    expect(state).toMatchObject({ connected: false, reason: 'RECONNECT_REQUIRED' });
  });

  it('returns the session inline when the user is connected', async () => {
    const { service } = harness({
      frejunEmail: 'contact@shadhilbuilders.in',
      accessTokenEnc: encrypt('live-token'),
      refreshTokenEnc: encrypt('refresh-token'),
      accessExpiresAt: new Date(Date.now() + 30 * 60_000),
    });
    const state = await service.sessionState(ACTOR);
    expect(state.connected).toBe(true);
    if (state.connected) {
      expect(state.accessToken).toBe('live-token');
      expect(state.virtualNumber).toBe('+918****5049');
    }
  });

  it('deletes the row on disconnect rather than blanking the tokens', async () => {
    const { service, deleteMany } = harness();
    await service.disconnect(ACTOR);
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });

  it('turns a rejected consent code into a reconnect, not a 500', async () => {
    const { service, oauth, upsert } = harness();
    oauth.exchangeCode.mockRejectedValueOnce(new FreJunOAuthError('code expired', 400));

    await expect(
      service.connect(ACTOR, 'stale', 'contact@shadhilbuilders.in'),
    ).rejects.toBeInstanceOf(NeedsReconnectError);
    expect(upsert).not.toHaveBeenCalled();
  });
});
