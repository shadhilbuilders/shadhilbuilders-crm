// Smoke test for @shadhil/api-types.
// Verifies every Zod schema parses a valid example and rejects a bad one.

import { describe, it, expect } from 'vitest';
import {
  RoleSchema,
  LeadStateSchema,
  LoginDtoSchema,
  CreateLeadDtoSchema,
  LeadFilterDtoSchema,
  CreateSiteVisitDtoSchema,
  SendMessageDtoSchema,
  CreateBookingDtoSchema,
  UpdateBookingDtoSchema,
  BookingTransitionDtoSchema,
  TransitionReasonRequired,
  // T-TOKEN-GATE cap: the shared comparison, exercised directly.
  isTokenWithinTotal,
  CreateReminderDtoSchema,
  MarkReadDtoSchema,
  AuditLogQueryDtoSchema,
  WhatsAppWebhookPayloadSchema,
  PaginationDtoSchema,
  ChangePasswordDtoSchema,
  ChangePasswordFormSchema,
  CreateProjectDtoSchema,
  UpdateProjectDtoSchema,
  ProjectFilterDtoSchema,
  CreateUnitDtoSchema,
  UpdateUnitDtoSchema,
  UnitFilterDtoSchema,
  CreateProjectOptionDtoSchema,
  ChatConversationsQuerySchema,
  MarkChatReadDtoSchema,
  SendContactMessageDtoSchema,
} from '../src';

describe('@shadhil/api-types - enums', () => {
  it('Role accepts valid role', () => {
    expect(RoleSchema.parse('ADMIN')).toBe('ADMIN');
  });
  it('Role rejects garbage', () => {
    expect(() => RoleSchema.parse('GOD')).toThrow();
  });
  it('LeadState accepts every state', () => {
    for (const s of [
      'NEW',
      'CONTACTED',
      'VISIT_REQUESTED',
      'VISIT_SCHEDULED',
      'VISITED',
      'NEGOTIATION',
      'BOOKING_INITIATED',
      'WON',
      'LOST',
      'RNR',
      'RESCHEDULED',
      'NO_SHOW',
    ]) {
      expect(LeadStateSchema.parse(s)).toBe(s);
    }
  });
});

describe('@shadhil/api-types - auth DTOs', () => {
  it('LoginDto accepts valid email+password', () => {
    const r = LoginDtoSchema.parse({ email: 'a@b.com', password: 'pw' });
    expect(r.email).toBe('a@b.com');
  });
  it('LoginDto rejects missing email', () => {
    expect(() => LoginDtoSchema.parse({ password: 'pw' })).toThrow();
  });
  it('LoginDto lowercases email', () => {
    const r = LoginDtoSchema.parse({ email: 'MIXED@Case.com', password: 'pw' });
    expect(r.email).toBe('mixed@case.com');
  });
});

