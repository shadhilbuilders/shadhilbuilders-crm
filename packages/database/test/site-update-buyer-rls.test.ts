// ────────────────────────────────────────────────────────────────────────────
// site_update_buyer(): the buyer of a villa, readable by whoever may photograph it
// (2026-11-30)
// ────────────────────────────────────────────────────────────────────────────
// Migration under test: 20261130150000_site_update_buyer.
//
// protects= the client-facing outcome of the 2026-11-29 role matrix. A MANAGER may
//           capture on an unassigned villa of a project they lead a team on, but
//           `booking_select_team` shows a booking to a manager only when they lead
//           the LEAD's team, so the buyer of such a villa was invisible and every
//           such site update was recorded SKIPPED_NO_BUYER: saved, never sent.
//           This function answers for the villa and nothing else.
// fails_when= the function returns a buyer to someone who may not capture on that
//           villa (a manager who only SITS on a team, an engineer on an unassigned
//           one, a buyer, another tenant), OR the Booking/Lead policies have been
//           widened alongside it - which would make the manager's Bookings screen
//           a browse surface this change never asked for.
// no_claim= nothing about the service path or the send. The service falls back to
//           the policy read when this function is absent, and
//           site-update-delivery.service.test.ts owns that half.
//
// Fixture discipline follows site-update-video-rls.test.ts: owner-role client from
// DIRECT_DATABASE_URL seeds (BYPASSRLS), withRlsContext probes under the policies,
// and a `sub` id prefix so nothing collides with a sibling suite's namespace.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';
import { withRlsContext } from '../src/rls';
import { createDirectPrismaClient } from '../src/test-db-isolation';

import { DATABASE_AVAILABLE } from './setup';

const adminPrisma = createDirectPrismaClient();

const ORG_A = 'ceid01lpfe1esm8jwsxid41k28'; // seeded demo org
const ORG_B = 'sub0000000000000000000org'; // throwaway sibling org for leak probes

const fid = (tag: string): string => `sub${tag}`.padEnd(24, '0');
const leadPhoneFields = (phone: string) => ({ phone, phoneE164: phone });

const MGR_A = fid('mgr'); // leads TEAM_A, which holds ENG_A -> UNIT_ASSIGNED
const MGR_SIT = fid('mgs'); // MANAGER who only SITS on TEAM_A, leads nothing
const ENG_A = fid('enga'); // engineer on TEAM_A, assigned to UNIT_ASSIGNED
const ENG_B = fid('engb'); // engineer on TEAM_B, no villa: owns the other lead
const ADM_A = fid('adm');
const CUST_A = fid('cust'); // a buyer: must never read this
const USER_B = fid('usrb'); // same role shape, different tenant

const TEAM_A = fid('tma');
const TEAM_B = fid('tmb');
const PROJ_A = fid('prja');
const PHASE_A = fid('phsa');
const UNIT_FREE = fid('unif'); // unassigned: the case this exists for
const UNIT_ASSIGNED = fid('unia'); // assigned to ENG_A
const UNIT_EMPTY = fid('unie'); // no booking at all
const PROJ_B = fid('prjb');
const PHASE_B = fid('phsb');
const UNIT_B = fid('unitb');

const LEAD_OTHER = fid('lea'); // TEAM_B's lead, bought UNIT_FREE
const LEAD_MINE = fid('lem'); // TEAM_A's lead, bought UNIT_ASSIGNED

const BOOK_FREE = fid('bkf');
const BOOK_ASSIGNED = fid('bka');

