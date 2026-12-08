// Bookings service tests - exercises the pure logic without a real DB
// (legalNextStates is the only piece that doesn't need a DB; the
// DB-touching paths need a live Postgres for the RLS JOIN).
//
// Pattern: instantiate BookingsService with a PrismaService stub
// whose $client has the methods we exercise stubbed per-test.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@shadhil/database';
import type { JwtPayload } from '@shadhil/auth';

import { BookingsService, legalNextStates, resolveBookingPricing } from './bookings.service';

function makeActor(overrides: Partial<JwtPayload> = {}): JwtPayload {
  return {
    sub: 'mgr-1',
    email: 'mgr@shadhilbuilders.in',
    role: 'MANAGER',
    organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    iat: 0,
    exp: 0,
    iss: 'shadhil-crm',
    ...overrides,
  };
}

function makeService(): {
  service: BookingsService;
  client: {
    $transaction: ReturnType<typeof vi.fn>;
    $executeRawUnsafe: ReturnType<typeof vi.fn>;
    booking: {
      findMany: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
    lead: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
    unit: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
    team: { findFirst: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
    auditLog: { create: ReturnType<typeof vi.fn> };
    // T-VISIT-CLOSE (2026-09-28): a settled booking closes its lead's open visits.
    siteVisit: { findMany: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  };
} {
  const client = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client)),
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    booking: {
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    // T-BOOK-LEADSYNC: the service now reads lead.state (the bookable-lead
    // guard) and writes lead.state (the sync), plus booking.findMany to compute
    // the target state.
    lead: { findUnique: vi.fn(), update: vi.fn() },
    unit: { findUnique: vi.fn(), update: vi.fn() },
    // T-TEAM-AUTHORITATIVE (2026-09-13): TeamAccessService.getManagedTeamIds
    // calls findMany (a manager may lead multiple teams), not findFirst.
    team: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    auditLog: { create: vi.fn().mockResolvedValue({ id: 'a-1' }) },
    // T-VISIT-CLOSE (2026-09-28): a settled booking (APPROVED / REJECTED /
    // CANCELLED) also closes any open visits on its lead, so the service now
    // touches `siteVisit`. The default is "no open visits" - the tests here are
    // about the booking/lead sync, and the visit cascade has its own suite.
    siteVisit: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
  };
  const prismaService = { $client: client } as never;
  const service = new BookingsService(prismaService);
  // T-BOOK-LEADSYNC: syncLeadState reads the lead's bookings to compute the
  // target state. Default to "the booking we just wrote" so every test's sync
  // resolves; individual tests override when they assert the state move.
  client.booking.findMany.mockResolvedValue([{ status: 'HOLD' }]);
  client.lead.update.mockResolvedValue({});
  return { service, client };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// T-BOOK-LEADSYNC: every makeService() call re-seeds these defaults, because
// vi.clearAllMocks() in beforeEach wipes any mockResolvedValue set inside the
// factory. Kept as a helper so the transition/delete suites get a readable
// lead + a resolvable booking list without each test restating them.
function makeServiceWithLeadSync() {
  const made = makeService();
  made.client.booking.findMany.mockResolvedValue([{ status: 'HOLD' }]);
  made.client.lead.findUnique.mockResolvedValue({
    id: 'lead-1',
    state: 'NEGOTIATION',
    organizationId: 'ceid01lpfe1esm8jwsxid41k28',
  });
  made.client.lead.update.mockResolvedValue({});
  return made;
}

// ─── legalNextStates - pure state-machine helper ──────────────────────

describe('legalNextStates - booking state machine', () => {
  it.each([
    ['HOLD', ['TOKEN', 'CANCELLED']],
    ['TOKEN', ['APPROVED', 'REJECTED', 'CANCELLED']],
    ['APPROVED', ['CANCELLED']],
    ['REJECTED', []],
    ['CANCELLED', []],
  ] as const)('%s → %s', (from, expected) => {
    expect(legalNextStates(from)).toEqual(expected);
  });

  it('terminal states have no next states', () => {
    expect(legalNextStates('REJECTED')).toEqual([]);
    expect(legalNextStates('CANCELLED')).toEqual([]);
  });
});

// ─── findOne - single booking (approval page) ─────────────────────────

describe('findOne - single booking', () => {
  it('returns the booking row when it exists', async () => {
    const { service, client } = makeService();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: { toString: () => '100000.00' },
      status: 'TOKEN',
      approvedById: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    const result = await service.findOne(makeActor(), 'b-1');
    expect(result.id).toBe('b-1');
    expect(result.leadName).toBe('Lead 1');
    expect(result.userName).toBe('TC 1');
    expect(result.amount).toBe('5000000.00');
    expect(result.status).toBe('TOKEN');
  });

  it('returns 404 when the booking does not exist', async () => {
    const { service, client } = makeService();
    client.booking.findUnique.mockResolvedValue(null);
    await expect(service.findOne(makeActor(), 'missing')).rejects.toThrow(
      /Booking missing not found/,
    );
  });
});

// ─── create - happy path + 404s ──────────────────────────────────────

describe('create - start a new booking in HOLD state', () => {
  it('pins the 2026-11-10 decision: a MANAGER books a villa with NO assigned engineer', async () => {
    // Engineer assignment narrows ENGINEER reads only. Booking reads units under
    // the manager's RLS context, which must stay unchanged - narrowing manager
    // unit reads would have broken the booking form's unit picker.
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-104',
      status: 'AVAILABLE',
      assignedEngineerId: null,
      price: { toString: () => '5000000.00' },
      buildupSqft: { toString: () => '1250.00' },
    });
    client.booking.create.mockResolvedValue({
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'mgr-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      status: 'HOLD',
      approvedById: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-104' },
      user: { name: 'Mgr 1' },
      approvedBy: null,
    });

    const result = await service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' });

    expect(result.status).toBe('HOLD');
    expect(result.unitNumber).toBe('A-104');
  });

  it('creates the booking with status=HOLD and writes an audit row', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'AVAILABLE',
      // T-BOOKING-AMOUNT-FROM-UNIT (2026-09-16): the server derives the booking
      // amount from this price, so the fixture must provide one.
      price: { toString: () => '5000000.00' },
      buildupSqft: { toString: () => '1250.00' },
    });
    client.booking.create.mockResolvedValue({
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'mgr-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      status: 'HOLD',
      approvedById: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'Mgr 1' },
      approvedBy: null,
    });

    const result = await service.create(makeActor(), {
      leadId: 'lead-1',
      unitId: 'unit-1',
    });

    expect(result.status).toBe('HOLD');
    expect(result.amount).toBe('5000000.00');
    // T-BOOK-UNIT: the bookings grid renders the villa number, so the wire
    // shape must carry it (denormalized from the unit relation).
    expect(result.unitNumber).toBe('A-101');
    expect(client.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'HOLD',
          userId: 'mgr-1',
        }),
        select: expect.objectContaining({
          unit: { select: { unitNumber: true } },
        }),
      }),
    );
    // T-INV-SYNC: the unit's status is no longer written by the service - the
    // unit_status_sync_booking DB trigger derives it (SECURITY DEFINER, so it
    // works for every role). The old service-level unit.update silently
    // matched zero rows for non-ADMIN actors under RLS, which is what let the
    // inventory grid and the bookings list drift apart.
    expect(client.unit.update).not.toHaveBeenCalled();
    expect(client.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'booking.create',
          entityType: 'Booking',
        }),
      }),
    );
  });

  it('returns 404 when the lead does not exist', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue(null);
    await expect(
      service.create(makeActor(), {
        leadId: 'missing',
        unitId: 'unit-1',
      }),
    ).rejects.toThrow(/Lead missing not found/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  it('returns 404 when the unit does not exist', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue(null);
    await expect(
      service.create(makeActor(), {
        leadId: 'lead-1',
        unitId: 'missing',
      }),
    ).rejects.toThrow(/Unit missing not found/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  // ── T-INV-SYNC: a unit takes at most ONE active booking ────────────────
  // The partial unique index one_active_booking_per_unit is the hard
  // guarantee; these cover the readable 409s in front of it.

  it('409s when the unit is already held by another booking', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'HOLD',
    });

    await expect(
      service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' }),
    ).rejects.toThrow(/cannot take a new booking/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  it('409s when the unit is SOLD', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'SOLD',
    });

    await expect(
      service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' }),
    ).rejects.toThrow(/cannot take a new booking/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  // 2026-12-08 (owner): "make sure telecaller can do both telecaller and
  // sales_exec work". Creating a booking is initiating one, which is exec work,
  // so the telecaller is IN now. Approving stays ADMIN/OWNER - pinned below.
  it('allows TELECALLER to initiate a booking (2026-12-08)', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'AVAILABLE',
      price: { toString: () => '5000000.00' },
      buildupSqft: { toString: () => '1250.00' },
    });
    client.booking.create.mockResolvedValue({
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      status: 'HOLD',
      approvedById: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    const result = await service.create(makeActor({ role: 'TELECALLER', sub: 'tc-1' }), {
      leadId: 'lead-1',
      unitId: 'unit-1',
    });

    expect(result.status).toBe('HOLD');
    expect(client.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 'tc-1', status: 'HOLD' }),
      }),
    );
  });

  // ── T-BOOK-LEADSYNC: the lead must be negotiable, and it must stay in step
  // ── with the booking.
  it('409s when the lead is still NEW (booking would skip the sales process)', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEW',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });

    await expect(
      service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' }),
    ).rejects.toThrow(/can only start from/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  it('409s when the lead is LOST (reviving is a deliberate act)', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'LOST',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });

    await expect(
      service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' }),
    ).rejects.toThrow(/can only start from/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  // ── T-BOOKING-AMOUNT-FROM-UNIT (2026-09-16, owner ruling) ─────────────────
  // "the price is the price": the booking total comes from the selected unit, and
  // the SERVER is the authority. Before this, `dto.amount` was written straight
  // through, so the client decided the figure - and every existing booking in the
  // database disagreed with its unit.
  it('derives the amount from the unit price, ignoring what the client sent', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'AVAILABLE',
      price: { toString: () => '4250000.00' },
    });
    client.booking.create.mockResolvedValue({
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'mgr-1',
      amount: { toString: () => '4250000.00' },
      listAmount: { toString: () => '4250000.00' },
      tokenAmount: null,
      status: 'HOLD',
      approvedById: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'Mgr 1' },
      approvedBy: null,
    });

    await service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' });

    // The write carries the UNIT price, formatted as a Decimal string.
    expect(client.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: '4250000.00' }),
      }),
    );
  });

  describe('negotiated rate (owner ruling 2026-10-09)', () => {
    function arrange(client: ReturnType<typeof makeService>['client']) {
      client.lead.findUnique.mockResolvedValue({
        id: 'lead-1',
        state: 'NEGOTIATION',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      });
      client.unit.findUnique.mockResolvedValue({
        id: 'unit-1',
        unitNumber: 'A-101',
        status: 'AVAILABLE',
        price: { toString: () => '5000000.00' },
        buildupSqft: { toString: () => '1250.00' },
      });
      client.booking.create.mockResolvedValue({
        id: 'b-1',
        leadId: 'lead-1',
        unitId: 'unit-1',
        userId: 'mgr-1',
        amount: { toString: () => '4750000.00' },
        listAmount: { toString: () => '5000000.00' },
        negotiatedRate: { toString: () => '3800.00' },
        negotiatedAmount: { toString: () => '4750000.00' },
        tokenAmount: null,
        status: 'HOLD',
        approvedById: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        lead: { name: 'Lead 1' },
        unit: { unitNumber: 'A-101' },
        user: { name: 'Mgr 1' },
        approvedBy: null,
      });
    }

    it('derives amount = buildup sq.ft x negotiated rate and keeps the list amount', async () => {
      const { service, client } = makeService();
      arrange(client);
      const result = await service.create(makeActor(), {
        leadId: 'lead-1',
        unitId: 'unit-1',
        negotiatedRate: 3800,
      });
      // 1250 sq.ft x 3800 = 4,750,000, against a 5,000,000 list price.
      expect(client.booking.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            amount: '4750000.00',
            listAmount: '5000000.00',
            negotiatedRate: '3800.00',
            negotiatedAmount: '4750000.00',
          }),
        }),
      );
      expect(result.negotiatedAmount).toBe('4750000.00');
      expect(result.listAmount).toBe('5000000.00');
      expect(client.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'booking.create',
            after: expect.objectContaining({
              listAmount: '5000000.00',
              negotiatedAmount: '4750000.00',
            }),
          }),
        }),
      );
    });

    it('without a rate: amount is the list amount and no negotiated fields are written', async () => {
      const { service, client } = makeService();
      arrange(client);
      await service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' });
      const data = (client.booking.create.mock.calls[0]?.[0] as { data: Record<string, unknown> })
        .data;
      expect(data['amount']).toBe('5000000.00');
      expect(data['listAmount']).toBe('5000000.00');
      expect(data).not.toHaveProperty('negotiatedRate');
      expect(data).not.toHaveProperty('negotiatedAmount');
    });

    it('rejects a token larger than the NEGOTIATED total', async () => {
      const { service, client } = makeService();
      arrange(client);
      await expect(
        service.create(makeActor(), {
          leadId: 'lead-1',
          unitId: 'unit-1',
          negotiatedRate: 3800,
          // above 4.75M negotiated, below the 5M list price
          tokenAmount: 4_900_000,
        }),
      ).rejects.toThrow(/cannot be more than the booking total/i);
      expect(client.booking.create).not.toHaveBeenCalled();
    });

    it('rejects a negotiation that would exceed the booking cap', async () => {
      const { service, client } = makeService();
      arrange(client);
      await expect(
        service.create(makeActor(), {
          leadId: 'lead-1',
          unitId: 'unit-1',
          negotiatedRate: 5_000_000,
        }),
      ).rejects.toThrow(/exceeds the booking cap/);
      expect(client.booking.create).not.toHaveBeenCalled();
    });

    it('rejects a rate when the unit has no usable buildup sq.ft', async () => {
      const { service, client } = makeService();
      arrange(client);
      client.unit.findUnique.mockResolvedValue({
        id: 'unit-1',
        unitNumber: 'A-101',
        status: 'AVAILABLE',
        price: { toString: () => '5000000.00' },
        buildupSqft: { toString: () => '0' },
      });
      await expect(
        service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1', negotiatedRate: 3800 }),
      ).rejects.toThrow(/Cannot compute the negotiated total/);
      expect(client.booking.create).not.toHaveBeenCalled();
    });
  });

  it('refuses to book a unit that has no usable price', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'AVAILABLE',
      price: { toString: () => '0' },
    });

    // A zero/priceless unit cannot produce an amount, and booking it at 0 would
    // be worse than failing: the figure would look deliberate.
    await expect(
      service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' }),
    ).rejects.toThrow(/no usable price/);
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  it('409s when the unique index fires (concurrent create won the race)', async () => {
    const { service, client } = makeService();
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      status: 'AVAILABLE',
      // T-BOOKING-AMOUNT-FROM-UNIT (2026-09-16): the server derives the booking
      // amount from this price, so the fixture must provide one.
      price: { toString: () => '5000000.00' },
      buildupSqft: { toString: () => '1250.00' },
    });
    client.booking.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`unitId`)',
        { code: 'P2002', clientVersion: '7.10.0' },
      ),
    );

    await expect(
      service.create(makeActor(), { leadId: 'lead-1', unitId: 'unit-1' }),
    ).rejects.toThrow(/already has an active booking/);
  });
});

