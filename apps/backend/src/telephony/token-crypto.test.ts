import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  TokenCryptoError,
  decryptToken,
  encryptToken,
  tokenCryptoReady,
  tokensEqual,
} from './token-crypto';

/**
 * Value: protects=a refresh token stored in Postgres is unreadable without the
 * key, and a tampered envelope is refused instead of decrypted into garbage;
 * fails_when=the GCM tag check, the key-length check, or the empty-key guard is
 * removed, or a plaintext fallback sneaks in;
 * why_new=first crypto in this repo, and the credential table depends on it;
 * seam=none; no_claim=key rotation and at-rest protection of the DB itself.
 */
describe('token crypto', () => {
  const KEY = randomBytes(32).toString('base64');
  const original = process.env.FREJUN_TOKEN_KEY;

  beforeEach(() => {
    process.env.FREJUN_TOKEN_KEY = KEY;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.FREJUN_TOKEN_KEY;
    else process.env.FREJUN_TOKEN_KEY = original;
  });

  it('round-trips a refresh token', () => {
    const token = 'fj_refresh_0123456789abcdef';
    const sealed = encryptToken(token);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain(token);
    expect(decryptToken(sealed)).toBe(token);
  });

  it('never produces the same ciphertext twice for the same input', () => {
    // A fresh IV per call. Equal ciphertexts would leak that two users hold the
    // same token.
    const a = encryptToken('same-input');
    const b = encryptToken('same-input');
    expect(a).not.toBe(b);
    expect(decryptToken(a)).toBe('same-input');
    expect(decryptToken(b)).toBe('same-input');
  });

  it('refuses a tampered envelope instead of returning garbage', () => {
    const sealed = encryptToken('top-secret');
    const parts = sealed.split(':');
    const ct = Buffer.from(parts[3]!, 'base64url');
    ct[0] = ct[0]! ^ 0xff; // flip one byte of ciphertext
    const tampered = [parts[0], parts[1], parts[2], ct.toString('base64url')].join(':');
    expect(() => decryptToken(tampered)).toThrow(TokenCryptoError);
  });

  it('refuses a row encrypted under a different key', () => {
    const sealed = encryptToken('from-another-key');
    process.env.FREJUN_TOKEN_KEY = randomBytes(32).toString('base64');
    expect(() => decryptToken(sealed)).toThrow(/failed authentication/);
  });

  it('fails closed when no key is configured', () => {
    delete process.env.FREJUN_TOKEN_KEY;
    expect(tokenCryptoReady()).toBe(false);
    expect(() => encryptToken('x')).toThrow(/FREJUN_TOKEN_KEY is not set/);
    // Nothing was written: the caller gets an error, never a plaintext row.
  });

  it('rejects a key of the wrong length', () => {
    process.env.FREJUN_TOKEN_KEY = randomBytes(16).toString('base64');
    expect(tokenCryptoReady()).toBe(false);
    expect(() => encryptToken('x')).toThrow(/must decode to 32 bytes/);
  });

  it('rejects an envelope that is not ours', () => {
    expect(() => decryptToken('plain-text-token')).toThrow(/not a readable token envelope/);
    expect(() => decryptToken('v2:a:b:c')).toThrow(/not a readable token envelope/);
  });

  it('compares token-shaped strings without leaking length', () => {
    expect(tokensEqual('abc', 'abc')).toBe(true);
    expect(tokensEqual('abc', 'abd')).toBe(false);
    expect(tokensEqual('abc', 'abcd')).toBe(false);
  });
});
