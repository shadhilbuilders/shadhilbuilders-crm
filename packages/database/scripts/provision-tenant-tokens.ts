// T-TENANT-TOKEN (2026-11-28): keep `TenantKey` in step with the API's TENANT_TOKENS.
//
// The environment is the source of truth and the table is its mirror, because the API has to
// hold each organisation's token without being able to read the table it is checked against.
// This script is the only supported way to write that mirror, and it runs on a privileged
// connection: `TenantKey` has RLS enabled with no policies, so `shadhil_app` reads and writes
// nothing there and `shadhil_seed` is the credential that bypasses.
//
// Two modes, both idempotent:
//
//   pnpm exec tsx scripts/provision-tenant-tokens.ts --generate
//       Print a TENANT_TOKENS line covering every organisation that has no token yet, and
//       mint those tokens into the table. Paste the line into the deployment environment.
//       Existing tokens are left exactly as they are, so re-running never invalidates a
//       running API.
//
//   pnpm exec tsx scripts/provision-tenant-tokens.ts
//       Reconcile the table to TENANT_TOKENS: mint what is missing from the environment,
//       report anything the environment does not cover, and refuse on a mismatch that would
//       take a tenant offline. Use this after the environment has been updated.
//
// Why refuse rather than repair: if `TENANT_TOKENS` lists an organisation with a different
// token than the table holds, the two disagree and one of them is wrong. Overwriting silently
// would either lock the API out of a tenant or let a guessed token win. The operator decides.
//
// Run it with the credentials it needs, e.g.:
//   SEED_DATABASE_URL="postgresql://shadhil_seed:...@host:5432/shadhil_crm" \
//     pnpm exec tsx scripts/provision-tenant-tokens.ts --generate
import { randomBytes } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../src/generated/prisma/client.js';

const url =
  process.env['SEED_DATABASE_URL'] ??
  process.env['TEST_DIRECT_DATABASE_URL'] ??
  process.env['DIRECT_DATABASE_URL'] ??
  '';

if (url === '') {
  console.error(
    'provision-tenant-tokens: set SEED_DATABASE_URL (a role that can write "TenantKey"), ' +
      'or DIRECT_DATABASE_URL for a local run where that role is the bootstrap superuser.',
  );
  process.exit(1);
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
const generate = process.argv.includes('--generate');

/** `orgId=token,orgId=token`, the format `parseTenantTokens` reads. */
function parse(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (trimmed === '') continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const org = trimmed.slice(0, eq).trim();
    const token = trimmed.slice(eq + 1).trim();
    if (org !== '' && token !== '') map.set(org, token);
  }
  return map;
}

function mint(): string {
  return randomBytes(32).toString('base64url');
}