// ─── transition - state machine + audit row ──────────────────────────

describe('transition - advance booking state', () => {
  it('HOLD → TOKEN: succeeds, audit row written, no approvedBy change', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      // T-TOKEN-GATE: approval requires the token amount to be recorded.
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    // T-BOOK-ROLES: SALES_EXEC initiates a booking (DESIGN.md §4 ✅).
    // This test previously used TELECALLER, which was asserting the missing
    // role gate rather than the intended behaviour.
    const result = await service.transition(
      makeActor({ role: 'SALES_EXEC', sub: 'se-1' }),
      'b-1',
      // T-TOKEN-GATE: the amount is now part of the move into TOKEN.
      { toStatus: 'TOKEN', tokenAmount: 500_000 },
    );
    expect(result.status).toBe('TOKEN');
    // T-TOKEN-GATE: `data` now also carries the amount, in the SAME update as the
    // status - so "token received" and "how much" can never be recorded apart.
    // The OLD expectation was `data: { status: 'TOKEN' }` with nothing else,
    // which is exactly the state this change removes.
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'TOKEN', tokenAmount: '500000.00' },
      }),
    );
    expect(client.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'booking.transition',
          before: { status: 'HOLD' },
          after: { status: 'TOKEN', approvedById: null },
        }),
      }),
    );
  });

  it('TOKEN → APPROVED: only ADMIN/OWNER, sets approvedById', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: { toString: () => '100000.00' },
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'APPROVED',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: { toString: () => '100000.00' },
      approvedById: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: { name: 'Admin 1' },
    });

    const result = await service.transition(makeActor({ role: 'ADMIN', sub: 'admin-1' }), 'b-1', {
      toStatus: 'APPROVED',
    });
    expect(result.status).toBe('APPROVED');
    expect(result.approvedById).toBe('admin-1');
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ approvedById: 'admin-1' }),
      }),
    );
    // T-INV-SYNC: the unit SOLD transition is applied by the DB trigger.
    expect(client.unit.update).not.toHaveBeenCalled();
  });

  it('TOKEN → APPROVED: rejects TELECALLER (not ADMIN/OWNER)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    await expect(
      service.transition(makeActor({ role: 'TELECALLER', sub: 'tc-1' }), 'b-1', {
        toStatus: 'APPROVED',
      }),
    ).rejects.toThrow(/Only ADMIN\/OWNER can approve/);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  // ── Approval revoked from MANAGER (owner decision, 2026-09-24) ──────────
  // The gate previously allowed MANAGER (DESIGN.md §4 then said ✅ "in team").
  // Approval is now ADMIN/OWNER only, so both outcomes must refuse a manager -
  // APPROVED and REJECTED are the same decision and are gated together.
  it('TOKEN → APPROVED: rejects MANAGER (approval is ADMIN/OWNER only)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    await expect(
      service.transition(makeActor({ role: 'MANAGER', sub: 'mgr-1' }), 'b-1', {
        toStatus: 'APPROVED',
      }),
    ).rejects.toThrow(/Only ADMIN\/OWNER can approve/);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('TOKEN → REJECTED: rejects MANAGER (the negative outcome is the same decision)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    await expect(
      service.transition(makeActor({ role: 'MANAGER', sub: 'mgr-1' }), 'b-1', {
        toStatus: 'REJECTED',
        reason: 'unit not available for the quoted price',
      } as never),
    ).rejects.toThrow(/Only ADMIN\/OWNER can approve/);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('HOLD → TOKEN: MANAGER may still initiate (approval revocation must not over-tighten)', async () => {
    // Guards against over-tightening: revoking approval must NOT revoke the
    // initiate step, which the matrix still grants Manager.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    const result = await service.transition(makeActor({ role: 'MANAGER', sub: 'mgr-1' }), 'b-1', {
      toStatus: 'TOKEN',
      tokenAmount: 500_000,
    });
    expect(result.status).toBe('TOKEN');
  });

  // ── T-BOOK-ROLES (2026-09-15): the two role-gate defects ────────────────
  // Defect 1: OWNER was rejected from approving (literal `!== 'ADMIN'` check)
  // even though DESIGN.md §4 grants Super Admin ✅ and the UI shows OWNER the
  // Approve button. The gate now uses the shared isAdminClass() helper.
  // Defect 2: HOLD → TOKEN (and booking create) had NO role gate, so a
  // TELECALLER who owned the lead could initiate a booking - matrix says ❌.

  it('TOKEN → APPROVED: OWNER can approve (isAdminClass, not a literal ADMIN check)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      // T-TOKEN-GATE: approval requires the token amount to be recorded, so this
      // row carries one to reach the role-gate assertion being tested.
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'APPROVED',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      // Echoed consistently with the row we approved (which now records a token).
      tokenAmount: { toString: () => '500000.00' },
      approvedById: 'owner-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: { name: 'Owner 1' },
    });

    const result = await service.transition(makeActor({ role: 'OWNER', sub: 'owner-1' }), 'b-1', {
      toStatus: 'APPROVED',
    });

    expect(result.status).toBe('APPROVED');
    expect(result.approvedById).toBe('owner-1');
  });

  it('rejects REJECTED from a plain TELECALLER (approval is MANAGER/ADMIN/OWNER)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    await expect(
      service.transition(makeActor({ role: 'TELECALLER', sub: 'tc-1' }), 'b-1', {
        toStatus: 'REJECTED',
        reason: 'not interested',
      }),
    ).rejects.toThrow(/can approve or reject/);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('HOLD → TOKEN: allows TELECALLER (initiating is exec work, 2026-12-08)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    // The transition returns the updated row, so the update must resolve with
    // the TOKEN shape - same fixture the exec case uses.
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });

    await service.transition(
      makeActor({ role: 'TELECALLER', sub: 'tc-1' }),
      'b-1',
      // Amount supplied so the ONLY thing this can fail on is the ROLE gate -
      // otherwise the token-amount rule would mask what is being tested.
      { toStatus: 'TOKEN', tokenAmount: 500_000 },
    );
    expect(client.booking.update).toHaveBeenCalled();
  });

  it('rejects illegal transition (HOLD → APPROVED not allowed)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    await expect(service.transition(makeActor(), 'b-1', { toStatus: 'APPROVED' })).rejects.toThrow(
      /Cannot transition/,
    );
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('rejects transition from a terminal state', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'CANCELLED',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      approvedById: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    });
    await expect(service.transition(makeActor(), 'b-1', { toStatus: 'TOKEN' })).rejects.toThrow(
      /terminal/,
    );
  });

  it('returns 404 when the booking does not exist', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(null);
    await expect(service.transition(makeActor(), 'missing', { toStatus: 'TOKEN' })).rejects.toThrow(
      /Booking missing not found/,
    );
  });
});

