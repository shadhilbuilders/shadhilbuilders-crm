import { describe, expect, it } from 'vitest';

import { telephonySettingsError, UpdateOrganizationSettingsSchema } from '../src/organizations';

describe('UpdateOrganizationSettingsSchema', () => {
  it('accepts the bounds and rejects outside them / non-integers / empty', () => {
    const ok = (n: number) =>
      UpdateOrganizationSettingsSchema.safeParse({ visitReminderLeadMinutes: n }).success;
    expect(ok(5)).toBe(true);
    expect(ok(1440)).toBe(true);
    expect(ok(4)).toBe(false);
    expect(ok(1441)).toBe(false);
    expect(ok(30.5)).toBe(false);
    expect(UpdateOrganizationSettingsSchema.safeParse({}).success).toBe(false);
  });
});

describe('telephony settings', () => {
  it('accepts the canonical +91 form and refuses the other spellings', () => {
    const ok = (did: string) =>
      UpdateOrganizationSettingsSchema.safeParse({ telephonyDid: did }).success;
    expect(ok('+918645625049')).toBe(true);
    // FreJun accepts these at its dial endpoint, but the column stores one
    // canonical value or the webhook comparison has nothing to match.
    expect(ok('918645625049')).toBe(false);
    expect(ok('8645625049')).toBe(false);
    expect(ok('+91 86456 25049')).toBe(false);
  });

  it('lets a DID be cleared with null', () => {
    expect(UpdateOrganizationSettingsSchema.safeParse({ telephonyDid: null }).success).toBe(true);
  });

  it('accepts the switch on its own', () => {
    expect(UpdateOrganizationSettingsSchema.safeParse({ telephonyEnabled: true }).success).toBe(
      true,
    );
    expect(UpdateOrganizationSettingsSchema.safeParse({ telephonyEnabled: 'yes' }).success).toBe(
      false,
    );
  });

  it('refuses to switch telephony on without a number', () => {
    expect(telephonySettingsError({ enabled: true, did: '' })).toContain('Add the number');
    expect(telephonySettingsError({ enabled: false, did: '' })).toBeNull();
    expect(telephonySettingsError({ enabled: true, did: '+918645625049' })).toBeNull();
    expect(telephonySettingsError({ enabled: true, did: '8645625049' })).toContain('+91');
  });
});