describe('@shadhil/api-types - lead DTOs', () => {
  // T-LEAD-PROJECT-REQUIRED (2026-09-16, owner ruling): `projectId` is
  // REQUIRED on CreateLeadDto, mirroring `Lead.projectId` being NOT NULL.
  // Every fixture below must supply it - omitting it is a ZodError, not a
  // valid "no project" case. (140 project-less leads were created by raw
  // INSERTs before the column constraint, which is why this is enforced.)
  const PROJECT_ID = 'oe6g1xkagiisnn4oeefpdyhk';

  it('CreateLeadDto accepts a valid lead with a 10-digit phone and leaves it as typed', () => {
    const r = CreateLeadDtoSchema.parse({
      name: 'Rajesh',
      phone: '9876543210',
      source: 'Meta',
      projectId: PROJECT_ID,
    });
    // The DTO no longer rewrites: canonicalisation needs a country, which the
    // service has and the schema does not.
    expect(r.phone).toBe('9876543210');
  });
  it('CreateLeadDto accepts a +91 phone as typed', () => {
    const r = CreateLeadDtoSchema.parse({
      name: 'Priya',
      phone: '+91 98765 43210',
      source: 'Google',
      projectId: PROJECT_ID,
    });
    expect(r.phone).toBe('+91 98765 43210');
  });
  it('CreateLeadDto rejects too-short phone', () => {
    expect(() => CreateLeadDtoSchema.parse({ name: 'x', phone: '123', source: 'Meta' })).toThrow();
  });
  it('CreateLeadDto accepts empty-string email (optional, blank = not provided)', () => {
    const r = CreateLeadDtoSchema.parse({
      name: 'Priya',
      phone: '9876543210',
      source: 'Google',
      email: '',
      projectId: PROJECT_ID,
    });
    expect(r.email).toBe('');
  });
  it('CreateLeadDto accepts missing email (optional)', () => {
    const r = CreateLeadDtoSchema.parse({
      name: 'Priya',
      phone: '9876543210',
      source: 'Google',
      projectId: PROJECT_ID,
    });
    expect(r.email).toBeUndefined();
  });
  it('CreateLeadDto rejects an invalid non-empty email', () => {
    expect(() =>
      CreateLeadDtoSchema.parse({
        name: 'Priya',
        phone: '9876543210',
        source: 'Google',
        email: 'not-an-email',
      }),
    ).toThrow();
  });
  it('CreateLeadDto rejects empty name', () => {
    expect(() =>
      CreateLeadDtoSchema.parse({ name: '  ', phone: '9876543210', source: 'Meta' }),
    ).toThrow();
  });
  // T-PROJID-CUID2 (2026-09-08): seed projects now carry real cuid2 ids.
  // The create DTO requires a valid cuid2, so the seeded Metro Heights id
  // must parse. Regression guard - a readable id (e.g. seed-project-*)
  // would fail z.cuid2() and break lead creation from /[projectId]/leads/new.
  it('CreateLeadDto accepts the seeded Metro Heights project id (cuid2)', () => {
    const r = CreateLeadDtoSchema.parse({
      name: 'Rajesh',
      phone: '9876543210',
      source: 'Referral',
      projectId: PROJECT_ID,
    });
    expect(r.projectId).toBe(PROJECT_ID);
  });
  it('LeadFilterDto accepts the seeded Metro Heights project id (cuid2)', () => {
    const r = LeadFilterDtoSchema.parse({
      projectId: PROJECT_ID,
    });
    expect(r.projectId).toBe(PROJECT_ID);
  });
  // The regression that this whole block exists to catch: a fixture (or a
  // caller) that omits projectId must FAIL, not silently create a
  // project-less lead. Without this assertion the requirement is only
  // implied by other tests passing, and a reverted schema would go green.
  it('CreateLeadDto REQUIRES projectId (T-LEAD-PROJECT-REQUIRED)', () => {
    expect(() =>
      CreateLeadDtoSchema.parse({
        name: 'Rajesh',
        phone: '9876543210',
        source: 'Meta',
      }),
    ).toThrow(/projectId/i);
  });
  it('CreateLeadDto rejects an explicit undefined projectId', () => {
    expect(() =>
      CreateLeadDtoSchema.parse({
        name: 'Rajesh',
        phone: '9876543210',
        source: 'Meta',
        projectId: undefined,
      }),
    ).toThrow(/projectId/i);
  });
  it('CreateLeadDto rejects a null projectId', () => {
    expect(() =>
      CreateLeadDtoSchema.parse({
        name: 'Rajesh',
        phone: '9876543210',
        source: 'Meta',
        projectId: null,
      }),
    ).toThrow();
  });

  it('CreateLeadDto rejects a readable (non-cuid2) project id', () => {
    expect(() =>
      CreateLeadDtoSchema.parse({
        name: 'Rajesh',
        phone: '9876543210',
        source: 'Referral',
        projectId: 'seed-project-metro-heights',
      }),
    ).toThrow(/cuid2/i);
  });
});