// ─── list - role scoping + status filter ──────────────────────────────

describe('list - role-scoped query with status filter', () => {
  it('passes status filter through to the where clause', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.team.findMany.mockResolvedValue([{ id: 'team-mgr' }]);
    client.booking.findMany.mockResolvedValue([]);
    client.booking.count.mockResolvedValue(0);
    await service.list(makeActor(), {
      status: 'HOLD',
      limit: 10,
      offset: 0,
    });
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: 'HOLD' }),
      }),
    );
  });

  it('MANAGER narrows by every team they lead', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.team.findMany.mockResolvedValue([{ id: 'team-mgr' }]);
    client.booking.findMany.mockResolvedValue([]);
    client.booking.count.mockResolvedValue(0);
    await service.list(makeActor(), { limit: 50, offset: 0 });
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lead: { teamId: { in: ['team-mgr'] } },
        }),
      }),
    );
  });

  it('MANAGER leading multiple teams narrows by ALL of them', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.team.findMany.mockResolvedValue([{ id: 'team-mgr' }, { id: 'team-mgr-2' }]);
    client.booking.findMany.mockResolvedValue([]);
    client.booking.count.mockResolvedValue(0);
    await service.list(makeActor(), { limit: 50, offset: 0 });
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lead: { teamId: { in: ['team-mgr', 'team-mgr-2'] } },
        }),
      }),
    );
  });

  it('TELECALLER narrows by own userId via parent Lead.ownerId', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findMany.mockResolvedValue([]);
    client.booking.count.mockResolvedValue(0);
    await service.list(makeActor({ role: 'TELECALLER', sub: 'tc-1' }), {
      limit: 50,
      offset: 0,
    });
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lead: { ownerId: 'tc-1' },
        }),
      }),
    );
  });

  it('passes search through to the parent Lead name/phone filter', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findMany.mockResolvedValue([]);
    client.booking.count.mockResolvedValue(0);
    await service.list(makeActor(), {
      search: 'priya',
      limit: 10,
      offset: 0,
    });
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lead: expect.objectContaining({
            OR: [
              { name: { contains: 'priya', mode: 'insensitive' } },
              { phone: { contains: 'priya' } },
            ],
          }),
        }),
      }),
    );
  });

  it('merges search with staff role scoping (TELECALLER)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findMany.mockResolvedValue([]);
    client.booking.count.mockResolvedValue(0);
    await service.list(makeActor({ role: 'TELECALLER', sub: 'tc-1' }), {
      search: 'priya',
      limit: 10,
      offset: 0,
    });
    expect(client.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lead: expect.objectContaining({
            ownerId: 'tc-1',
            OR: [
              { name: { contains: 'priya', mode: 'insensitive' } },
              { phone: { contains: 'priya' } },
            ],
          }),
        }),
      }),
    );
  });
});

