// A marketing manager reads only granted projects and holds no contact data
// (2026-12-11, owner).
//
// protects= lead_select_marketing / project_select_marketing / projectteam_*:
//           a MARKETING_MANAGER reads the leads of the projects granted to them
//           through ProjectStaffRole kind='MARKETING', and nothing outside them.
//           Plus the two writes: the import INSERT lane, and the single
//           lead_reassign_marketing() update.
// fails_when= the grant function or the policy is removed, when the policy keys
//           on the team column instead of the grant, when the INSERT lane stops
//           constraining teamId or ownerId, or when a broad UPDATE policy is
//           reintroduced for the role (the direct-update probe below is the
//           guard for that: RLS has no column-level rules, so a stray UPDATE
//           policy would let this role patch a lead).
// no_claim= green does NOT prove the API projection (phone/email/notes nulled in
//           leads.service), the CSV import, or the web. Their own tests own that.
//
// Fixture, one org (Lead.teamId and Lead.ownerId are NOT NULL):
//
//   PROJECT_G  TEAM_G (accepts leads)   <- granted to the marketing manager
//   PROJECT_O  TEAM_O                   <- not granted
//
//   L_G  PROJECT_G  team TEAM_G   L_O  PROJECT_O  team TEAM_O
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Prisma, prisma } from '../src/index';
import { withRlsContext } from '../src/rls';
import { createDirectPrismaClient } from '../src/test-db-isolation';

import { DATABASE_AVAILABLE } from './setup';

const admin = createDirectPrismaClient();

// Same org the other RLS fixtures use; it already exists in the dev database.
const ORG_ID = 'ceid01lpfe1esm8jwsxid41k28';

const PROJECT_G = 'mk01granted0000000000proj';
const PROJECT_O = 'mk02ungranted00000000proj';
const TEAM_G = 'mk03teamgranted0000000team';
const TEAM_O = 'mk04teamungranted00000team';
const MM_ID = 'mk05marketingmanager00user';
const TC_G_ID = 'mk06telecallergranted0user';
const TC_O_ID = 'mk07telecallerother000user';
const L_G = 'mk08leadgranted00000000l';
const L_O = 'mk09leadungranted000000l';

const marketing = { userId: MM_ID, role: 'MARKETING_MANAGER' as const, organizationId: ORG_ID };
const telecallerG = { userId: TC_G_ID, role: 'TELECALLER' as const, organizationId: ORG_ID };

