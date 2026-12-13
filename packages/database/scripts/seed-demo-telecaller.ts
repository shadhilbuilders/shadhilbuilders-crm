// Provisioning: a TELECALLER inside the demo tenant, so the two role-scoped
// surfaces can be checked in a real browser instead of only in unit tests.
//
// Usage:
//   cd packages/database && pnpm exec tsx --env-file=../../.env scripts/seed-demo-telecaller.ts
//
// What it does, all of it scoped to the demo org:
//   1. Upserts telecaller-demo@shadhilbuilders.in (password telecaller123).
//   2. Puts them on the demo team, so the Staff page has teammates to list.
//   3. Hands them three demo leads, which is what gives their Messages inbox
//      something RLS will actually show them.
//   4. Leaves one internal note from the OWNER on one of those leads, so the
//      unread dot has a reason to exist.
//
// Idempotent: upserts, plus a scoped lead update by id. Re-running resets the
// note instead of stacking copies.
//
// RLS note: connects as the seed role (BYPASSRLS) because it writes across
// forced tables during provisioning. This is not request-path code.
import { randomBytes, scryptSync } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../src/generated/prisma/client.js';

const prisma: PrismaClient = new PrismaClient({
  adapter: new PrismaPg({
    connectionString:
      process.env.SEED_DATABASE_URL ?? process.env.DIRECT_DATABASE_URL ?? process.env.DATABASE_URL,
  }),
});

const EMAIL = 'telecaller-demo@shadhilbuilders.in';
const PASSWORD = 'telecaller123';
const NAME = 'Demo Telecaller';

const ORG_ID = 'j6lic67mwuop8ur7epjylexz';
const TEAM_ID = 'md4u15ycnbvdx9483hcp9tjy';
const OWNER_ID = 'cmume5u5a0000nhu8et1v5qq8';
/** Three demo leads, taken from the project's own fixture list. */
const LEAD_IDS = [
  'hki6tw8qj15qpw55ol9rmc2f',
  'njbo3jgz1jtw4d5mahuu896q',
  'ruz788er1ilinxdazl8lq74m',
];

function hash(pw: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(pw.normalize('NFKC'), salt, 64, {
    N: 16384,
    r: 16,
    p: 1,
    maxmem: 128 * 16384 * 16 * 2,
  }).toString('hex');
  return `${salt}:${hash}`;
}

async function main(): Promise<void> {
  const user = await prisma.user.upsert({
    where: { email_organizationId: { email: EMAIL, organizationId: ORG_ID } },
    update: { name: NAME, role: 'TELECALLER', organizationId: ORG_ID, mustChangePassword: false },
    create: {
      email: EMAIL,
      name: NAME,
      role: 'TELECALLER',
      organizationId: ORG_ID,
      emailVerified: true,
      mustChangePassword: false,
    },
  });

  await prisma.account.upsert({
    where: { providerId_accountId: { providerId: 'credential', accountId: user.id } },
    update: { password: hash(PASSWORD), issuer: 'local:credential' },
    create: {
      accountId: user.id,
      providerId: 'credential',
      userId: user.id,
      password: hash(PASSWORD),
      issuer: 'local:credential',
    },
  });

  // On the demo team: this is what the Staff page shows them.
  await prisma.teamMember.upsert({
    where: { userId_teamId: { teamId: TEAM_ID, userId: user.id } },
    update: {},
    create: { teamId: TEAM_ID, userId: user.id, organizationId: ORG_ID, assignedById: OWNER_ID },
  });

  // Three leads of their own, which is the RLS limb a telecaller reads on.
  for (const id of LEAD_IDS) {
    await prisma.lead.update({ where: { id }, data: { ownerId: user.id } });
  }

  // One unread note from the owner, so Messages has a thread and a dot.
  const noteId = `note-telecaller-${LEAD_IDS[0]}`;
  await prisma.message.upsert({
    where: { id: noteId },
    update: { body: 'Demo: ring this buyer before 6pm, they asked about the corner plot.' },
    create: {
      id: noteId,
      leadId: LEAD_IDS[0] as string,
      userId: OWNER_ID,
      direction: 'IN',
      channel: 'IN_APP',
      kind: 'INTERNAL',
      organizationId: ORG_ID,
      body: 'Demo: ring this buyer before 6pm, they asked about the corner plot.',
    },
  });

  // eslint-disable-next-line no-console
  console.log(`[seed:telecaller] ${EMAIL} / ${PASSWORD} (${user.id}) on team ${TEAM_ID}`);
}

// CJS output: no top-level await here, hence the void-wrapped main.
void main()
  .catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error('[seed:telecaller] failed:', error);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
