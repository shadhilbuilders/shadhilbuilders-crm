// A manager sees the work their team members do (2026-12-10, owner).
//
// protects= lead_select_manager's member limb: a lead owned or co-owned by an
//           ordinary member of a team the manager leads is readable by that
//           manager even when the lead's team column points at another team.
// fails_when= the policy goes back to answering only "does this lead's team
//           column belong to me" - L2 and L3 then vanish from manager A's read,
//           which is the bug the owner reported on the dashboard and leads page.
// no_claim= green does NOT prove the application-layer lane
//           (leads.service.listWhere / the raw-SQL builder / dashboard.leadWhere)
//           - their unit tests own that - nor the web UI.
//
// Fixture shape, in one org (Lead.teamId and Lead.ownerId are NOT NULL, so
// "no team" is not a state a lead can be in):
//
//   team A (manager = MGR_A)         team B (manager = MGR_B)
//     tm-a  ordinary member            se-b  ordinary member
//
//   L1  team A   owner tm-a                        -> classic "my team's lead"
//   L2  team B   owner tm-a                        -> my person, another team
//   L3  team B   owner se-b, coOwner tm-a          -> my person as co-owner
//   L4  team B   owner se-b                        -> not my person at all
//
// Same fixture contract as rls-isolation.test.ts: owner-role client for
// seeding, withRlsContext for the probes, real cuid2-shaped ids, idempotent
// upserts, everything removed afterwards.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';
import { withRlsContext } from '../src/rls';
import { createDirectPrismaClient } from '../src/test-db-isolation';

import { DATABASE_AVAILABLE } from './setup';

const admin = createDirectPrismaClient();

const ORG_ID = 'ceid01lpfe1esm8jwsxid41k28';

const PROJECT_ID = 'l1mg1xq8xv2xkq0n1rd5t8e1';
const TEAM_A_ID = 'l2mg1xq8xv2xkq0n1rd5t8e2';
const TEAM_B_ID = 'l3mg1xq8xv2xkq0n1rd5t8e3';

const MGR_A_ID = 'l4mg1xq8xv2xkq0n1rd5t8e4'; // leads team A
const MGR_B_ID = 'l5mg1xq8xv2xkq0n1rd5t8e5'; // leads team B
const TM_A_ID = 'l6mg1xq8xv2xkq0n1rd5t8e6'; // ordinary member of team A
const SE_B_ID = 'l7mg1xq8xv2xkq0n1rd5t8e7'; // ordinary member of team B

const L1_ID = 'l8mg1xq8xv2xkq0n1rd5t8e8'; // team A, owned by tm-a
const L2_ID = 'l9mg1xq8xv2xkq0n1rd5t8e9'; // team B, owned by tm-a        (the fix)
const L3_ID = 'lamg1xq8xv2xkq0n1rd5t8ea'; // team B, co-owned by tm-a      (the fix)
const L4_ID = 'lbmg1xq8xv2xkq0n1rd5t8eb'; // team B, owned by se-b         (not A's)

const ALL_LEADS = [L1_ID, L2_ID, L3_ID, L4_ID];

const managerA = { userId: MGR_A_ID, role: 'MANAGER' as const, organizationId: ORG_ID };
const managerB = { userId: MGR_B_ID, role: 'MANAGER' as const, organizationId: ORG_ID };
const telecallerA = { userId: TM_A_ID, role: 'TELECALLER' as const, organizationId: ORG_ID };
const salesExecB = { userId: SE_B_ID, role: 'SALES_EXEC' as const, organizationId: ORG_ID };