// ─── update - edit editable fields + audit row ────────────────────────

describe('update - edit booking fields', () => {
  function bookingRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: { toString: () => '100000.00' },
      status: 'HOLD',
      approvedById: null,
      notes: 'old note',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
      ...overrides,
    };
  }

  it('updates amount/tokenAmount/notes and writes an audit row', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(bookingRow());
    client.booking.update.mockResolvedValue(
      bookingRow({
        amount: { toString: () => '6000000.00' },
        listAmount: { toString: () => '6000000.00' },
        tokenAmount: { toString: () => '200000.00' },
        notes: 'new note',
      }),
    );

    const result = await service.update(makeActor(), 'b-1', {
      amount: 6_000_000,
      tokenAmount: 200_000,
      notes: 'new note',
    });

    expect(result.amount).toBe('6000000.00');
    expect(result.tokenAmount).toBe('200000.00');
    expect(result.notes).toBe('new note');
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'b-1' },
        data: expect.objectContaining({
          amount: '6000000.00',
          tokenAmount: '200000.00',
          notes: 'new note',
        }),
      }),
    );
    expect(client.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'booking.update',
          entityType: 'Booking',
          before: expect.objectContaining({ amount: '5000000.00' }),
          after: expect.objectContaining({ amount: '6000000.00' }),
        }),
      }),
    );
  });

  it('clears tokenAmount when null is passed', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(bookingRow());
    client.booking.update.mockResolvedValue(bookingRow({ tokenAmount: null, notes: 'old note' }));

    await service.update(makeActor(), 'b-1', { tokenAmount: null });

    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tokenAmount: null }),
      }),
    );
  });

  it('returns 404 when the booking does not exist', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(null);
    await expect(service.update(makeActor(), 'missing', { amount: 5_000_000 })).rejects.toThrow(
      /Booking missing not found/,
    );
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE: the UPDATE audit row records an operator-supplied reason', async () => {
    // A MONEY write must be attributable. Before this, update() could only write
    // a generated "updated by <email>" string, so correcting amount/tokenAmount
    // carried no reference to WHICH bank entry or receipt the figure came from -
    // the difference between a correction and a silent edit.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(bookingRow());
    client.booking.update.mockResolvedValue(
      bookingRow({ tokenAmount: { toString: () => '1112.00' } }),
    );

    await service.update(makeActor({ role: 'ADMIN' }), 'b-1', {
      tokenAmount: 1112,
      reason: 'bank ref 1234',
    } as never);

    const auditCall = client.auditLog.create.mock.calls.at(-1)?.[0] as
      { data: { reason: string; action: string } } | undefined;
    // The operator's words, NOT the generated fallback.
    expect(auditCall?.data.reason).toBe('bank ref 1234');
  });

  it('T-TOKEN-GATE: an UPDATE with no reason still audits (generated fallback)', async () => {
    // `reason` is optional - a notes-only edit has nothing to explain - but the
    // audit row must always exist.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(bookingRow());
    client.booking.update.mockResolvedValue(
      bookingRow({ tokenAmount: { toString: () => '1112.00' } }),
    );

    await service.update(makeActor({ role: 'ADMIN' }), 'b-1', { tokenAmount: 1112 } as never);

    const auditCall = client.auditLog.create.mock.calls.at(-1)?.[0] as
      { data: { reason: string } } | undefined;
    expect(auditCall?.data.reason).toMatch(/updated by/);
  });

  it('T-TOKEN-GATE: create() REFUSES a token above the unit price (service, not just DTO)', async () => {
    // `create()` wrote dto.tokenAmount straight through, so the cap held only for
    // callers that passed through the Zod schema. A direct service call, an older
    // client, or a seed script could create a booking whose token exceeded its own
    // total - the exact shape that reached production (B-103: 16525612 against a
    // 6050000 unit). The service owns the amount invariant already; the token is
    // the same kind of money rule and now lives in the same place.
    const { service, client } = makeServiceWithLeadSync();
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'B-103',
      price: { toString: () => '6050000' },
      status: 'AVAILABLE',
    });

    await expect(
      service.create(makeActor(), {
        leadId: 'lead-1',
        unitId: 'unit-1',
        amount: 6050000,
        tokenAmount: 16525612,
      } as never),
    ).rejects.toThrow(/cannot be more than the booking total/i);

    // Nothing was written: the guard runs BEFORE the insert, so no booking exists
    // to leak into the unit's derived status.
    expect(client.booking.create).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE: create() ACCEPTS a token equal to the total', async () => {
    // A full payment is still a payment; the rule is "not greater", not "less".
    const { service, client } = makeServiceWithLeadSync();
    client.unit.findUnique.mockResolvedValue({
      id: 'unit-1',
      unitNumber: 'A-101',
      price: { toString: () => '5000000' },
      status: 'AVAILABLE',
    });
    client.booking.create.mockResolvedValue({
      id: 'b-new',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: { toString: () => '5000000.00' },
      status: 'HOLD',
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });

    await expect(
      service.create(makeActor(), {
        leadId: 'lead-1',
        unitId: 'unit-1',
        amount: 5000000,
        tokenAmount: 5000000,
      } as never),
    ).resolves.toBeDefined();
  });
});

