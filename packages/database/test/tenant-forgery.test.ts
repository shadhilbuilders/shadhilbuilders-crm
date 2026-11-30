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

// 2026-11-30: the outbox insert needed real parents, because Message and
// OutboundMessage carry foreign keys and the exactly-one-of lead/contact CHECK.
// A contact is the cheapest valid thread: no project, no team, no owner.
const CONTACT_ID = `${TAG}-contact`.padEnd(24, '0');
const MSG_ALLOWED = `${TAG}-msg-allowed`.padEnd(24, '0');
const MSG_REFUSED = `${TAG}-msg-refused`.padEnd(24, '0');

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
  await direct.whatsappUnknownContact.create({
    data: {
      id: CONTACT_ID,
      organizationId: ORG_CALLER,
      phoneE164: `91${TAG}`.slice(0, 15).padEnd(12, '7'),
      firstMessageAt: new Date(),
      lastMessageAt: new Date(),
    },
  });
  await direct.message.createMany({
    data: [MSG_ALLOWED, MSG_REFUSED].map((id) => ({
      id,
      organizationId: ORG_CALLER,
      direction: 'OUT' as const,
      channel: 'WHATSAPP' as const,
      body: `${TAG} fixture`,
      contactId: CONTACT_ID,
    })),
  });
});

afterAll(async () => {
  if (HAS_DB) {
    await direct.outboundMessage.deleteMany({
      where: { messageId: { in: [MSG_ALLOWED, MSG_REFUSED] } },
    });
    await direct.message.deleteMany({ where: { id: { in: [MSG_ALLOWED, MSG_REFUSED] } } });
    await direct.whatsappUnknownContact.deleteMany({ where: { id: CONTACT_ID } });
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

  // ── The outbox insert: the straggler policy (2026-11-30) ──────────────────
  // outbound_insert_authenticated was created on 2026-09-04 and checked only that
  // app.user_id was set, so it was the one org comparison the T-ORG and
  // T-TENANT-TOKEN sweeps never reached. Measured on production: a session holding the
  // TEST org's token and org inserted an OutboundMessage carrying the PRODUCTION org
  // id, with a production Message and Lead attached. The caller could not read the row
  // back, but the cron claims PENDING rows as CRON_SERVICE and sends them, so that was
  // a way to queue a WhatsApp message inside another tenant.
  const insertFor = (
    tx: { $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<number> },
    id: string,
    messageId: string,
    organizationId: string,
  ) =>
    tx.$executeRawUnsafe(
      `INSERT INTO "OutboundMessage" (id, "messageId", "contactId", "sendType", status, attempts, "createdAt", "updatedAt", "organizationId")
       VALUES ($1, $2, $3, 'FREEFORM', 'PENDING', 0, now(), now(), $4)`,
      id,
      messageId,
      CONTACT_ID,
      organizationId,
    );

  it('refuses an outbox row stamped for another tenant, even with a real token for its own', async () => {
    const id = `${TAG}-forged-outbox`.padEnd(24, '0');

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`select set_config('app.user_id', $1, true)`, `${TAG}-user`);
        await tx.$executeRawUnsafe(`select set_config('app.user_role', 'ADMIN', true)`);
        await tx.$executeRawUnsafe(`select set_config('app.user_org_id', $1, true)`, ORG_CALLER);
        await tx.$executeRawUnsafe(`select set_config('app.tenant_token', $1, true)`, CALLER_TOKEN);

        return insertFor(tx, id, MSG_REFUSED, ORG_VICTIM);
      }),
    ).rejects.toThrow(/row-level security|permission denied/i);

    const landed = await direct.outboundMessage.count({ where: { id } });
    expect(landed).toBe(0);
  });

  it('still lets the caller enqueue for its own tenant', async () => {
    const id = `${TAG}-own-outbox`.padEnd(24, '0');

    const written = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`select set_config('app.user_id', $1, true)`, `${TAG}-user`);
      await tx.$executeRawUnsafe(`select set_config('app.user_role', 'ADMIN', true)`);
      await tx.$executeRawUnsafe(`select set_config('app.user_org_id', $1, true)`, ORG_CALLER);
      await tx.$executeRawUnsafe(`select set_config('app.tenant_token', $1, true)`, CALLER_TOKEN);

      return insertFor(tx, id, MSG_ALLOWED, ORG_CALLER);
    });

    expect(written).toBe(1);
    const landed = await direct.outboundMessage.count({
      where: { id, organizationId: ORG_CALLER },
    });
    expect(landed).toBe(1);
  });
});