describe('@shadhil/api-types - project DTOs', () => {
  it('CreateProjectDto accepts valid project (RERA/CMDA optional)', () => {
    const r = CreateProjectDtoSchema.parse({
      name: 'Shadhil Skyline Towers',
      address: 'Whitefield, Bengaluru',
      reraNumber: 'TN/02/2024/0001',
      cmdaNumber: 'PP/2024/BLR/123',
    });
    expect(r.name).toBe('Shadhil Skyline Towers');
  });

  it('CreateProjectDto rejects empty name', () => {
    expect(() => CreateProjectDtoSchema.parse({ name: '  ', address: 'City' })).toThrow();
  });

  // Regression (2026-09-10): the edit form sends `null` to CLEAR an optional
  // compliance field (reraNumber/cmdaNumber). The schema must accept it -
  // `.partial()` alone does NOT (it omits `.nullable()`).
  it('UpdateProjectDto accepts explicit null to clear rera/cmda', () => {
    const r = UpdateProjectDtoSchema.parse({
      reraNumber: null,
      cmdaNumber: null,
    });
    expect(r.reraNumber).toBeNull();
    expect(r.cmdaNumber).toBeNull();
  });

  it('UpdateProjectDto accepts partial string updates', () => {
    const r = UpdateProjectDtoSchema.parse({ name: 'Renamed', reraNumber: 'X' });
    expect(r.name).toBe('Renamed');
    expect(r.reraNumber).toBe('X');
  });

  it('UpdateProjectDto rejects a number for reraNumber', () => {
    expect(() => UpdateProjectDtoSchema.parse({ reraNumber: 12345 })).toThrow();
  });
});

describe('@shadhil/api-types - visit DTOs', () => {
  it('CreateSiteVisitDto accepts future ISO datetime', () => {
    const r = CreateSiteVisitDtoSchema.parse({
      leadId: 'cl1234567890abcdefghij',
      scheduledFor: '2027-01-01T10:00:00+05:30',
    });
    expect(r.leadId).toBe('cl1234567890abcdefghij');
  });
  it('CreateSiteVisitDto rejects past datetime', () => {
    expect(() =>
      CreateSiteVisitDtoSchema.parse({
        leadId: 'cl1234567890abcdefghij',
        scheduledFor: '2020-01-01T10:00:00+05:30',
      }),
    ).toThrow(/future/);
  });
});

describe('@shadhil/api-types - chat DTOs', () => {
  it('SendMessageDto accepts valid message', () => {
    const r = SendMessageDtoSchema.parse({
      leadId: 'cl1234567890abcdefghij',
      body: 'Hello, interested in 3BHK',
    });
    expect(r.body).toContain('3BHK');
  });
  it('SendMessageDto rejects empty body', () => {
    expect(() =>
      SendMessageDtoSchema.parse({
        leadId: 'cl1234567890abcdefghij',
        body: '',
      }),
    ).toThrow();
  });
});