// ─── delete - admin-only + unit free + audit row ─────────────────────

describe('delete - remove a booking (ADMIN/OWNER only)', () => {
  function bookingRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      tokenAmount: null,
      status: 'HOLD',
      approvedById: null,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
      ...overrides,
    };
  }

  it("deletes the booking (unit recompute is the trigger's job)", async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(bookingRow());
    client.booking.delete.mockResolvedValue({ id: 'b-1' });

    const result = await service.delete(makeActor({ role: 'ADMIN' }), 'b-1');

    expect(result).toEqual({ id: 'b-1' });
    expect(client.booking.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'b-1' } }),
    );
    // T-INV-SYNC: freeing the unit moved to the AFTER DELETE trigger.
    expect(client.unit.update).not.toHaveBeenCalled();
    expect(client.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'booking.delete',
          entityType: 'Booking',
        }),
      }),
    );
  });

  it('does not touch the unit itself - the trigger owns that write', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(bookingRow());
    client.booking.delete.mockResolvedValue({ id: 'b-1' });

    await service.delete(makeActor({ role: 'ADMIN' }), 'b-1');

    expect(client.unit.update).not.toHaveBeenCalled();
    expect(client.booking.count).not.toHaveBeenCalled();
  });

  it('rejects TELECALLER (not ADMIN/OWNER)', async () => {
    const { service, client } = makeServiceWithLeadSync();
    await expect(
      service.delete(makeActor({ role: 'TELECALLER', sub: 'tc-1' }), 'b-1'),
    ).rejects.toThrow(/Only ADMIN\/OWNER/);
    expect(client.booking.delete).not.toHaveBeenCalled();
  });

  it('returns 404 when the booking does not exist', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(null);
    await expect(service.delete(makeActor({ role: 'ADMIN' }), 'missing')).rejects.toThrow(
      /Booking missing not found/,
    );
    expect(client.booking.delete).not.toHaveBeenCalled();
  });
});

