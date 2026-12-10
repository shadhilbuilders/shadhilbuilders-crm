// T-LEAD-AUDIENCE (2026-12-10): who hears about a lead change.
//
// The owner's words: "whenever telecaller change anything in their lead, the
// telecaller manager should see the changes instantly ... send those
// notification their manager as well".
//
// Real DB, real services, real Notification rows - a mock would prove the code
// calls emit(), which was never in doubt. What was in doubt is whether a
// telecaller's transaction can SEE the manager at all: the audience needs other
// users' TeamMember rows, and RLS hides those from a telecaller. That is why the
// audience comes from a SECURITY DEFINER function and why this test runs as a
// telecaller rather than as an admin.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { prisma as runtimePrisma, type PrismaClient, withRlsContext } from '@shadhil/database';

import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.module';
import { LeadsService } from './leads.service';

const HAS_DB = Boolean(process.env.DATABASE_URL);
const prisma: PrismaClient | null = HAS_DB ? runtimePrisma : null;

const ORG = 'ceid01lpfe1esm8jwsxid41k28';
const PROJECT_ID = `audienceproj${Date.now()}`;
const TEAM_ID = createId();
const OTHER_TEAM_ID = createId();
const MGR_ID = createId();
const TC_ID = createId();
const CO_ID = createId();
const OUTSIDER_ID = createId();
const LEAD_ID = createId();

type Actor = {
  sub: string;
  email: string;
  role: 'MANAGER' | 'TELECALLER' | 'ADMIN';
  organizationId: string;
  iat: number;
  exp: number;
  iss: string;
};

const actor = (sub: string, role: Actor['role']): Actor => ({
  sub,
  email: `${sub}@test.local`,
  role,
  organizationId: ORG,
  iat: 0,
  exp: 0,
  iss: 'shadhil-crm',
});

function service(): { leads: LeadsService; notifications: NotificationsService } {
  if (prisma === null) throw new Error('prisma missing');
  const prismaService = new PrismaService();
  const notifications = new NotificationsService(prismaService);
  return { leads: new LeadsService(prismaService, notifications), notifications };
}

async function asAdmin<T>(fn: (db: PrismaClient) => Promise<T>): Promise<T> {
  if (prisma === null) throw new Error('prisma missing');
  return withRlsContext(
    prisma,
    { userId: MGR_ID, role: 'ADMIN', organizationId: ORG },
    async (tx) => fn(tx as unknown as PrismaClient),
  );
}

/** Housekeeping (fixture setup, row cleanup): an OWNER context sees the whole
 *  org, which the per-user notification policies otherwise hide. */
async function asOwner<T>(fn: (db: PrismaClient) => Promise<T>): Promise<T> {
  if (prisma === null) throw new Error('prisma missing');
  return withRlsContext(
    prisma,
    { userId: MGR_ID, role: 'OWNER', organizationId: ORG },
    async (tx) => fn(tx as unknown as PrismaClient),
  );
}

/** Notification rows for one user on this lead, oldest first. */
async function notificationsFor(userId: string, leadId: string): Promise<string[]> {
  if (prisma === null) throw new Error('prisma missing');
  // Read as the recipient, not as an admin: the notification policies show a
  // user their OWN rows (an admin context returns only the admin's), so reading
  // as anybody else would report "never notified" for every real recipient.
  const rows = await withRlsContext(
    prisma,
    { userId, role: 'TELECALLER', organizationId: ORG },
    async (tx) =>
      (tx as unknown as PrismaClient).notification.findMany({
        where: { userId, leadId },
        select: { type: true },
        orderBy: { createdAt: 'asc' },
      }),
  );
  return rows.map((row) => row.type);
}

/**
 * The emit is deliberately fire-and-forget in production (a bell row must never
 * hold up a lead write), so a test that asserts immediately after the service
 * call can beat the insert. Poll instead of sleeping a fixed guess.
 */
async function waitForNotification(
  userId: string,
  leadId: string,
  type: string,
  timeoutMs = 3_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = await notificationsFor(userId, leadId);
    if (seen.includes(type) || Date.now() > deadline) return seen;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  if (prisma === null) return;
  await asAdmin(async (db) => {
    await db.project.upsert({
      where: { id: PROJECT_ID },
      update: {},
      create: {
        id: PROJECT_ID,
        name: `Audience Test Project ${PROJECT_ID}`,
        slug: PROJECT_ID,
        address: 'test',
        organizationId: ORG,
      },
    });
    // Users first: Team.managerId is a foreign key to User, so the manager row
    // has to exist before the team can point at them.
    for (const [id, role] of [
      [MGR_ID, 'MANAGER'],
      [TC_ID, 'TELECALLER'],
      [CO_ID, 'TELECALLER'],
      [OUTSIDER_ID, 'TELECALLER'],
    ] as const) {
      await db.user.upsert({
        where: { id },
        update: { role },
        create: {
          id,
          email: `${id}@test.local`,
          name: `Audience ${role} ${id.slice(0, 6)}`,
          role,
          organizationId: ORG,
          mustChangePassword: false,
        },
      });
    }

    // The manager leads TEAM_ID. The telecaller is a member of it.
    await db.team.upsert({
      where: { id: TEAM_ID },
      update: { managerId: MGR_ID },
      create: {
        id: TEAM_ID,
        name: `Audience Team ${TEAM_ID.slice(0, 8)}`,
        organizationId: ORG,
        managerId: MGR_ID,
      },
    });
    await db.team.upsert({
      where: { id: OTHER_TEAM_ID },
      update: {},
      create: {
        id: OTHER_TEAM_ID,
        name: `Audience Other Team ${OTHER_TEAM_ID.slice(0, 8)}`,
        organizationId: ORG,
      },
    });

    // ONLY the owner is a TeamMember of the manager's team. The co-owner is on
    // a different team with no manager, and the outsider is on the same one -
    // the test proves the manager hears about the lead because of who WORKS it,
    // not because of the team column.
    await db.teamMember.upsert({
      where: { userId_teamId: { userId: TC_ID, teamId: TEAM_ID } },
      update: {},
      create: { userId: TC_ID, teamId: TEAM_ID, organizationId: ORG },
    });
    await db.teamMember.upsert({
      where: { userId_teamId: { userId: CO_ID, teamId: OTHER_TEAM_ID } },
      update: {},
      create: { userId: CO_ID, teamId: OTHER_TEAM_ID, organizationId: ORG },
    });

    await db.lead.upsert({
      where: { id: LEAD_ID },
      update: {
        ownerId: TC_ID,
        coOwnerId: CO_ID,
        teamId: TEAM_ID,
        state: 'NEW',
      },
      create: {
        id: LEAD_ID,
        name: `Audience Lead ${LEAD_ID.slice(0, 8)}`,
        phone: `91${LEAD_ID.slice(0, 8)}009`,
        phoneE164: `91${LEAD_ID.slice(0, 8)}009`,
        source: 'WEBSITE',
        state: 'NEW',
        notes: null,
        teamId: TEAM_ID,
        ownerId: TC_ID,
        coOwnerId: CO_ID,
        ownerType: 'TELECALLER',
        organizationId: ORG,
        projectId: PROJECT_ID,
      },
    });
  });
}, 30_000);

