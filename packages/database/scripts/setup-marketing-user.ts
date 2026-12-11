// One-off: a MARKETING_MANAGER in the REAL dev org, so the campaign role can be
// clicked through in a browser instead of only in unit tests.
//
// Usage (from packages/database):
//   pnpm exec tsx --env-file=../../.env scripts/setup-marketing-user.ts
//
// What it does:
//   1. Picks a project that a telecaller actually works, because the import path
//      needs a team lane: RLS refuses a lead whose teamId is not one of the
//      project's teams, and the importer resolves the lane from the project's
//      telecallers. A project with no telecaller would make Import fail with
//      "no telecaller on any of its teams".
//   2. Upserts the marketing user + its credential Account (same scrypt shape as
//      setup-demo-user.ts and seed.ts).
//   3. Upserts the ProjectStaffRole kind='MARKETING' grant, which is the only
//      thing that gives the role any visibility at all.
//
// It writes to the DATABASE_URL in .env, which is the dev database. It does not
// touch the demo org and it does not touch production.
import { randomBytes, scryptSync } from 'node:crypto';

import { Prisma } from '../src/index';
import { prisma } from '../src/index';

// NOTE: this script must run against the SEED connection, not the app one.
// `prisma` is built from DATABASE_URL and is `shadhil_app`; Organization, Project
// and ProjectStaffRole are FORCE ROW LEVEL SECURITY, so through that role the org
// read below returns null and the grant insert is rejected. Run it as:
//
//   DATABASE_URL="$SEED_DATABASE_URL" pnpm exec tsx --env-file=../../.env scripts/setup-marketing-user.ts
//
// which is the same bypass-RLS role the migrations and the seed use.

const ORG_ID = 'ceid01lpfe1esm8jwsxid41k28';
const EMAIL = 'marketing-demo@shadhilbuilders.in';
const PASSWORD = 'marketing123';
const NAME = 'Demo Marketing Manager';

function hash(pw: string): string {
  const salt = randomBytes(16).toString('hex');
  const normalized = pw.normalize('NFKC');
  const hash = scryptSync(normalized, salt, 64, {
    N: 16384,
    r: 16,
    p: 1,
    maxmem: 128 * 16384 * 16 * 2,
  }).toString('hex');
  return `${salt}:${hash}`;
}

type ProjectRow = { id: string; name: string; slug: string };

async function main() {
  const org = await prisma.organization.findUnique({
    where: { id: ORG_ID },
    select: { id: true, slug: true, name: true },
  });
  if (org === null)
    throw new Error(`Organization ${ORG_ID} not found - is .env pointing at the dev database?`);

  // A project with a telecaller on an accepting team: the one shape that can
  // both hold the grant and accept an import.
  const worked = await prisma.$queryRaw<ProjectRow[]>(Prisma.sql`
    SELECT p."id", p."name", p."slug"
      FROM "Project" p
      JOIN "ProjectTeam" pt ON pt."projectId" = p."id"
      JOIN "Team" t ON t."id" = pt."teamId"
      JOIN "TeamMember" tm ON tm."teamId" = t."id"
      JOIN "User" u ON u."id" = tm."userId"
     WHERE p."organizationId" = ${ORG_ID}
       AND t."acceptsLeads" = true
       AND t."deletedAt" IS NULL
       AND u."deletedAt" IS NULL
       AND u."role" = 'TELECALLER'
     GROUP BY p."id", p."name", p."slug", p."createdAt"
     ORDER BY p."createdAt"
     LIMIT 1
  `);

  const fallback = await prisma.$queryRaw<ProjectRow[]>(Prisma.sql`
    SELECT p."id", p."name", p."slug"
      FROM "Project" p
     WHERE p."organizationId" = ${ORG_ID} AND p."deletedAt" IS NULL
     ORDER BY p."createdAt"
     LIMIT 1
  `);

  const project = worked[0] ?? fallback[0];
  if (project === undefined)
    throw new Error('No project in this org - create one before seeding the marketing user.');

  if (worked[0] === undefined) {
    console.warn(
      `WARNING: ${project.name} has no telecaller on an accepting team, so Import will refuse rows with ` +
        '"no telecaller on any of its teams". Add a telecaller to one of its teams first.',
    );
  }

  const user = await prisma.user.upsert({
    where: { email_organizationId: { email: EMAIL, organizationId: ORG_ID } },
    update: { name: NAME, role: 'MARKETING_MANAGER', mustChangePassword: false, deletedAt: null },
    create: {
      email: EMAIL,
      name: NAME,
      role: 'MARKETING_MANAGER',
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
      issuer: 'local:credential',
      userId: user.id,
      password: hash(PASSWORD),
    },
  });

  await prisma.projectStaffRole.upsert({
    where: { userId_projectId_kind: { userId: user.id, projectId: project.id, kind: 'MARKETING' } },
    update: {},
    create: {
      userId: user.id,
      projectId: project.id,
      kind: 'MARKETING',
      organizationId: ORG_ID,
    },
  });

  console.log(`\nMarketing manager ready in ${org.name} (/${org.slug})\n`);
  console.log(`  email     ${EMAIL}`);
  console.log(`  password  ${PASSWORD}`);
  console.log(`  granted   ${project.name}  (/[org]/projects/${project.slug})\n`);
  console.log('  Expect: Dashboard, Leads, Visits, Notifications in the sidebar only.');
  console.log('  Expect: no phone or email on any lead, and no Export button.');
  console.log('  Expect: typing /bookings redirects to the dashboard.\n');
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