// ─── T-BOOK-LEADSYNC: the lead follows its bookings ─────────────────────────
//
// The sync runs inside the same transaction as the booking write, so these
// assert on `lead.update` (the observable side effect). Direction guard: an
// ordinary progression is forward-only, a cancel/reject is an explicit release.

describe('T-BOOK-LEADSYNC - lead.state follows the booking', () => {
  function transitioningRow(from: string) {
    return {
      id: 'b-1',
      status: from,
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      // T-TOKEN-GATE: a TOKEN booking must carry a recorded amount, or approval
      // is refused (owner instruction). These tests exercise the LEAD SYNC and
      // the role gate, so the row has to satisfy the token rule to reach them.
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
    };
  }

  function syncService() {
    const made = makeService();
    made.client.auditLog.create.mockResolvedValue({ id: 'a-1' });
    return made;
  }

  it('APPROVED advances the lead to WON', async () => {
    const { service, client } = syncService();
    client.booking.findUnique.mockResolvedValue(transitioningRow('TOKEN'));
    client.booking.update.mockResolvedValue(transitioningRow('APPROVED'));
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'BOOKING_INITIATED',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.booking.findMany.mockResolvedValue([{ status: 'APPROVED' }]);

    // Approval is ADMIN/OWNER only (2026-09-24); makeActor() defaults to
    // MANAGER, so this lead-sync assertion must use an admin actor. The test's
    // subject is the lead.state sync, not the role gate.
    await service.transition(makeActor({ role: 'ADMIN', sub: 'admin-1' }), 'b-1', {
      toStatus: 'APPROVED',
    });

    expect(client.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'lead-1' }, data: { state: 'WON' } }),
    );
  });

  it('TOKEN advances the lead to BOOKING_INITIATED', async () => {
    const { service, client } = syncService();
    client.booking.findUnique.mockResolvedValue(transitioningRow('HOLD'));
    client.booking.update.mockResolvedValue(transitioningRow('TOKEN'));
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'NEGOTIATION',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.booking.findMany.mockResolvedValue([{ status: 'TOKEN' }]);

    await service.transition(makeActor({ role: 'SALES_EXEC', sub: 'se-1' }), 'b-1', {
      toStatus: 'TOKEN',
      tokenAmount: 500_000,
    });

    expect(client.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { state: 'BOOKING_INITIATED' } }),
    );
  });

  it('CANCELLED releases the lead back to NEGOTIATION even from WON', async () => {
    const { service, client } = syncService();
    client.booking.findUnique.mockResolvedValue(transitioningRow('APPROVED'));
    client.booking.update.mockResolvedValue(transitioningRow('CANCELLED'));
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'WON',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.booking.findMany.mockResolvedValue([{ status: 'CANCELLED' }]);

    await service.transition(makeActor({ role: 'ADMIN', sub: 'a-1' }), 'b-1', {
      toStatus: 'CANCELLED',
      reason: 'customer backed out',
    });

    expect(client.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { state: 'NEGOTIATION' } }),
    );
  });

  it('a stale extra HOLD cannot regress a WON lead on an ordinary transition', async () => {
    const { service, client } = syncService();
    client.booking.findUnique.mockResolvedValue(transitioningRow('TOKEN'));
    client.booking.update.mockResolvedValue(transitioningRow('APPROVED'));
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'WON',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    // Target is WON (approved booking wins) and the lead is already WON - the
    // sync must be a complete no-op, not a write.
    client.booking.findMany.mockResolvedValue([{ status: 'APPROVED' }, { status: 'CANCELLED' }]);

    await service.transition(makeActor({ role: 'ADMIN', sub: 'admin-1' }), 'b-1', {
      toStatus: 'APPROVED',
    });

    expect(client.lead.update).not.toHaveBeenCalled();
  });

  it('deleting the last booking re-syncs the lead to NEGOTIATION', async () => {
    const { service, client } = syncService();
    client.booking.findUnique.mockResolvedValue(transitioningRow('HOLD'));
    client.booking.delete.mockResolvedValue({ id: 'b-1' });
    client.lead.findUnique.mockResolvedValue({
      id: 'lead-1',
      state: 'WON',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    });
    client.booking.findMany.mockResolvedValue([]);

    await service.delete(makeActor({ role: 'ADMIN' }), 'b-1');

    expect(client.lead.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { state: 'NEGOTIATION' } }),
    );
  });
});

