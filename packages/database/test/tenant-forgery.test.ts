// ────────────────────────────────────────────────────────────────────────────
// Tenant identity: is it unforgeable? (2026-11-28)
// ────────────────────────────────────────────────────────────────────────────
// WHY THIS FILE EXISTS: every RLS policy used to key off session GUCs alone -
// `app.user_org_id`, `app.user_role`, `app.user_id` - so Postgres could not tell the
// application apart from anyone else holding the same credential. Measured on dev as
// `shadhil_app`: no GUCs, 0 leads; GUCs forged for the other three organisations, 31, 158
// and 66 leads. RLS stopped a bad JOIN, not a leaked `DATABASE_URL`.
//
// The gap is closed by T-TENANT-TOKEN: every org comparison now reads
// `(SELECT app_org_id())`, and that function returns the org only when `app.tenant_token`
// matches that organisation's row in `TenantKey`, a table the app role cannot read.
//
// This file used to pin the forgery at 1 row. It now pins the refusal at 0, which is the
// evidence the fix worked rather than a restatement of how the test is shaped.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';
import { createDirectPrismaClient } from '../src/test-db-isolation';

const HAS_DB = Boolean(process.env.DATABASE_URL);

const TAG = `tf${Date.now().toString(36)}`;
const ORG_VICTIM = `${TAG}victim`.padEnd(24, '0');
const ORG_CALLER = `${TAG}caller`.padEnd(24, '0');
const CALLER_TOKEN = `${TAG}-caller-token`;

const direct = createDirectPrismaClient();

beforeAll(async () => {
  if (!HAS_DB) return;
  await direct.organization.createMany({
    data: [
      { id: ORG_VICTIM, name: `${TAG} victim`, slug: `${TAG}-victim` },
      { id: ORG_CALLER, name: `${TAG} caller`, slug: `${TAG}-caller` },
    ],
  });
  // A token exists for the caller and for nobody else. The victim's org id is fully known
  // to this test and still has to be useless.
  await direct.tenantKey.create({
    data: { organizationId: ORG_CALLER, token: CALLER_TOKEN },
  });
});

afterAll(async () => {
  if (HAS_DB) {
    await direct.tenantKey.deleteMany({
      where: { organizationId: { in: [ORG_CALLER, ORG_VICTIM] } },
    });
    await direct.organization.deleteMany({
      where: { id: { in: [ORG_VICTIM, ORG_CALLER] } },
    });
  }
  await direct.$disconnect();
});

describe.skipIf(!HAS_DB)('tenant identity', () => {
  it('hides another tenant when the session carries no tenant', async () => {
    const seen = await prisma.organization.count({ where: { id: ORG_VICTIM } });

    expect(seen).toBe(0);
  });

  it('refuses a forged org, even with a valid role and user set', async () => {
    // The exact attack that used to return 1 row: point the session at the victim's org.
    // No token exists for that org, so app_org_id() resolves to NULL and the policy compares
    // against NULL, which matches nothing.
    const seen = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`select set_config('app.user_org_id', $1, true)`, ORG_VICTIM);
      await tx.$executeRawUnsafe(`select set_config('app.user_role', 'ADMIN', true)`);

      return tx.organization.count({ where: { id: ORG_VICTIM } });
    });

    expect(seen).toBe(0);
  });

  it('refuses a forged org even when the caller holds a real token for their own org', async () => {
    // Holding a valid token must not be a skeleton key: the token is checked against the
    // org in `app.user_org_id`, not against the caller's identity in general.
    const seen = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`select set_config('app.user_org_id', $1, true)`, ORG_VICTIM);
      await tx.$executeRawUnsafe(`select set_config('app.user_role', 'ADMIN', true)`);
      await tx.$executeRawUnsafe(`select set_config('app.tenant_token', $1, true)`, CALLER_TOKEN);

      return tx.organization.count({ where: { id: ORG_VICTIM } });
    });

    expect(seen).toBe(0);
  });

  it('refuses a wrong token for the right org', async () => {
    const seen = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`select set_config('app.user_org_id', $1, true)`, ORG_CALLER);
      await tx.$executeRawUnsafe(`select set_config('app.user_role', 'ADMIN', true)`);
      await tx.$executeRawUnsafe(`select set_config('app.tenant_token', 'not-the-token', true)`);

      return tx.organization.count({ where: { id: ORG_CALLER } });
    });

    expect(seen).toBe(0);
  });

  it('still shows the org when the org and its token agree', async () => {
    // The other half of the assertion: a mechanism that refuses everything would pass the
    // three tests above and break the product.
    const seen = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`select set_config('app.user_org_id', $1, true)`, ORG_CALLER);
      await tx.$executeRawUnsafe(`select set_config('app.user_role', 'ADMIN', true)`);
      await tx.$executeRawUnsafe(`select set_config('app.tenant_token', $1, true)`, CALLER_TOKEN);

      return tx.organization.count({ where: { id: ORG_CALLER } });
    });

    expect(seen).toBe(1);
  });
});