describe('@shadhil/api-types - booking DTOs', () => {
  it('CreateBookingDto accepts a negotiated rate and carries no client amount', () => {
    const r = CreateBookingDtoSchema.parse({
      leadId: 'cl1234567890abcdefghij',
      unitId: 'cl9999999999abcdefghij',
      negotiatedRate: 3900,
      // A client-sent amount is NOT part of the contract: the server derives it.
      amount: 1,
    });
    expect(r.negotiatedRate).toBe(3900);
    expect(r).not.toHaveProperty('amount');
  });
  it('CreateBookingDto rejects a non-positive negotiated rate', () => {
    for (const negotiatedRate of [0, -1]) {
      expect(() =>
        CreateBookingDtoSchema.parse({
          leadId: 'cl1234567890abcdefghij',
          unitId: 'cl9999999999abcdefghij',
          negotiatedRate,
        }),
      ).toThrow();
    }
  });
  it('UpdateBookingDto: amount and negotiatedRate are mutually exclusive', () => {
    expect(UpdateBookingDtoSchema.safeParse({ amount: 100, negotiatedRate: 5 }).success).toBe(
      false,
    );
    expect(UpdateBookingDtoSchema.safeParse({ negotiatedRate: null }).success).toBe(true);
    expect(UpdateBookingDtoSchema.safeParse({ amount: 100 }).success).toBe(true);
  });

  // T-BOOK-REASON: the DTO's comment always claimed a reason was required for a
  // cancel/reject, but it was merely `.optional()` - a blank reason went
  // through. The rule is now a zod v4 `.superRefine()` on the parent object so
  // the issue lands on the `reason` path and the form can highlight it.
  it('BookingTransitionDto requires a reason for CANCELLED and REJECTED', () => {
    for (const toStatus of ['CANCELLED', 'REJECTED'] as const) {
      const missing = BookingTransitionDtoSchema.safeParse({ toStatus });
      expect(missing.success, `${toStatus} without a reason must fail`).toBe(false);
      if (!missing.success) {
        expect(missing.error.issues[0]?.path).toEqual(['reason']);
      }
      // Whitespace is not a reason.
      expect(BookingTransitionDtoSchema.safeParse({ toStatus, reason: '   ' }).success).toBe(false);
      // A real reason passes.
      expect(
        BookingTransitionDtoSchema.safeParse({ toStatus, reason: 'customer backed out' }).success,
      ).toBe(true);
    }
  });

  it('BookingTransitionDto allows forward moves with no reason', () => {
    // TOKEN carries no REASON requirement - it is a forward step, not an end or
    // reversal of the deal. (It does now require `tokenAmount`, which is a
    // different rule and is pinned separately below.)
    for (const toStatus of ['TOKEN', 'APPROVED'] as const) {
      expect(
        BookingTransitionDtoSchema.safeParse({ toStatus, tokenAmount: 500_000 }).success,
        `${toStatus} should not need a reason`,
      ).toBe(true);
    }
  });

  it('T-TOKEN-GATE: marking the token received REQUIRES the amount', () => {
    // The invariant: HOLD → TOKEN asserts the token WAS received, and
    // `tokenAmount` is the only record of how much. Without it the booking is
    // unverifiable AND misread downstream - the admin "Booking money" card
    // derives its meaning from the column, so a NULL token renders as "no
    // token" (money still with the customer) for a booking just marked paid.
    const missing = BookingTransitionDtoSchema.safeParse({ toStatus: 'TOKEN' });
    expect(missing.success).toBe(false);
    // The issue must land ON `tokenAmount` so the form can highlight the right
    // control - the same reason the `reason` rule is a parent-level superRefine.
    if (!missing.success) {
      expect(missing.error.issues.map((i) => i.path.join('.'))).toContain('tokenAmount');
    }
  });

  it('T-TOKEN-GATE: a zero or negative amount is rejected', () => {
    for (const tokenAmount of [0, -1]) {
      expect(
        BookingTransitionDtoSchema.safeParse({ toStatus: 'TOKEN', tokenAmount }).success,
        `${tokenAmount} must not count as a received token`,
      ).toBe(false);
    }
  });

  it('T-TOKEN-GATE cap on CREATE moved to BookingsService', () => {
    // The booking total is derived server-side (unit price or negotiated rate x
    // buildup), so the DTO can no longer compare token vs total. The service
    // enforces it - see bookings.service.test.ts "token cap".
    expect(
      CreateBookingDtoSchema.safeParse({
        leadId: 'cmabcdefghijklmnopqrstuv',
        unitId: 'cmabcdefghijklmnopqrstuv',
        tokenAmount: 5_000_000,
      }).success,
    ).toBe(true);
  });

  it('T-TOKEN-GATE cap: the predicate is the single definition', () => {
    // Exported so the DTOs, the service and the three client forms all compare the
    // same way - restating the comparison per call site is how the client and the
    // server drifted on the token TYPE once already.
    expect(isTokenWithinTotal(500_000, 4_100_000)).toBe(true);
    expect(isTokenWithinTotal(4_100_000, 4_100_000)).toBe(true);
    expect(isTokenWithinTotal(5_000_000, 4_100_000)).toBe(false);
    // A missing token is someone else's rule - this predicate answers only
    // "is the cap broken?", so absence passes.
    expect(isTokenWithinTotal(undefined, 4_100_000)).toBe(true);
    expect(isTokenWithinTotal(null, 4_100_000)).toBe(true);
    // Non-finite input must not fabricate a pass OR a failure.
    expect(isTokenWithinTotal(Number.NaN, 4_100_000)).toBe(true);
    expect(isTokenWithinTotal(500_000, Number.NaN)).toBe(true);
  });

  it('T-TOKEN-GATE: other moves need no amount', () => {
    // Only the move INTO TOKEN asserts a payment. CANCELLED needs its reason;
    // APPROVED needs nothing at all.
    expect(
      BookingTransitionDtoSchema.safeParse({ toStatus: 'CANCELLED', reason: 'customer backed out' })
        .success,
    ).toBe(true);
    expect(BookingTransitionDtoSchema.safeParse({ toStatus: 'APPROVED' }).success).toBe(true);
  });

  it('reason over 500 characters is rejected', () => {
    const r = BookingTransitionDtoSchema.safeParse({
      toStatus: 'CANCELLED',
      reason: 'x'.repeat(501),
    });
    expect(r.success).toBe(false);
  });

  it('TransitionReasonRequired is exactly the two release moves', () => {
    expect([...TransitionReasonRequired].sort()).toEqual(['CANCELLED', 'REJECTED']);
  });
});