// T-BOOK-REASON: a CANCELLED/REJECTED transition must carry an operator-supplied
// reason. The DTO's comment always claimed this, but `reason` was merely
// `.optional()` and the service never checked - verified live: a cancel with NO
// reason (and one with only whitespace) both succeeded and the audit row stored
// the generated "Booking HOLD -> CANCELLED by <email>" placeholder instead of a
// real justification.
describe('transition - a reason is required for CANCELLED/REJECTED', () => {
  function makeCancelService(from: 'HOLD' | 'TOKEN') {
    // makeServiceWithLeadSync() already seeds booking.findMany + the lead read
    // that syncLeadState needs; a bare makeService() leaves lead.findUnique
    // resolving undefined and the sync throws before the assertion.
    const made = makeServiceWithLeadSync();
    made.client.booking.findUnique.mockResolvedValue({
      id: 'bk1',
      status: from,
      leadId: 'ld1',
      unitId: 'un1',
      userId: 'u-1',
      // T-TOKEN-GATE cap: the total must be a realistic figure - a token cannot
      // exceed it, and these tests use token amounts in the lakhs.
      amount: '5000000.00',
      listAmount: '5000000.00',
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: { name: 'Manager' },
    });
    made.client.booking.update.mockResolvedValue({
      id: 'bk1',
      status: 'CANCELLED',
      leadId: 'ld1',
      unitId: 'un1',
      userId: 'u-1',
      amount: '1000.00',
      listAmount: '1000.00',
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: { name: 'Manager' },
    });
    made.client.auditLog.create.mockResolvedValue({ id: 'a-1' });
    return made;
  }

  it('rejects CANCELLED with no reason at all', async () => {
    const { service, client } = makeCancelService('HOLD');
    await expect(
      service.transition(makeActor({ role: 'OWNER' }), 'bk1', { toStatus: 'CANCELLED' } as never),
    ).rejects.toThrow(/reason is required/i);
    // The write must not have happened.
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('rejects CANCELLED with a whitespace-only reason', async () => {
    const { service, client } = makeCancelService('HOLD');
    await expect(
      service.transition(makeActor({ role: 'OWNER' }), 'bk1', {
        toStatus: 'CANCELLED',
        reason: '   ',
      } as never),
    ).rejects.toThrow(/reason is required/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('rejects REJECTED with no reason', async () => {
    const { service } = makeCancelService('TOKEN');
    // Rejection is an approval decision -> ADMIN/OWNER (2026-09-24). The
    // subject here is the reason requirement, which is checked AFTER the role
    // gate, so the actor must clear the gate for the reason rule to be reached.
    await expect(
      service.transition(makeActor({ role: 'ADMIN' }), 'bk1', { toStatus: 'REJECTED' } as never),
    ).rejects.toThrow(/reason is required/i);
  });

  it('accepts CANCELLED with a real reason and stores it verbatim in the audit', async () => {
    const { service, client } = makeCancelService('HOLD');
    await service.transition(makeActor({ role: 'OWNER' }), 'bk1', {
      toStatus: 'CANCELLED',
      reason: 'customer backed out',
    } as never);
    const auditArg = client.auditLog.create.mock.calls.at(-1)?.[0] as {
      data: { reason: string };
    };
    expect(auditArg.data.reason).toBe('customer backed out');
  });

  it('still allows a forward move with NO reason (HOLD -> TOKEN)', async () => {
    // T-TOKEN-GATE does not change the REASON rule (only CANCELLED/REJECTED need
    // one). The amount is now required, so it is supplied here - the point of
    // this test is that no REASON is demanded.
    const { service } = makeCancelService('HOLD');
    await expect(
      service.transition(makeActor({ role: 'MANAGER' }), 'bk1', {
        toStatus: 'TOKEN',
        tokenAmount: 500_000,
      } as never),
    ).resolves.toBeDefined();
  });

  it('T-TOKEN-GATE: refuses HOLD -> TOKEN when no amount is given and none is stored', async () => {
    // The invariant the service enforces itself, so a direct service call (or an
    // older client that predates the DTO rule) cannot mark a token received with
    // nothing recorded to verify it.
    const { service, client } = makeCancelService('HOLD');
    client.booking.findUnique.mockResolvedValue({
      id: 'bk1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4200000.00' },
      listAmount: { toString: () => '4200000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'MANAGER' }), 'bk1', { toStatus: 'TOKEN' } as never),
    ).rejects.toThrow(/token amount is required/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE: accepts HOLD -> TOKEN when an amount is ALREADY stored', async () => {
    // The tolerant half, and the reason the rule is not simply "always send one":
    // `CreateBookingDto` can record a token at HOLD time, so a stored positive
    // amount already satisfies the invariant. The rule is that one must EXIST.
    const { service, client } = makeCancelService('HOLD');
    client.booking.findUnique.mockResolvedValue({
      id: 'bk1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4200000.00' },
      listAmount: { toString: () => '4200000.00' },
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'MANAGER' }), 'bk1', { toStatus: 'TOKEN' } as never),
    ).resolves.toBeDefined();
  });

  it('T-TOKEN-GATE: writes the amount in the SAME update as the status', async () => {
    // The two can never drift into "TOKEN with no amount" if they are one write.
    const { service, client } = makeCancelService('HOLD');
    client.booking.findUnique.mockResolvedValue({
      id: 'bk1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4200000.00' },
      listAmount: { toString: () => '4200000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await service.transition(makeActor({ role: 'MANAGER' }), 'bk1', {
      toStatus: 'TOKEN',
      tokenAmount: 750_000,
    } as never);
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'TOKEN', tokenAmount: '750000.00' }),
      }),
    );
  });

  it('T-TOKEN-GATE cap: transition refuses a token LARGER than the booking total', async () => {
    // Owner instruction: "if tokenAmount provided that shouldn't be greater than
    // totalAmount". On a transition the total is not in the payload, so this
    // compares against the STORED row - the DTO cannot see it.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'MANAGER' }), 'b-1', {
        toStatus: 'TOKEN',
        tokenAmount: 5_000_000,
      } as never),
    ).rejects.toThrow(/cannot be more than the booking total/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE cap: a token EQUAL to the total is allowed', async () => {
    // A full payment is still a payment; the rule is "not greater", not "less".
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: { toString: () => '4100000.00' },
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'MANAGER' }), 'b-1', {
        toStatus: 'TOKEN',
        tokenAmount: 4_100_000,
      } as never),
    ).resolves.toBeDefined();
  });

  it('T-TOKEN-GATE cap: an EDIT refuses a token above the stored total', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'HOLD',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.update(makeActor({ role: 'ADMIN' }), 'b-1', { tokenAmount: 5_000_000 } as never),
    ).rejects.toThrow(/cannot be more than the booking total/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE cap: lowering the TOTAL below an existing token is refused', async () => {
    // The other direction, and the one a per-field check alone would miss: a
    // booking could otherwise be edited into "token 5L of a 4L unit" one field at
    // a time.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: { toString: () => '4000000.00' },
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.update(makeActor({ role: 'ADMIN' }), 'b-1', { amount: 3_000_000 } as never),
    ).rejects.toThrow(/cannot be more than the booking total/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE: does NOT approve a booking with no token amount recorded', async () => {
    // Owner instruction 2026-09-28: "Don't approve booking without token amount".
    // TOKEN -> APPROVED was reachable on a booking whose tokenAmount was NULL -
    // exactly the rows the old transition produced - which closed the deal with
    // the payment permanently unrecorded.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'ADMIN' }), 'b-1', { toStatus: 'APPROVED' } as never),
    ).rejects.toThrow(/token amount must be recorded/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE: a ZERO token amount does not count - approval still refused', async () => {
    // 0 is not a received payment. The guard tests `> 0`, not `!== null`, so a
    // zeroed column cannot be used to slip an approval through.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: { toString: () => '0.00' },
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'ADMIN' }), 'b-1', { toStatus: 'APPROVED' } as never),
    ).rejects.toThrow(/token amount must be recorded/i);
  });

  it('T-TOKEN-GATE: approving WITH a recorded amount still works', async () => {
    // The guard must block only the defect. Once the money is on the booking the
    // approval is exactly what should happen - and it sets approvedById.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    // The visit cascade reads updated.leadId, so the update must echo a full row.
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'APPROVED',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: { toString: () => '500000.00' },
      approvedById: 'admin-1',
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await service.transition(makeActor({ role: 'ADMIN', sub: 'admin-1' }), 'b-1', {
      toStatus: 'APPROVED',
    } as never);
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'APPROVED', approvedById: 'admin-1' }),
      }),
    );
  });

  it('T-TOKEN-GATE: rejecting is NOT blocked by a missing amount', async () => {
    // Rejecting does not assert a payment, so it must stay available even on a
    // booking whose amount is missing - otherwise such a booking could never
    // leave TOKEN at all, including by the honest route.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      status: 'REJECTED',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4100000.00' },
      listAmount: { toString: () => '4100000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-103' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.transition(makeActor({ role: 'ADMIN' }), 'b-1', {
        toStatus: 'REJECTED',
        reason: 'payment never arrived',
      } as never),
    ).resolves.toBeDefined();
  });

  it('T-TOKEN-GATE: an edit cannot CLEAR the token amount on a TOKEN booking', async () => {
    // The repair for an existing NULL-amount row is made from the bookings EDIT
    // form (the only UI that writes tokenAmount). Without this guard the same
    // form would clear it again, silently undoing the repair - and re-creating
    // the anomaly where a booking is marked received with nothing to verify.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4200000.00' },
      listAmount: { toString: () => '4200000.00' },
      tokenAmount: { toString: () => '500000.00' },
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await expect(
      service.update(makeActor({ role: 'ADMIN' }), 'b-1', { tokenAmount: null } as never),
    ).rejects.toThrow(/cannot be cleared/i);
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('T-TOKEN-GATE: an edit can still CORRECT the amount on a TOKEN booking', async () => {
    // Only removal is blocked. Correcting a wrong figure must remain possible -
    // that is exactly how a missing amount gets fixed.
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: 'TOKEN',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4200000.00' },
      listAmount: { toString: () => '4200000.00' },
      tokenAmount: null,
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    client.booking.update.mockResolvedValue({
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'u-1',
      userId: 'tc-1',
      amount: { toString: () => '4200000.00' },
      listAmount: { toString: () => '4200000.00' },
      tokenAmount: { toString: () => '777000.00' },
      status: 'TOKEN',
      approvedById: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lead: { name: 'L' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC' },
      approvedBy: null,
    });
    await service.update(makeActor({ role: 'ADMIN' }), 'b-1', { tokenAmount: 777000 } as never);
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tokenAmount: '777000.00' }),
      }),
    );
  });

  it('T-TOKEN-GATE: a zero amount is refused even when one is sent', async () => {
    const { service } = makeCancelService('HOLD');
    await expect(
      service.transition(makeActor({ role: 'MANAGER' }), 'bk1', {
        toStatus: 'TOKEN',
        tokenAmount: 0,
      } as never),
    ).rejects.toThrow(/greater than zero/i);
  });
});