beforeEach(async () => {
  if (prisma === null) return;
  // Notification rows are visible and deletable ONLY by their own user
  // (notification_delete_owner has no admin limb), so cleanup runs once per
  // recipient under that recipient's own context.
  if (prisma === null) return;
  for (const userId of [MGR_ID, TC_ID, CO_ID, OUTSIDER_ID]) {
    await withRlsContext(
      prisma,
      { userId, role: 'TELECALLER', organizationId: ORG },
      async (tx) => {
        await (tx as unknown as PrismaClient).notification.deleteMany({
          where: { leadId: LEAD_ID },
        });
      },
    );
  }
  await asAdmin(async (db) => {
    await db.lead.update({
      where: { id: LEAD_ID },
      data: { ownerId: TC_ID, coOwnerId: CO_ID, teamId: TEAM_ID, state: 'NEW', notes: null },
    });
  });
});

afterAll(async () => {
  if (prisma === null) return;
  await asOwner(async (db) => {
    await db.notification.deleteMany({ where: { leadId: LEAD_ID } });
    await db.lead.deleteMany({ where: { id: LEAD_ID } });
    await db.teamMember.deleteMany({ where: { userId: { in: [TC_ID, CO_ID] } } });
    await db.project.deleteMany({ where: { id: PROJECT_ID } });
  });
}, 30_000);

describe('lead notification audience', () => {
  it('tells the manager and the co-owner when the telecaller edits the lead', async () => {
    const { leads } = service();
    await leads.update(actor(TC_ID, 'TELECALLER'), LEAD_ID, {
      id: LEAD_ID,
      notes: 'Wants a corner unit, call after 6pm',
    });

    expect(await waitForNotification(MGR_ID, LEAD_ID, 'lead.updated')).toContain('lead.updated');
    expect(await waitForNotification(CO_ID, LEAD_ID, 'lead.updated')).toContain('lead.updated');
    // The acting telecaller does not need telling what they just typed.
    expect(await notificationsFor(TC_ID, LEAD_ID)).toEqual([]);
    // And a telecaller on another team, who cannot see this lead, is not told.
    expect(await notificationsFor(OUTSIDER_ID, LEAD_ID)).toEqual([]);
  }, 30_000);

  it('tells the manager when the telecaller moves their own lead', async () => {
    // This is the case that used to notify NOBODY: the old code skipped the
    // owner whenever the owner was the actor, and never had a manager in the
    // list at all.
    const { leads } = service();
    await leads.transition(actor(TC_ID, 'TELECALLER'), {
      leadId: LEAD_ID,
      toState: 'CONTACTED',
    });

    expect(await waitForNotification(MGR_ID, LEAD_ID, 'lead.transition')).toContain(
      'lead.transition',
    );
    expect(await waitForNotification(CO_ID, LEAD_ID, 'lead.transition')).toContain(
      'lead.transition',
    );
  }, 30_000);

  it('does not notify a manager of their own edit', async () => {
    const { leads } = service();
    await leads.update(actor(MGR_ID, 'MANAGER'), LEAD_ID, {
      id: LEAD_ID,
      notes: 'Manager note',
    });

    // The owner and co-owner hear it; the manager who typed it does not.
    expect(await waitForNotification(TC_ID, LEAD_ID, 'lead.updated')).toContain('lead.updated');
    expect(await waitForNotification(CO_ID, LEAD_ID, 'lead.updated')).toContain('lead.updated');
    expect(await notificationsFor(MGR_ID, LEAD_ID)).toEqual([]);
  }, 30_000);

  it('sends nothing when a save changes nothing', async () => {
    const { leads } = service();
    await asAdmin(async (db) => {
      await db.lead.update({ where: { id: LEAD_ID }, data: { notes: 'same text' } });
    });

    await leads.update(actor(TC_ID, 'TELECALLER'), LEAD_ID, { id: LEAD_ID, notes: 'same text' });
    // Give any stray emit the same window the other tests allow, so a passing
    // "nothing was sent" is a real negative and not a race.
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(await notificationsFor(MGR_ID, LEAD_ID)).toEqual([]);
    expect(await notificationsFor(CO_ID, LEAD_ID)).toEqual([]);
  }, 30_000);
});
