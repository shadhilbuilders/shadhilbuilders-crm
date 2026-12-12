import { describe, expect, it } from 'vitest';

import { FREJUN_DIALER_ORIGIN, SECURITY_HEADERS } from './security-headers';

/**
 * These assert the header STRING, not the browser's behaviour: vitest cannot
 * run Chromium's permission engine. What they catch is the regression that
 * matters, someone tidying the allowlist back to `microphone=(self)` or `()`
 * and leaving the softphone dock mute with no error anywhere.
 *
 * Value: protects=the Permissions-Policy names the FreJun dialer origin so the
 * dock's iframe can capture a microphone; fails_when=the microphone allowlist
 * loses that origin, or reverts to the empty list that denies our own origin;
 * why_new=nothing else in the repo reads these headers at all;
 * seam=none; no_claim=Chromium enforcement of the policy (string only).
 */
describe('security headers', () => {
  const header = (key: string) => SECURITY_HEADERS.find((h) => h.key === key)?.value;

  it('lets the FreJun dialer iframe use the microphone', () => {
    const policy = header('Permissions-Policy') ?? '';
    expect(policy).toContain('microphone=(self');
    // The exact origin, not a wildcard: any other framed site stays muted.
    expect(policy).toContain(`"${FREJUN_DIALER_ORIGIN}"`);
  });

  it('still allows the site recorder on our own origin', () => {
    // The recorder calls getUserMedia from this origin. An empty allowlist
    // (`microphone=()`) denies it here too, and Safari and Firefox enforce it.
    const policy = header('Permissions-Policy') ?? '';
    expect(policy).toMatch(/microphone=\(self\b/);
    expect(policy).not.toContain('microphone=()');
    expect(policy).toMatch(/camera=\(self\b/);
  });

  it('does not grant the microphone to every origin', () => {
    const policy = header('Permissions-Policy') ?? '';
    expect(policy).not.toContain('microphone=*');
    // Only the one vendor origin is named.
    expect(policy.match(/"/g)?.length).toBe(2);
  });

  it('keeps the framing and sniffing posture unchanged', () => {
    expect(header('X-Frame-Options')).toBe('DENY');
    expect(header('X-Content-Type-Options')).toBe('nosniff');
    expect(header('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });
});