async function main(): Promise<void> {
  const fromEnv = parse(process.env['TENANT_TOKENS']);

  // Reconcile mode runs inside the deploy pipeline, where the credential is the table owner
  // and NOT a bypass role: `Organization` is FORCEd, so this process cannot enumerate
  // tenants and must not pretend to. It walks the environment instead, and the foreign key
  // on `TenantKey.organizationId` is what rejects a typo. Enumerating is `--generate`'s job,
  // and that one needs a bypass credential by definition.
  if (!generate) {
    if (fromEnv.size === 0) {
      console.error(
        'provision-tenant-tokens: TENANT_TOKENS is empty. Deploying with no tokens leaves ' +
          'app_org_id() returning NULL for every organisation, which renders as an empty ' +
          'product rather than an error. Set the variable first.',
      );
      process.exit(1);
    }

    let written = 0;
    const conflicts: string[] = [];

    for (const [organizationId, token] of fromEnv) {
      const existing = await prisma.tenantKey.findUnique({
        where: { organizationId },
        select: { token: true },
      });
      if (existing === null) {
        await prisma.tenantKey.create({ data: { organizationId, token } });
        written += 1;
        continue;
      }
      if (existing.token !== token) {
        conflicts.push(`  ${organizationId}: the environment and the table disagree`);
      }
    }

    console.log(`organisations in TENANT_TOKENS: ${fromEnv.size}`);
    console.log(`tenant tokens written: ${written}`);

    if (conflicts.length > 0) {
      console.error(`\nREFUSING: ${conflicts.length} conflict(s):`);
      console.error(conflicts.join('\n'));
      console.error(
        'Rotate deliberately: write the token you want into both places and redeploy. ' +
          'Overwriting silently would either lock the API out of the tenant or let a stale ' +
          'token win.',
      );
      process.exitCode = 1;
    }
    return;
  }

  // --generate: the only mode that enumerates, because it is the only mode that has to.
  const orgs = await prisma.organization.findMany({ select: { id: true, name: true } });

  // Enumerating needs a bypass credential: `Organization` is FORCEd, so a non-bypass owner
  // sees zero rows and would sail through this loop reporting nothing to do. Refusing here is
  // the difference between "every tenant is covered" and "I could not see the tenants".
  if (orgs.length === 0) {
    console.error(
      'provision-tenant-tokens: enumerated 0 organisations. That is a credential problem, ' +
        'not an empty database: "Organization" is FORCE ROW LEVEL SECURITY, so this script ' +
        'needs a role with BYPASSRLS. Point SEED_DATABASE_URL at the seed role, or use the ' +
        'bootstrap superuser locally.',
    );
    process.exit(1);
  }

  const known = new Set(orgs.map((o) => o.id));

  const unknown = [...fromEnv.keys()].filter((id) => !known.has(id));
  if (unknown.length > 0) {
    console.error(
      `provision-tenant-tokens: TENANT_TOKENS names ${unknown.length} organisation(s) that do not exist:\n` +
        unknown.map((id) => `  ${id}`).join('\n'),
    );
    process.exit(1);
  }

  const rows = await prisma.tenantKey.findMany({
    select: { organizationId: true, token: true },
  });
  const byOrg = new Map(rows.map((r) => [r.organizationId, r.token]));

  const printed: string[] = [];
  const conflicts: string[] = [];
  const missing: string[] = [];
  let created = 0;

  for (const org of orgs) {
    const envToken = fromEnv.get(org.id);
    const rowToken = byOrg.get(org.id);

    if (rowToken !== undefined && envToken !== undefined && rowToken !== envToken) {
      conflicts.push(`  ${org.id} (${org.name}): the environment and the table disagree`);
      continue;
    }

    if (rowToken !== undefined) {
      printed.push(`${org.id}=${rowToken}`);
      continue;
    }

    if (envToken !== undefined) {
      await prisma.tenantKey.create({
        data: { organizationId: org.id, token: envToken },
      });
      created += 1;
      printed.push(`${org.id}=${envToken}`);
      continue;
    }

    // No token anywhere. In --generate mode that is the whole point: mint one and print it.
    if (generate) {
      const token = mint();
      await prisma.tenantKey.create({
        data: { organizationId: org.id, token },
      });
      created += 1;
      printed.push(`${org.id}=${token}`);
      continue;
    }

    missing.push(`  ${org.id} (${org.name})`);
  }

  console.log(`organisations: ${orgs.length}`);
  console.log(`tenant tokens minted: ${created}`);
  console.log(`table rows: ${rows.length + created}`);

  if (conflicts.length > 0) {
    console.error(
      `\nREFUSING: ${conflicts.length} conflict(s) between the environment and the table:`,
    );
    console.error(conflicts.join('\n'));
    console.error(
      '\nRotate deliberately: write the token you want into both places, or clear the row and ' +
        'let this script mint a new one, then redeploy the API so its environment matches.',
    );
    process.exitCode = 1;
    return;
  }

  if (missing.length > 0) {
    console.error(
      `\n${missing.length} organisation(s) have no token. Every query for them returns nothing. ` +
        'Re-run with --generate to mint tokens, or set TENANT_TOKENS and re-run this script:',
    );
    console.error(missing.join('\n'));
    process.exitCode = 1;
  }

  // Always print the full line when generating: the operator has to paste it somewhere. It is
  // a secret, so it goes to stdout of a command they run, not into a log they read later.
  if (generate || created > 0) {
    console.log('\nTENANT_TOKENS=' + printed.join(','));
  }
}

main()
  .catch((error: unknown) => {
    console.error('provision-tenant-tokens failed:', error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