describe.skipIf(!DATABASE_AVAILABLE)(
  'Lead RLS - a manager reads the work of their team members',
  () => {
    beforeAll(async () => {
      await admin.project.upsert({
        where: { id: PROJECT_ID },
        update: {},
        create: {
          id: PROJECT_ID,
          name: 'Manager team-work fixture',
          slug: 'manager-team-work-fixture',
          address: 'fixture',
          organizationId: ORG_ID,
        },
      });

      // Users first: Team.managerId is a foreign key to User.
      for (const [id, role, name] of [
        [MGR_A_ID, 'MANAGER', 'Manager A'],
        [MGR_B_ID, 'MANAGER', 'Manager B'],
        [TM_A_ID, 'TELECALLER', 'Telecaller A'],
        [SE_B_ID, 'SALES_EXEC', 'Sales exec B'],
      ] as const) {
        await admin.user.upsert({
          where: { id },
          update: {},
          create: { id, email: `${id}@fixture.invalid`, name, role, organizationId: ORG_ID },
        });
      }

      await admin.team.upsert({
        where: { id: TEAM_A_ID },
        update: { managerId: MGR_A_ID },
        create: {
          id: TEAM_A_ID,
          name: 'Team A (manager fixture)',
          organizationId: ORG_ID,
          managerId: MGR_A_ID,
        },
      });
      await admin.team.upsert({
        where: { id: TEAM_B_ID },
        update: { managerId: MGR_B_ID },
        create: {
          id: TEAM_B_ID,
          name: 'Team B (manager fixture)',
          organizationId: ORG_ID,
          managerId: MGR_B_ID,
        },
      });

      // Ordinary memberships. A manager is NOT a TeamMember of the team they
      // lead - Team.managerId is their only link to it, which is exactly why
      // the policy has to resolve members through TeamMember.
      for (const [userId, teamId] of [
        [TM_A_ID, TEAM_A_ID],
        [SE_B_ID, TEAM_B_ID],
      ] as const) {
        await admin.teamMember.upsert({
          where: { userId_teamId: { userId, teamId } },
          update: { organizationId: ORG_ID },
          create: { userId, teamId, organizationId: ORG_ID },
        });
      }

      const leads = [
        {
          id: L1_ID,
          teamId: TEAM_A_ID,
          ownerId: TM_A_ID,
          coOwnerId: null,
          phone: '9000000101',
          ownerType: 'TELECALLER' as const,
        },
        {
          id: L2_ID,
          teamId: TEAM_B_ID,
          ownerId: TM_A_ID,
          coOwnerId: null,
          phone: '9000000102',
          ownerType: 'TELECALLER' as const,
        },
        {
          id: L3_ID,
          teamId: TEAM_B_ID,
          ownerId: SE_B_ID,
          coOwnerId: TM_A_ID,
          phone: '9000000103',
          ownerType: 'SALES_EXEC' as const,
        },
        {
          id: L4_ID,
          teamId: TEAM_B_ID,
          ownerId: SE_B_ID,
          coOwnerId: null,
          phone: '9000000104',
          ownerType: 'SALES_EXEC' as const,
        },
      ];
      for (const lead of leads) {
        await admin.lead.upsert({
          where: { id: lead.id },
          update: { teamId: lead.teamId, ownerId: lead.ownerId, coOwnerId: lead.coOwnerId },
          create: {
            id: lead.id,
            name: `Fixture ${lead.phone}`,
            phone: lead.phone,
            phoneE164: lead.phone,
            source: 'OTHER',
            organizationId: ORG_ID,
            projectId: PROJECT_ID,
            teamId: lead.teamId,
            ownerId: lead.ownerId,
            coOwnerId: lead.coOwnerId,
            ownerType: lead.ownerType,
          },
        });
      }
    }, 60_000);

    afterAll(async () => {
      await admin.lead.deleteMany({ where: { id: { in: ALL_LEADS } } });
      await admin.teamMember.deleteMany({ where: { teamId: { in: [TEAM_A_ID, TEAM_B_ID] } } });
      await admin.team.deleteMany({ where: { id: { in: [TEAM_A_ID, TEAM_B_ID] } } });
      await admin.user.deleteMany({
        where: { id: { in: [MGR_A_ID, MGR_B_ID, TM_A_ID, SE_B_ID] } },
      });
      await admin.project.deleteMany({ where: { id: PROJECT_ID } });
      await admin.$disconnect();
    }, 60_000);

    it('protects= manager A reads every lead their member holds or co-holds', async () => {
      const rows = await withRlsContext(prisma, managerA, async (tx) =>
        tx.lead.findMany({ where: { id: { in: ALL_LEADS } }, select: { id: true } }),
      );
      const ids = rows.map((r) => r.id).sort();
      // L2 and L3 file under team B but belong to A's member: the old policy
      // hid them, and they are the leads the owner could not see.
      expect(ids).toEqual([L1_ID, L2_ID, L3_ID].sort());
      expect(ids).not.toContain(L4_ID);
    });

    it('protects= manager B keeps the team lane without inheriting A’s people', async () => {
      const rows = await withRlsContext(prisma, managerB, async (tx) =>
        tx.lead.findMany({ where: { id: { in: ALL_LEADS } }, select: { id: true } }),
      );
      const ids = rows.map((r) => r.id).sort();
      // L2/L3/L4 all FILE under team B, so B reads them by the team limb - the
      // member limb neither adds nor removes anything here. L1 is team A's.
      expect(ids).toEqual([L2_ID, L3_ID, L4_ID].sort());
      expect(ids).not.toContain(L1_ID);
    });

    it('protects= the member still sees only their own leads', async () => {
      const rows = await withRlsContext(prisma, telecallerA, async (tx) =>
        tx.lead.findMany({ where: { id: { in: ALL_LEADS } }, select: { id: true } }),
      );
      expect(rows.map((r) => r.id).sort()).toEqual([L1_ID, L2_ID, L3_ID].sort());
    });

    it('protects= an unrelated sales exec sees only their own', async () => {
      const rows = await withRlsContext(prisma, salesExecB, async (tx) =>
        tx.lead.findMany({ where: { id: { in: ALL_LEADS } }, select: { id: true } }),
      );
      expect(rows.map((r) => r.id).sort()).toEqual([L3_ID, L4_ID].sort());
    });
  },
);