describe.skipIf(!DATABASE_AVAILABLE)(
  'RLS - a marketing manager reads granted projects and holds no contact data',
  () => {
    beforeAll(async () => {
      // Every policy compares organizationId to app_org_id(), so a missing org
      // row makes app_org_id() null and EVERY probe returns zero rows - the file
      // then reads as "RLS denies everything" instead of "fixture missing".
      // The seed normally provides ORG_ID; upserting keeps this suite standalone
      // on a freshly migrated test database.
      await admin.organization.upsert({
        where: { id: ORG_ID },
        update: {},
        create: { id: ORG_ID, name: 'Marketing fixture org', slug: 'marketing-fixture-org' },
      });

      // Users first: Team.managerId and Lead.ownerId are foreign keys.
      for (const [id, role, name] of [
        [MM_ID, 'MARKETING_MANAGER', 'Marketing Manager'],
        [TC_G_ID, 'TELECALLER', 'Telecaller granted'],
        [TC_O_ID, 'TELECALLER', 'Telecaller other'],
      ] as const) {
        await admin.user.upsert({
          where: { id },
          update: { role },
          create: { id, email: `${id}@fixture.invalid`, name, role, organizationId: ORG_ID },
        });
      }

      for (const [id, name, slug] of [
        [PROJECT_G, 'Marketing granted fixture', 'marketing-granted-fixture'],
        [PROJECT_O, 'Marketing ungranted fixture', 'marketing-ungranted-fixture'],
      ] as const) {
        await admin.project.upsert({
          where: { id },
          update: {},
          create: { id, name, slug, address: 'fixture', organizationId: ORG_ID },
        });
      }

      for (const [id, name] of [
        [TEAM_G, 'Team granted (marketing fixture)'],
        [TEAM_O, 'Team ungranted (marketing fixture)'],
      ] as const) {
        await admin.team.upsert({
          where: { id },
          update: { acceptsLeads: true },
          create: { id, name, organizationId: ORG_ID, acceptsLeads: true },
        });
      }

      for (const [userId, teamId] of [
        [TC_G_ID, TEAM_G],
        [TC_O_ID, TEAM_O],
      ] as const) {
        await admin.teamMember.upsert({
          where: { userId_teamId: { userId, teamId } },
          update: { organizationId: ORG_ID },
          create: { userId, teamId, organizationId: ORG_ID },
        });
      }

      for (const [projectId, teamId] of [
        [PROJECT_G, TEAM_G],
        [PROJECT_O, TEAM_O],
      ] as const) {
        await admin.projectTeam.upsert({
          where: { projectId_teamId: { projectId, teamId } },
          update: {},
          create: { projectId, teamId, organizationId: ORG_ID },
        });
      }

      // The grant. This is the ONLY thing that gives a marketing manager any
      // access at all.
      await admin.projectStaffRole.upsert({
        where: {
          userId_projectId_kind: { userId: MM_ID, projectId: PROJECT_G, kind: 'MARKETING' },
        },
        update: {},
        create: {
          userId: MM_ID,
          projectId: PROJECT_G,
          organizationId: ORG_ID,
          kind: 'MARKETING',
        },
      });

      for (const [id, projectId, teamId, ownerId, phone] of [
        [L_G, PROJECT_G, TEAM_G, TC_G_ID, '9000000201'],
        [L_O, PROJECT_O, TEAM_O, TC_O_ID, '9000000202'],
      ] as const) {
        await admin.lead.upsert({
          where: { id },
          update: { projectId, teamId, ownerId },
          create: {
            id,
            name: `Marketing fixture ${phone}`,
            phone,
            phoneE164: phone,
            source: 'OTHER',
            organizationId: ORG_ID,
            projectId,
            teamId,
            ownerId,
            ownerType: 'TELECALLER',
          },
        });
      }
    }, 60_000);

    afterAll(async () => {
      await admin.lead.deleteMany({ where: { id: { in: [L_G, L_O] } } });
      await admin.projectStaffRole.deleteMany({ where: { userId: MM_ID } });
      await admin.projectTeam.deleteMany({ where: { projectId: { in: [PROJECT_G, PROJECT_O] } } });
      await admin.teamMember.deleteMany({ where: { teamId: { in: [TEAM_G, TEAM_O] } } });
      await admin.team.deleteMany({ where: { id: { in: [TEAM_G, TEAM_O] } } });
      await admin.user.deleteMany({ where: { id: { in: [MM_ID, TC_G_ID, TC_O_ID] } } });
      await admin.project.deleteMany({ where: { id: { in: [PROJECT_G, PROJECT_O] } } });
      await admin.$disconnect();
    }, 60_000);

    it('protects= the grant helper answers with the granted project ids only', async () => {
      const rows = await withRlsContext(prisma, marketing, async (tx) =>
        tx.$queryRaw<Array<{ ids: string[] }>>(
          Prisma.sql`SELECT app_marketing_project_ids() AS ids`,
        ),
      );
      expect(rows[0]?.ids).toEqual([PROJECT_G]);
    });

    it('protects= leads are readable in the granted project and invisible outside it', async () => {
      const rows = await withRlsContext(prisma, marketing, async (tx) =>
        tx.lead.findMany({ where: { id: { in: [L_G, L_O] } }, select: { id: true } }),
      );
      expect(rows.map((r) => r.id)).toEqual([L_G]);
    });

    it('protects= the project row itself is readable, or the app 404s before any list', async () => {
      const rows = await withRlsContext(prisma, marketing, async (tx) =>
        tx.project.findMany({
          where: { id: { in: [PROJECT_G, PROJECT_O] } },
          select: { id: true },
        }),
      );
      expect(rows.map((r) => r.id)).toEqual([PROJECT_G]);
    });

    it('protects= there is NO update lane: a direct write leaves the row untouched', async () => {
      // RLS has no column-level rules, so the whole reassign design rests on this
      // role having no UPDATE policy. If someone ever adds one to "make reassign
      // easier", this test is what catches it.
      await expect(
        withRlsContext(prisma, marketing, async (tx) =>
          tx.lead.update({
            where: { id: L_O },
            data: { notes: 'marketing should never write this' },
          }),
        ),
      ).rejects.toThrow();

      const after = await admin.lead.findUnique({ where: { id: L_O }, select: { notes: true } });
      expect(after?.notes).toBeNull();
    });

    it('protects= the reassign function moves the lead to a telecaller on the project team', async () => {
      const result = await withRlsContext(prisma, marketing, async (tx) =>
        tx.$queryRaw<Array<{ ok: boolean }>>(
          Prisma.sql`SELECT lead_reassign_marketing(${L_G}, ${TC_G_ID}, ${TEAM_G}) AS ok`,
        ),
      );
      expect(result[0]?.ok).toBe(true);

      const after = await admin.lead.findUnique({
        where: { id: L_G },
        select: { ownerId: true, teamId: true, ownerType: true },
      });
      expect(after).toEqual({ ownerId: TC_G_ID, teamId: TEAM_G, ownerType: 'TELECALLER' });
    });

    it('protects= the reassign function refuses a project the caller is not granted', async () => {
      await expect(
        withRlsContext(prisma, marketing, async (tx) =>
          tx.$queryRaw(Prisma.sql`SELECT lead_reassign_marketing(${L_O}, ${TC_O_ID}, ${TEAM_O})`),
        ),
      ).rejects.toThrow(/not a marketing manager|not in this organization/);
    });

    it('protects= the reassign picker lists only telecallers whose team works the project', async () => {
      const rows = await withRlsContext(prisma, marketing, async (tx) =>
        tx.$queryRaw<Array<{ user_id: string; team_id: string }>>(
          Prisma.sql`SELECT user_id, team_id FROM marketing_project_telecallers(${PROJECT_G})`,
        ),
      );
      expect(rows.map((r) => r.user_id)).toEqual([TC_G_ID]);
      expect(rows.map((r) => r.team_id)).toEqual([TEAM_G]);
    });

    it('protects= import may insert into a granted project, never with the caller as owner', async () => {
      const newLeadId = 'mk10importedlead0000000l';
      try {
        // ownerId = the caller: refused by the WITH CHECK clause.
        await expect(
          withRlsContext(prisma, marketing, async (tx) =>
            tx.lead.create({
              data: {
                id: 'mk11importrefused000000',
                name: 'Refused owner',
                phone: '9000000301',
                phoneE164: '9000000301',
                source: 'OTHER',
                organizationId: ORG_ID,
                projectId: PROJECT_G,
                teamId: TEAM_G,
                ownerId: MM_ID,
                ownerType: 'ADMIN',
              },
            }),
          ),
        ).rejects.toThrow();

        // A telecaller owner on a team of the same project: allowed.
        const created = await withRlsContext(prisma, marketing, async (tx) =>
          tx.lead.create({
            data: {
              id: newLeadId,
              name: 'Imported by marketing',
              phone: '9000000302',
              phoneE164: '9000000302',
              source: 'OTHER',
              organizationId: ORG_ID,
              projectId: PROJECT_G,
              teamId: TEAM_G,
              ownerId: TC_G_ID,
              ownerType: 'TELECALLER',
            },
            select: { id: true },
          }),
        );
        expect(created.id).toBe(newLeadId);
      } finally {
        await admin.lead.deleteMany({
          where: { id: { in: [newLeadId, 'mk11importrefused000000'] } },
        });
      }
    });

    it('protects= the telecaller keeps the ordinary lane (the new role adds nothing for them)', async () => {
      const rows = await withRlsContext(prisma, telecallerG, async (tx) =>
        tx.lead.findMany({
          where: { projectId: { in: [PROJECT_G, PROJECT_O] } },
          select: { id: true },
        }),
      );
      expect(rows.map((r) => r.id)).toEqual([L_G]);
    });
  },
);