async function cleanup(): Promise<void> {
  await adminPrisma.booking.deleteMany({ where: { id: { startsWith: 'sub' } } });
  await adminPrisma.lead.deleteMany({ where: { id: { startsWith: 'sub' } } });
  await adminPrisma.unit.deleteMany({
    where: { id: { in: [UNIT_FREE, UNIT_ASSIGNED, UNIT_EMPTY, UNIT_B] } },
  });
  await adminPrisma.phase.deleteMany({ where: { id: { in: [PHASE_A, PHASE_B] } } });
  await adminPrisma.projectTeam.deleteMany({ where: { projectId: { in: [PROJ_A, PROJ_B] } } });
  await adminPrisma.project.deleteMany({ where: { id: { in: [PROJ_A, PROJ_B] } } });
  await adminPrisma.teamMember.deleteMany({ where: { teamId: { in: [TEAM_A, TEAM_B] } } });
  await adminPrisma.team.deleteMany({ where: { id: { in: [TEAM_A, TEAM_B] } } });
  await adminPrisma.user.deleteMany({ where: { id: { startsWith: 'sub' } } });
  await adminPrisma.organization.deleteMany({ where: { id: ORG_B } });
}

async function buildFixture(): Promise<void> {
  await cleanup();

  for (const [id, role, email] of [
    [MGR_A, 'MANAGER', 'sub-mgra@fixture.x'],
    [MGR_SIT, 'MANAGER', 'sub-mgsit@fixture.x'],
    [ENG_A, 'ENGINEER', 'sub-enga@fixture.x'],
    [ENG_B, 'ENGINEER', 'sub-engb@fixture.x'],
    [ADM_A, 'ADMIN', 'sub-adm@fixture.x'],
    [CUST_A, 'CUSTOMER', 'sub-cust@fixture.x'],
  ] as const) {
    await adminPrisma.user.create({
      data: { id, email, name: id, role, emailVerified: true, organizationId: ORG_A },
    });
  }

  await adminPrisma.organization.create({
    data: { id: ORG_B, name: 'SUB Sibling Org', slug: 'sub-sibling-org' },
  });
  await adminPrisma.user.create({
    data: {
      id: USER_B,
      email: 'sub-usrb@fixture.x',
      name: USER_B,
      role: 'MANAGER',
      emailVerified: true,
      organizationId: ORG_B,
    },
  });

  // TWO teams on ONE project: TEAM_A holds the assigned villa's engineer, TEAM_B
  // holds the lead who bought the free villa. That split is the whole defect -
  // the manager of A can photograph the unassigned villa, and the buyer it is
  // about belongs to B.
  await adminPrisma.team.create({
    data: { id: TEAM_A, name: 'SUB Team A', managerId: MGR_A, organizationId: ORG_A },
  });
  await adminPrisma.team.create({
    data: { id: TEAM_B, name: 'SUB Team B', managerId: ENG_B, organizationId: ORG_A },
  });
  await adminPrisma.teamMember.createMany({
    data: [
      { userId: ENG_A, teamId: TEAM_A, organizationId: ORG_A },
      { userId: MGR_SIT, teamId: TEAM_A, organizationId: ORG_A },
      { userId: ENG_B, teamId: TEAM_B, organizationId: ORG_A },
    ],
  });

  await adminPrisma.project.create({
    data: {
      id: PROJ_A,
      name: 'SUB Project',
      slug: 'sub-project',
      address: '1 SUB Rd',
      organizationId: ORG_A,
    },
  });
  await adminPrisma.projectTeam.createMany({
    data: [
      { projectId: PROJ_A, teamId: TEAM_A, organizationId: ORG_A },
      { projectId: PROJ_A, teamId: TEAM_B, organizationId: ORG_A },
    ],
  });
  await adminPrisma.phase.create({
    data: { id: PHASE_A, projectId: PROJ_A, name: 'SUB Phase', organizationId: ORG_A },
  });

  const unit = (
    id: string,
    num: string,
    org: string,
    phaseId: string,
    engineer: string | null,
  ) => ({
    id,
    phaseId,
    unitNumber: num,
    bhk: 3,
    buildupSqft: '1000.00',
    pricePerSqft: '10000.00',
    price: '10000000.00',
    organizationId: org,
    assignedEngineerId: engineer,
  });

  await adminPrisma.unit.create({ data: unit(UNIT_FREE, 'SUB-A1', ORG_A, PHASE_A, null) });
  await adminPrisma.unit.create({ data: unit(UNIT_ASSIGNED, 'SUB-A2', ORG_A, PHASE_A, ENG_A) });
  await adminPrisma.unit.create({ data: unit(UNIT_EMPTY, 'SUB-A3', ORG_A, PHASE_A, null) });

  await adminPrisma.project.create({
    data: {
      id: PROJ_B,
      name: 'SUB Sibling Project',
      slug: 'sub-sibling-project',
      address: '2 SUB Rd',
      organizationId: ORG_B,
    },
  });
  await adminPrisma.phase.create({
    data: { id: PHASE_B, projectId: PROJ_B, name: 'SUB Sibling Phase', organizationId: ORG_B },
  });
  await adminPrisma.unit.create({ data: unit(UNIT_B, 'SUB-B1', ORG_B, PHASE_B, null) });

  await adminPrisma.lead.create({
    data: {
      id: LEAD_OTHER,
      name: 'Sunil Rao',
      ...leadPhoneFields('919363924033'),
      state: 'NEGOTIATION',
      ownerId: ENG_B,
      ownerType: 'TELECALLER',
      teamId: TEAM_B,
      projectId: PROJ_A,
      organizationId: ORG_A,
    },
  });
  await adminPrisma.lead.create({
    data: {
      id: LEAD_MINE,
      name: 'Asha Nair',
      ...leadPhoneFields('919445450410'),
      state: 'NEGOTIATION',
      ownerId: ENG_A,
      ownerType: 'TELECALLER',
      teamId: TEAM_A,
      projectId: PROJ_A,
      organizationId: ORG_A,
    },
  });

  const booking = (id: string, leadId: string, unitId: string) => ({
    id,
    leadId,
    unitId,
    organizationId: ORG_A,
    userId: ADM_A,
    amount: '10000000.00',
    listAmount: '10000000.00',
    status: 'APPROVED' as const,
    createdAt: new Date('2026-11-30T06:00:00Z'),
  });

  // The cross-team booking of the unassigned villa: the buyer the manager owes an
  // update to and cannot read through any policy.
  await adminPrisma.booking.create({ data: booking(BOOK_FREE, LEAD_OTHER, UNIT_FREE) });
  await adminPrisma.booking.create({ data: booking(BOOK_ASSIGNED, LEAD_MINE, UNIT_ASSIGNED) });
}