describe('@shadhil/api-types - reminder DTOs', () => {
  it('CreateReminderDto accepts valid future reminder', () => {
    const r = CreateReminderDtoSchema.parse({
      leadId: 'cl1234567890abcdefghij',
      userId: 'cl8888888888abcdefghij',
      type: 'PRE_VISIT_STAFF',
      scheduledFor: '2027-01-01T08:00:00+05:30',
    });
    expect(r.type).toBe('PRE_VISIT_STAFF');
  });
});

describe('@shadhil/api-types - notification DTOs', () => {
  it('MarkReadDto accepts empty array (mark all)', () => {
    const r = MarkReadDtoSchema.parse({ notificationIds: [] });
    expect(r.notificationIds).toEqual([]);
  });
});

describe('@shadhil/api-types - audit DTOs', () => {
  it('AuditLogQueryDto accepts userId + date range', () => {
    const r = AuditLogQueryDtoSchema.parse({
      userId: 'cl1234567890abcdefghij',
      from: '2026-01-01T00:00:00+05:30',
      to: '2026-12-31T23:59:59+05:30',
      limit: 100,
    });
    expect(r.limit).toBe(100);
  });
});

describe('@shadhil/api-types - webhook DTOs', () => {
  it('WhatsAppWebhookPayloadSchema accepts minimal valid payload', () => {
    const r = WhatsAppWebhookPayloadSchema.parse({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'ENTRY_ID',
          changes: [
            {
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '919876543210',
                  phone_number_id: '12345',
                },
              },
              field: 'messages',
            },
          ],
        },
      ],
    });
    expect(r.object).toBe('whatsapp_business_account');
  });
  it('WhatsAppWebhookPayloadSchema rejects wrong object value', () => {
    expect(() =>
      WhatsAppWebhookPayloadSchema.parse({
        object: 'wrong',
        entry: [],
      }),
    ).toThrow();
  });
});

describe('@shadhil/api-types - common DTOs', () => {
  it('PaginationDtoSchema applies defaults', () => {
    const r = PaginationDtoSchema.parse({});
    expect(r.limit).toBe(50);
    expect(r.offset).toBe(0);
  });
  it('PaginationDtoSchema caps limit at 200', () => {
    expect(() => PaginationDtoSchema.parse({ limit: 500 })).toThrow();
  });
});

