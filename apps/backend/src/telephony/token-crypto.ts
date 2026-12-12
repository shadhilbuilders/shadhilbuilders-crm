// AES-256-GCM for the FreJun OAuth tokens.
//
// WHY THIS EXISTS AT ALL: the softphone needs an access token in the browser to
// authorize FreJun's dialer, and it needs a refresh token on the server to mint
// a new one without asking the telecaller to consent again every morning. A
// refresh token is a standing grant on the organisation's telephony account, so
// it does not sit in Postgres as plaintext.
//
// Format: `v1:<iv>:<tag>:<ciphertext>`, each part base64url. The version prefix
// is there so a future key rotation or algorithm change can tell old records
// from new ones instead of guessing.
//
// FAIL CLOSED: with no key, encrypt and decrypt throw. There is no "store it
// anyway" path, because a silent fallback to plaintext is exactly the mistake
// this module exists to prevent.
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12; // GCM's native nonce size.
const KEY_BYTES = 32; // AES-256.
const ENV_KEY = 'FREJUN_TOKEN_KEY';

export class TokenCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenCryptoError';
  }
}

function key(): Buffer {
  const raw = process.env[ENV_KEY];
  if (raw === undefined || raw.trim() === '') {
    throw new TokenCryptoError(
      `${ENV_KEY} is not set; FreJun tokens cannot be stored or read. Generate one with: openssl rand -base64 32`,
    );
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(raw.trim(), 'base64');
  } catch {
    throw new TokenCryptoError(`${ENV_KEY} is not valid base64`);
  }
  if (buf.length !== KEY_BYTES) {
    throw new TokenCryptoError(
      `${ENV_KEY} must decode to ${KEY_BYTES} bytes (got ${buf.length}); generate one with: openssl rand -base64 32`,
    );
  }
  return buf;
}

/** A key is configured and usable. Callers use this to explain a 503 up front. */
export function tokenCryptoReady(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

export function encryptToken(plaintext: string): string {
  if (plaintext === '') throw new TokenCryptoError('refusing to encrypt an empty token');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ct.toString('base64url'),
  ].join(':');
}

export function decryptToken(sealed: string): string {
  const parts = sealed.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new TokenCryptoError('not a readable token envelope');
  }
  const [, ivPart, tagPart, ctPart] = parts as [string, string, string, string];
  const iv = Buffer.from(ivPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');
  const ct = Buffer.from(ctPart, 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== 16 || ct.length === 0) {
    throw new TokenCryptoError('token envelope is malformed');
  }
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    // GCM tag mismatch: wrong key, or the ciphertext was altered. Both mean
    // "do not use this", and the caller turns it into "reconnect FreJun".
    throw new TokenCryptoError('token failed authentication (wrong key or altered ciphertext)');
  }
}

/**
 * Constant-time compare for anything token-shaped that is compared rather than
 * decrypted (e.g. an OAuth `state` nonce).
 */
export function tokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