const mgrA = { userId: MGR_A, role: 'MANAGER' as const, organizationId: ORG_A };
const mgrSit = { userId: MGR_SIT, role: 'MANAGER' as const, organizationId: ORG_A };
const engA = { userId: ENG_A, role: 'ENGINEER' as const, organizationId: ORG_A };
const admA = { userId: ADM_A, role: 'ADMIN' as const, organizationId: ORG_A };
const custA = { userId: CUST_A, role: 'CUSTOMER' as const, organizationId: ORG_A };
const userB = { userId: USER_B, role: 'MANAGER' as const, organizationId: ORG_B };

/** The function, called the way the service calls it (one bound parameter). */
async function buyerFor(
  ctx: {
    userId: string;
    role: 'MANAGER' | 'ENGINEER' | 'ADMIN' | 'CUSTOMER';
    organizationId: string;
  },
  unitId: string,
) {
  return withRlsContext(prisma, ctx, (tx) =>
    (
      tx as unknown as {
        $queryRawUnsafe: <T>(sql: string, ...params: unknown[]) => Promise<T>;
      }
    ).$queryRawUnsafe<Array<Record<string, unknown>>>(
      'SELECT lead_id, full_name, phone_e164, phone FROM site_update_buyer($1)',
      unitId,
    ),
  );
}

const maybe = DATABASE_AVAILABLE ? describe : describe.skip;