describe('@shadhil/api-types - change-password (T-S page + zod validation)', () => {
  const valid = { oldPassword: 'oldpass1', newPassword: 'newpass12', confirmPassword: 'newpass12' };

  it('ChangePasswordDtoSchema (server wire contract) parses old+new only', () => {
    const r = ChangePasswordDtoSchema.parse({
      oldPassword: 'oldpass12',
      newPassword: 'newpass12',
    });
    expect(r.newPassword).toBe('newpass12');
  });

  it('ChangePasswordFormSchema parses a valid matching trio', () => {
    const r = ChangePasswordFormSchema.parse(valid);
    expect(r.confirmPassword).toBe('newpass12');
  });

  it('Form schema rejects newPassword under 8 chars (same rule as the server DTO)', () => {
    expect(() => ChangePasswordFormSchema.parse({ ...valid, newPassword: 'short' })).toThrow();
  });

  it('Form schema rejects empty confirmPassword', () => {
    expect(() => ChangePasswordFormSchema.parse({ ...valid, confirmPassword: '' })).toThrow();
  });

  it('Form schema rejects mismatched confirmation, attaching the error to confirmPassword', () => {
    const result = ChangePasswordFormSchema.safeParse({
      ...valid,
      confirmPassword: 'different456',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('confirmPassword');
      const confirmIssue = result.error.issues.find((i) => i.path.join('.') === 'confirmPassword');
      expect(confirmIssue?.message).toBe('New password and confirmation do not match');
    }
  });

  it('Form schema is a strict superset: every value valid for the FORM is valid for the server DTO (no drift)', () => {
    // The drift guard: strip confirmPassword and the remaining payload
    // MUST satisfy the server contract. If someone loosens the form
    // schema independently of the server DTO, this fails.
    const formParsed = ChangePasswordFormSchema.parse(valid);
    const wire = ChangePasswordDtoSchema.safeParse({
      oldPassword: formParsed.oldPassword,
      newPassword: formParsed.newPassword,
    });
    expect(wire.success).toBe(true);
  });

  it('Server DTO rejects newPassword under 8 chars (unchanged contract)', () => {
    expect(() =>
      ChangePasswordDtoSchema.parse({ oldPassword: 'x', newPassword: 'short' }),
    ).toThrow();
  });
});

describe('@shadhil/api-types - inventory DTOs', () => {
  // Phase.id is a real cuid2 (T-PROJID-CUID2) - the seeded Metro Heights
  // phase ids are cuid2. The create DTO requires a valid cuid2 phaseId.
  const PHASE_ID = 'zpn4utpch0ncq4esh46cl4ug';

  it('CreateUnitDto accepts a valid unit (facing/sqft optional)', () => {
    const r = CreateUnitDtoSchema.parse({
      phaseId: PHASE_ID,
      unitNumber: 'A-101',
      bhk: 3,
      facing: 'North',
      sqft: 1450,
      buildupSqft: 1250.5,
      pricePerSqft: 4000,
    });
    expect(r.unitNumber).toBe('A-101');
    expect(r.buildupSqft).toBe(1250.5);
    expect(r.pricePerSqft).toBe(4000);
    // The derived total is never accepted from the client.
    expect(r).not.toHaveProperty('price');
  });

  it('CreateUnitDto accepts a plot number, and accepts omitting it', () => {
    // A project with no traced layout has no plots: the field is optional.
    const withPlot = CreateUnitDtoSchema.parse({
      phaseId: PHASE_ID,
      unitNumber: 'A-101',
      plotNumber: 37,
      bhk: 3,
      buildupSqft: 1250.5,
      pricePerSqft: 4000,
    });
    expect(withPlot.plotNumber).toBe(37);
    expect(withPlot.unitNumber).toBe('A-101');

    const withoutPlot = CreateUnitDtoSchema.parse({
      phaseId: PHASE_ID,
      unitNumber: 'A-102',
      bhk: 3,
      buildupSqft: 1250.5,
      pricePerSqft: 4000,
    });
    expect(withoutPlot.plotNumber).toBeUndefined();
  });

  it('CreateUnitDto rejects a plot number off the layout', () => {
    const base = {
      phaseId: PHASE_ID,
      unitNumber: 'A-101',
      bhk: 3,
      buildupSqft: 1,
      pricePerSqft: 1,
    };
    expect(() => CreateUnitDtoSchema.parse({ ...base, plotNumber: 126 })).toThrow();
    expect(() => CreateUnitDtoSchema.parse({ ...base, plotNumber: 0 })).toThrow();
    expect(() => CreateUnitDtoSchema.parse({ ...base, plotNumber: '37' })).toThrow();
  });

  it('UpdateUnitDto can clear a plot number with null, and leave it alone by omitting it', () => {
    // Clearing matters: a villa taken off the layout must stop claiming a plot.
    expect(UpdateUnitDtoSchema.parse({ plotNumber: null }).plotNumber).toBeNull();
    expect(UpdateUnitDtoSchema.parse({ unitNumber: 'A-101' })).not.toHaveProperty('plotNumber');
    expect(() => UpdateUnitDtoSchema.parse({ plotNumber: 999 })).toThrow();
  });

  it('CreateUnitDto rejects non-positive buildup sq.ft or per sq.ft price', () => {
    const base = { phaseId: PHASE_ID, unitNumber: 'A-101', bhk: 3 };
    expect(() =>
      CreateUnitDtoSchema.parse({ ...base, buildupSqft: 0, pricePerSqft: 10 }),
    ).toThrow();
    expect(() =>
      CreateUnitDtoSchema.parse({ ...base, buildupSqft: 10, pricePerSqft: 0 }),
    ).toThrow();
    expect(() => CreateUnitDtoSchema.parse({ ...base, buildupSqft: 10 })).toThrow();
    expect(() => CreateUnitDtoSchema.parse({ ...base, pricePerSqft: 10 })).toThrow();
  });

  it('CreateUnitDto rejects bhk outside 1-10', () => {
    expect(() =>
      CreateUnitDtoSchema.parse({
        phaseId: PHASE_ID,
        unitNumber: 'A-101',
        bhk: 0,
        buildupSqft: 1,
        pricePerSqft: 1,
      }),
    ).toThrow();
  });

  it('CreateUnitDto rejects a readable (non-cuid2) phase id', () => {
    expect(() =>
      CreateUnitDtoSchema.parse({
        phaseId: 'seed-phase-metro-a',
        unitNumber: 'A-101',
        bhk: 3,
        buildupSqft: 1,
        pricePerSqft: 1,
      }),
    ).toThrow(/cuid2/i);
  });

  it('UpdateUnitDto accepts a partial update (status flip)', () => {
    const r = UpdateUnitDtoSchema.parse({ status: 'SOLD' });
    expect(r.status).toBe('SOLD');
  });

  it('UpdateUnitDto accepts explicit null to clear facing', () => {
    const r = UpdateUnitDtoSchema.parse({ facing: null });
    expect(r.facing).toBeNull();
  });

  it('UnitFilterDto accepts the seeded Metro Heights project id (cuid2)', () => {
    const r = UnitFilterDtoSchema.parse({
      projectId: 'oe6g1xkagiisnn4oeefpdyhk',
    });
    expect(r.projectId).toBe('oe6g1xkagiisnn4oeefpdyhk');
  });

  it('UnitFilterDto accepts a status array', () => {
    const r = UnitFilterDtoSchema.parse({ status: ['AVAILABLE', 'HOLD'] });
    expect(r.status).toEqual(['AVAILABLE', 'HOLD']);
  });

  it('T-INV-SEARCH: UnitFilterDto accepts a villa-number search', () => {
    const r = UnitFilterDtoSchema.parse({ search: 'A-103' });
    expect(r.search).toBe('A-103');
  });

  it('T-INV-SEARCH: UnitFilterDto trims the search', () => {
    const r = UnitFilterDtoSchema.parse({ search: '  b-2  ' });
    expect(r.search).toBe('b-2');
  });

  it('T-INV-SEARCH: UnitFilterDto rejects an empty-string search', () => {
    // min(1) after trim: an empty search must be a 400, not a filter that
    // silently matches every row (the UI omits the param instead, at <2 chars).
    expect(() => UnitFilterDtoSchema.parse({ search: '' })).toThrow();
    expect(() => UnitFilterDtoSchema.parse({ search: '   ' })).toThrow();
  });

  it('T-INV-SEARCH: UnitFilterDto rejects an over-long search', () => {
    expect(() => UnitFilterDtoSchema.parse({ search: 'x'.repeat(121) })).toThrow();
  });

  it('UnitFilterDto rejects a non-cuid2 project id', () => {
    // cuid2-only contract (2026-09-11): slug/readable seed ids were purged,
    // so a non-cuid2 projectId is a 400, not silently accepted.
    expect(() =>
      UnitFilterDtoSchema.parse({
        projectId: 'seed-project-metro-heights',
      }),
    ).toThrow();
  });
});

describe('chat inbox query schema (T-WA-INBOX)', () => {
  // The BFF forwards query strings VERBATIM, so every numeric filter arrives as
  // a string. A plain z.number() rejects "50" with "expected number, received
  // string" and 400s the whole request - which is exactly how the inbox page
  // shipped rendering an empty list while the endpoint looked healthy when
  // called with no params at all.
  it('accepts limit/offset as strings (query-string coercion)', () => {
    const parsed = ChatConversationsQuerySchema.parse({ limit: '50', offset: '10' });
    expect(parsed.limit).toBe(50);
    expect(parsed.offset).toBe(10);
  });

  it('applies the default limit when the param is absent', () => {
    expect(ChatConversationsQuerySchema.parse({}).limit).toBe(50);
  });

  it('rejects a non-numeric limit and an out-of-range limit', () => {
    expect(() => ChatConversationsQuerySchema.parse({ limit: 'abc' })).toThrow();
    expect(() => ChatConversationsQuerySchema.parse({ limit: '0' })).toThrow();
    expect(() => ChatConversationsQuerySchema.parse({ limit: '101' })).toThrow();
  });

  // z.coerce.boolean() is Boolean(value), so "false" coerces to TRUE. Using it
  // here would invert the caller's intent: `?unreadOnly=false` would show only
  // unread chats. These two cases are the whole point of the literal union.
  it('reads unreadOnly=false as false, not Boolean("false") = true', () => {
    expect(ChatConversationsQuerySchema.parse({ unreadOnly: 'false' }).unreadOnly).toBe(false);
    expect(ChatConversationsQuerySchema.parse({ unreadOnly: 'true' }).unreadOnly).toBe(true);
    expect(ChatConversationsQuerySchema.parse({ unreadOnly: true }).unreadOnly).toBe(true);
    expect(ChatConversationsQuerySchema.parse({ unreadOnly: false }).unreadOnly).toBe(false);
  });

  it('leaves unreadOnly undefined when not supplied (no accidental filter)', () => {
    expect(ChatConversationsQuerySchema.parse({}).unreadOnly).toBeUndefined();
  });

  it('rejects a garbage unreadOnly value rather than coercing it to true', () => {
    expect(() => ChatConversationsQuerySchema.parse({ unreadOnly: '1' })).toThrow();
  });

  it('narrows kind to the two thread kinds', () => {
    expect(ChatConversationsQuerySchema.parse({ kind: 'LEAD' }).kind).toBe('LEAD');
    expect(ChatConversationsQuerySchema.parse({ kind: 'CONTACT' }).kind).toBe('CONTACT');
    expect(() => ChatConversationsQuerySchema.parse({ kind: 'LEADS' })).toThrow();
  });
});

describe('MarkChatReadDto - exactly one thread identity', () => {
  it('accepts a leadId alone and a contactId alone', () => {
    expect(MarkChatReadDtoSchema.parse({ leadId: 'abc123defg' }).leadId).toBe('abc123defg');
    expect(MarkChatReadDtoSchema.parse({ contactId: 'contact-1' }).contactId).toBe('contact-1');
  });

  it('rejects BOTH (a row is one thread, never two)', () => {
    expect(() =>
      MarkChatReadDtoSchema.parse({ leadId: 'abc123defg', contactId: 'contact-1' }),
    ).toThrow(/exactly one/);
  });

  it('rejects NEITHER (the write would not know which thread to move)', () => {
    expect(() => MarkChatReadDtoSchema.parse({})).toThrow(/exactly one/);
  });
});

describe('SendContactMessageDto', () => {
  it('requires contactId and a non-empty body', () => {
    expect(SendContactMessageDtoSchema.parse({ contactId: 'contact-1', body: 'hello' }).body).toBe(
      'hello',
    );
    expect(() => SendContactMessageDtoSchema.parse({ contactId: 'contact-1', body: '' })).toThrow();
    expect(() => SendContactMessageDtoSchema.parse({ body: 'hello' })).toThrow();
  });

  it('never accepts a leadId (the contact endpoint is contact-only)', () => {
    const parsed = SendContactMessageDtoSchema.parse({
      contactId: 'contact-1',
      body: 'hi',
      leadId: 'abc123defg',
    });
    expect(parsed).not.toHaveProperty('leadId');
  });
});

describe('@shadhil/api-types - project option DTO', () => {
  const projectId = 'cmwnv0lar003s01rurz0x9oko';

  it('accepts a BHK option that is a bare bedroom count', () => {
    const parsed = CreateProjectOptionDtoSchema.parse({ projectId, type: 'BHK', value: ' 3 ' });
    expect(parsed.value).toBe('3');
  });

  it('rejects a BHK option that spells out the unit ("3 BHK")', () => {
    // The picker appends " BHK" itself, and the unit form parses the value as
    // a number; "3 BHK" produced an unsaveable unit and a 500 on the list
    // endpoint's per-option unit count.
    expect(() =>
      CreateProjectOptionDtoSchema.parse({ projectId, type: 'BHK', value: '3 BHK' }),
    ).toThrow(/bedroom count on its own/);
    expect(() =>
      CreateProjectOptionDtoSchema.parse({ projectId, type: 'BHK', value: '0' }),
    ).toThrow();
    expect(() =>
      CreateProjectOptionDtoSchema.parse({ projectId, type: 'BHK', value: '11' }),
    ).toThrow();
  });

  it('does not constrain a FACING value to a number', () => {
    const parsed = CreateProjectOptionDtoSchema.parse({
      projectId,
      type: 'FACING',
      value: 'North-East',
    });
    expect(parsed.value).toBe('North-East');
  });
});
