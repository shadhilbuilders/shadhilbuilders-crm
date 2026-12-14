// The shared seat's vendor directory read (2026-12-14).
//
// Reported: "for agent id, i didn't find the user_id in frejun official
// dashboard". The dashboard genuinely does not show it, so this lookup is the
// only way an admin can fill the field at all - which makes its failure modes
// worth pinning: who may ask, what "no such email" says, and that a vendor error
// reaches the admin as a sentence rather than a 500.
import { ForbiddenException } from '@nestjs/common';
import type { JwtPayload } from '@shadhil/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FrejunSeatLookupService } from './frejun-seat-lookup.service';
import type { TelephonyProvider } from './telephony.provider';

function actor(role: JwtPayload['role']): JwtPayload {
  return {
    sub: 'user-1',
    role,
    organizationId: 'org-1',
    email: 'admin@example.in',
  } as JwtPayload;
}

function build(findUserByEmail?: (email: string) => Promise<unknown>) {
  const provider = {
    startCall: vi.fn(),
    fetchRecordingUrl: vi.fn(),
    parseEvent: vi.fn(),
    ...(findUserByEmail === undefined ? {} : { findUserByEmail }),
  } as unknown as TelephonyProvider;
  return new FrejunSeatLookupService(provider);
}

describe('FrejunSeatLookupService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the vendor user id for the admin editing the seat', async () => {
    const service = build(async () => ({
      userId: '50aVB9g',
      name: 'Shadhil Builders',
      email: 'contact@shadhilbuilders.in',
      phone: '+917****7877',
    }));

    await expect(service.lookup(actor('ADMIN'), '  contact@shadhilbuilders.in ')).resolves.toEqual({
      found: true,
      userId: '50aVB9g',
      name: 'Shadhil Builders',
      email: 'contact@shadhilbuilders.in',
      phone: '+917****7877',
    });
  });

  it('lets the owner ask too', async () => {
    const service = build(async () => ({
      userId: '50aVB9g',
      name: 'Seat',
      email: 'seat@example.in',
      phone: null,
    }));

    await expect(service.lookup(actor('OWNER'), 'seat@example.in')).resolves.toMatchObject({
      found: true,
    });
  });

  it('refuses a telecaller: the id addresses the office account', async () => {
    const findUserByEmail = vi.fn();
    const service = build(findUserByEmail);

    await expect(service.lookup(actor('TELECALLER'), 'contact@shadhilbuilders.in')).rejects.toThrow(
      ForbiddenException,
    );
    expect(findUserByEmail).not.toHaveBeenCalled();
  });

  it('asks for the email instead of calling the vendor with an empty string', async () => {
    const findUserByEmail = vi.fn();
    const service = build(findUserByEmail);

    await expect(service.lookup(actor('ADMIN'), '   ')).resolves.toEqual({
      found: false,
      message: 'Type the FreJun account email first.',
    });
    expect(findUserByEmail).not.toHaveBeenCalled();
  });

  it('says which email FreJun does not know, rather than "not found"', async () => {
    const service = build(async () => null);

    const result = await service.lookup(actor('ADMIN'), 'typo@example.in');
    expect(result.found).toBe(false);
    expect(result.found === false && result.message).toContain('typo@example.in');
  });

  it('passes the vendor’s own refusal through, so an operator sees the real cause', async () => {
    const service = build(async () => {
      throw new Error('FreJun rejected the API key');
    });

    await expect(service.lookup(actor('ADMIN'), 'seat@example.in')).resolves.toEqual({
      found: false,
      message: 'FreJun rejected the API key',
    });
  });

  it('turns the vendor’s "No User Found" into a sentence naming the email', async () => {
    // The live vendor answers an unknown address with exactly this message.
    const service = build(async () => {
      throw new Error('No User Found');
    });

    const result = await service.lookup(actor('ADMIN'), 'typo@example.in');
    expect(result.found).toBe(false);
    expect(result.found === false && result.message).toContain('typo@example.in');
    expect(result.found === false && result.message).toContain('no account');
  });

  it('reports a provider with no directory instead of pretending the email is wrong', async () => {
    const service = build(undefined);

    await expect(service.lookup(actor('ADMIN'), 'seat@example.in')).resolves.toEqual({
      found: false,
      message: 'This telephony provider has no user directory.',
    });
  });
});