maybe('site_update_buyer - the villa-side buyer read (2026-11-30)', () => {
  beforeAll(buildFixture);
  afterAll(cleanup);

  describe('the case it exists for', () => {
    it('gives a manager the buyer of an unassigned villa on their project', async () => {
      const rows = await buyerFor(mgrA, UNIT_FREE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        lead_id: LEAD_OTHER,
        full_name: 'Sunil Rao',
        phone_e164: '919363924033',
      });
    });

    it('gives an assigned villa its buyer through the assignee arm', async () => {
      const rows = await buyerFor(mgrA, UNIT_ASSIGNED);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ lead_id: LEAD_MINE, phone_e164: '919445450410' });
    });

    it('gives an ADMIN the buyer of any villa in the org', async () => {
      expect(await buyerFor(admA, UNIT_FREE)).toHaveLength(1);
      expect(await buyerFor(admA, UNIT_ASSIGNED)).toHaveLength(1);
    });

    it("gives the assigned engineer their own villa's buyer", async () => {
      expect(await buyerFor(engA, UNIT_ASSIGNED)).toHaveLength(1);
    });
  });

  describe('no widening', () => {
    it('still hides that booking and lead from the same manager', async () => {
      // THE POINT. The manager learns who to message and nothing else: the
      // Bookings and Leads screens are exactly as policy left them.
      const bookings = await withRlsContext(prisma, mgrA, (tx) =>
        tx.booking.findMany({ where: { unitId: UNIT_FREE } }),
      );
      expect(bookings).toHaveLength(0);

      const leads = await withRlsContext(prisma, mgrA, (tx) =>
        tx.lead.findMany({ where: { id: LEAD_OTHER } }),
      );
      expect(leads).toHaveLength(0);
    });

    it('returns nothing to a manager who only SITS on the team', async () => {
      // Leading a team is the authority; membership alone never was.
      expect(await buyerFor(mgrSit, UNIT_FREE)).toHaveLength(0);
    });

    it('returns nothing to an engineer on a villa nobody is assigned to', async () => {
      expect(await buyerFor(engA, UNIT_FREE)).toHaveLength(0);
    });

    it('returns nothing to a buyer', async () => {
      expect(await buyerFor(custA, UNIT_FREE)).toHaveLength(0);
    });

    it('returns nothing across tenants, in both directions', async () => {
      expect(await buyerFor(userB, UNIT_FREE)).toHaveLength(0);
      expect(await buyerFor(mgrA, UNIT_B)).toHaveLength(0);
    });

    it('returns nothing for a villa with no booking', async () => {
      expect(await buyerFor(mgrA, UNIT_EMPTY)).toHaveLength(0);
    });

    it('returns nothing for a unit id that does not exist', async () => {
      expect(await buyerFor(mgrA, fid('none'))).toHaveLength(0);
    });
  });

  describe('which booking answers', () => {
    it('ignores a newer CANCELLED booking, so an ex-buyer is not messaged', async () => {
      // `one_active_booking_per_unit` allows exactly one HOLD/TOKEN/APPROVED
      // booking per villa, so a second ACTIVE one cannot exist. What can exist is a
      // newer cancelled one, and ordering by createdAt alone would have picked it -
      // sending a site update to somebody who walked away from the villa.
      const cancelled = fid('bkc');
      const exLead = fid('lex');
      await adminPrisma.lead.create({
        data: {
          id: exLead,
          name: 'Ex Buyer',
          ...leadPhoneFields('919445450419'),
          state: 'LOST',
          ownerId: ENG_B,
          ownerType: 'TELECALLER',
          teamId: TEAM_B,
          projectId: PROJ_A,
          organizationId: ORG_A,
        },
      });
      await adminPrisma.booking.create({
        data: {
          id: cancelled,
          leadId: exLead,
          unitId: UNIT_FREE,
          organizationId: ORG_A,
          userId: ADM_A,
          amount: '10000000.00',
          listAmount: '10000000.00',
          status: 'CANCELLED',
          createdAt: new Date('2026-11-30T09:00:00Z'), // newer than BOOK_FREE
        },
      });
      try {
        const rows = await buyerFor(mgrA, UNIT_FREE);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ lead_id: LEAD_OTHER, full_name: 'Sunil Rao' });
      } finally {
        await adminPrisma.booking.delete({ where: { id: cancelled } });
        await adminPrisma.lead.delete({ where: { id: exLead } });
      }
    });
  });
});