describe('resolveBookingPricing - pure derivation', () => {
  const base = { unitNumber: 'A-101', listAmount: 5_000_000, buildupSqft: 1250 };

  it('returns the list amount when un-negotiated', () => {
    expect(resolveBookingPricing({ ...base, negotiatedRate: null })).toEqual({
      amount: 5_000_000,
      negotiatedRate: null,
    });
  });

  it('returns buildup x rate when negotiated (above or below list)', () => {
    expect(resolveBookingPricing({ ...base, negotiatedRate: 3800 }).amount).toBe(4_750_000);
    expect(resolveBookingPricing({ ...base, negotiatedRate: 4200 }).amount).toBe(5_250_000);
  });

  it('throws for a zero/negative rate and for a zero buildup', () => {
    expect(() => resolveBookingPricing({ ...base, negotiatedRate: 0 })).toThrow(/negotiated total/);
    expect(() => resolveBookingPricing({ ...base, negotiatedRate: -5 })).toThrow(
      /negotiated total/,
    );
    expect(() => resolveBookingPricing({ ...base, buildupSqft: 0, negotiatedRate: 10 })).toThrow(
      /negotiated total/,
    );
  });
});

describe('update - negotiated rate edits', () => {
  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: 'b-1',
      leadId: 'lead-1',
      unitId: 'unit-1',
      userId: 'tc-1',
      amount: { toString: () => '5000000.00' },
      listAmount: { toString: () => '5000000.00' },
      negotiatedRate: null,
      negotiatedAmount: null,
      tokenAmount: null,
      status: 'HOLD',
      approvedById: null,
      notes: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lead: { name: 'Lead 1' },
      unit: { unitNumber: 'A-101' },
      user: { name: 'TC 1' },
      approvedBy: null,
      ...overrides,
    };
  }
  const unit = { unitNumber: 'A-101', buildupSqft: { toString: () => '1250.00' } };

  it('sets a rate: derives amount + negotiatedAmount server-side', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(row());
    client.unit.findUnique.mockResolvedValue(unit);
    client.booking.update.mockResolvedValue(row());
    await service.update(makeActor(), 'b-1', { negotiatedRate: 3800 });
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: '4750000.00',
          negotiatedRate: '3800.00',
          negotiatedAmount: '4750000.00',
        }),
      }),
    );
  });

  it('clearing the rate (null) falls back to the list amount', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(
      row({
        amount: { toString: () => '4750000.00' },
        negotiatedRate: { toString: () => '3800.00' },
        negotiatedAmount: { toString: () => '4750000.00' },
      }),
    );
    client.unit.findUnique.mockResolvedValue(unit);
    client.booking.update.mockResolvedValue(row());
    await service.update(makeActor(), 'b-1', { negotiatedRate: null });
    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: '5000000.00',
          negotiatedRate: null,
          negotiatedAmount: null,
        }),
      }),
    );
  });

  it('refuses a manual amount on a negotiated booking', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(
      row({ negotiatedRate: { toString: () => '3800.00' } }),
    );
    await expect(service.update(makeActor(), 'b-1', { amount: 1_000_000 })).rejects.toThrow(
      /negotiated rate/,
    );
    expect(client.booking.update).not.toHaveBeenCalled();
  });

  it('lowering the rate below an existing token is refused', async () => {
    const { service, client } = makeServiceWithLeadSync();
    client.booking.findUnique.mockResolvedValue(
      row({ tokenAmount: { toString: () => '4900000.00' } }),
    );
    client.unit.findUnique.mockResolvedValue(unit);
    await expect(service.update(makeActor(), 'b-1', { negotiatedRate: 3800 })).rejects.toThrow(
      /cannot be more than the booking total/i,
    );
    expect(client.booking.update).not.toHaveBeenCalled();
  });
});
