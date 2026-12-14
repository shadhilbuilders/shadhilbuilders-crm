// ChatReadState RLS matrix (2026-12-14) - who may record a read position.
//
// Why this file exists: prod rejected every first read with
//
//   ERROR: 42501: new row violates row-level security policy for "ChatReadState"
//
// because `chat_read_state_own_insert`/`_own_update` demanded
// `app.user_role IN ('ADMIN','OWNER','MANAGER')`. A read position is personal,
// not a privilege, so the roles that answer customers (TELECALLER, SALES_EXEC)
// could never clear their own badge - and the failure only surfaced in prod,
// where the only rows that had ever been written came from an OWNER account.
//
// These assert the POLICIES, not the service: a correct service behind a policy
// that refuses the write is exactly the bug being fixed. Probes run under
// `SET LOCAL ROLE shadhil_app` with explicit GUCs inside a rolled-back
// transaction, which is the only way to see what Postgres actually does.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma, resolveTenantToken } from '../src/index';
import { createDirectPrismaClient } from '../src/test-db-isolation';
import { DATABASE_AVAILABLE } from './setup';

const owner = createDirectPrismaClient();

/** Marker used to unwind a probe transaction; never surfaces as a failure. */
class Rollback extends Error {}

interface ProbeTx {
  $queryRawUnsafe: <T = unknown>(sql: string) => Promise<T>;
  $executeRawUnsafe: (sql: string) => Promise<number>;
}

async function asApp(
  gucs: { userId: string; role: string; orgId: string },
  run: (tx: ProbeTx) => Promise<void>,
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE shadhil_app`);
      await tx.$executeRawUnsafe(`SET LOCAL app.user_id = '${gucs.userId}'`);
      await tx.$executeRawUnsafe(`SET LOCAL app.user_role = '${gucs.role}'`);
      await tx.$executeRawUnsafe(`SET LOCAL app.user_org_id = '${gucs.orgId}'`);
      const tenantToken = await resolveTenantToken(gucs.orgId);
      await tx.$executeRawUnsafe(`SET LOCAL app.tenant_token = '${tenantToken}'`);
      await run(tx as unknown as ProbeTx);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

const insertReadState = (tx: ProbeTx, id: string, userId: string, leadId: string) =>
  tx.$executeRawUnsafe(
    `INSERT INTO "ChatReadState" (id, "userId", "leadId", kind, "lastReadAt", "updatedAt")
     VALUES ('${id}', '${userId}', '${leadId}', 'CUSTOMER', now(), now())`,
  );

// Fixtures come from the seeded test database: a real lead and a real telecaller
// in the same org. Hardcoding ids would couple the matrix to one seed revision.
let TELECALLER_ID = '';
let ORG_ID = '';
let LEAD_ID = '';
let OTHER_USER_ID = '';
let FOREIGN_ORG_ID = '';
let ORGLESS_CONTACT_ID = '';
let FOREIGN_CONTACT_ID = '';

beforeAll(async () => {
  if (!DATABASE_AVAILABLE) return;

  const lead = await owner.lead.findFirst({
    where: { owner: { role: 'TELECALLER' } },
    select: { id: true, ownerId: true, organizationId: true },
  });
  if (lead === null)
    throw new Error('[chat-read-state-rls] no telecaller-owned lead to probe with');
  LEAD_ID = lead.id;
  TELECALLER_ID = lead.ownerId;
  ORG_ID = lead.organizationId;

  const other = await owner.user.findFirst({
    where: { organizationId: ORG_ID, id: { not: TELECALLER_ID } },
    select: { id: true },
  });
  if (other === null) throw new Error('[chat-read-state-rls] no second user in the same org');
  OTHER_USER_ID = other.id;

  const foreignOrg = await owner.organization.findFirst({
    where: { id: { not: ORG_ID } },
    select: { id: true },
  });
  if (foreignOrg === null) throw new Error('[chat-read-state-rls] no second organization');
  FOREIGN_ORG_ID = foreignOrg.id;

  // A contact nobody has claimed yet (organizationId IS NULL, the T-ORG case)
  // and one already claimed by the other org.
  const stamp = Date.now();
  const orgless = await owner.whatsappUnknownContact.create({
    data: {
      id: `crs-orgless-${stamp}`,
      phoneE164: `9190000${String(stamp).slice(-6)}`,
      firstMessageAt: new Date(),
      lastMessageAt: new Date(),
      organizationId: null,
    },
    select: { id: true },
  });
  ORGLESS_CONTACT_ID = orgless.id;

  const foreign = await owner.whatsappUnknownContact.create({
    data: {
      id: `crs-foreign-${stamp}`,
      phoneE164: `9191111${String(stamp).slice(-6)}`,
      firstMessageAt: new Date(),
      lastMessageAt: new Date(),
      organizationId: FOREIGN_ORG_ID,
    },
    select: { id: true },
  });
  FOREIGN_CONTACT_ID = foreign.id;
});

afterAll(async () => {
  await owner.$disconnect();
});

describe.skipIf(!DATABASE_AVAILABLE)('ChatReadState RLS', () => {
  it('lets a telecaller record their own read position on a lead in their org', async () => {
    await asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
      // The exact statement prod refused.
      await insertReadState(tx, 'crs-own-tc', TELECALLER_ID, LEAD_ID);
      const rows = await tx.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*)::bigint AS n FROM "ChatReadState" WHERE id = 'crs-own-tc'`,
      );
      expect(Number(rows[0]?.n ?? 0)).toBe(1);
    });
  });

  it('lets the same telecaller update it, so a second read moves the position', async () => {
    await asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
      await insertReadState(tx, 'crs-upd-tc', TELECALLER_ID, LEAD_ID);
      const moved = await tx.$executeRawUnsafe(
        `UPDATE "ChatReadState" SET "lastReadAt" = now() WHERE id = 'crs-upd-tc'`,
      );
      expect(moved).toBe(1);
    });
  });

  it('refuses to record a read position for somebody else', async () => {
    await expect(
      asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
        await insertReadState(tx, 'crs-forged', OTHER_USER_ID, LEAD_ID);
      }),
    ).rejects.toThrow(/row-level security/);
  });

  it('refuses a read position pointing at another org’s contact thread', async () => {
    await expect(
      asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "ChatReadState" (id, "userId", "contactId", kind, "lastReadAt", "updatedAt")
           VALUES ('crs-cross-contact', '${TELECALLER_ID}', '${FOREIGN_CONTACT_ID}', 'CUSTOMER', now(), now())`,
        );
      }),
    ).rejects.toThrow(/row-level security/);
  });

  it('refuses a telecaller a read position on a contact they cannot see', async () => {
    // An unclaimed contact is visible only to ADMIN/OWNER/MANAGER, so a
    // telecaller storing a read position on it would be storing state for a
    // thread that is not on their screen.
    await expect(
      asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "ChatReadState" (id, "userId", "contactId", kind, "lastReadAt", "updatedAt")
           VALUES ('crs-orgless', '${TELECALLER_ID}', '${ORGLESS_CONTACT_ID}', 'CUSTOMER', now(), now())`,
        );
      }),
    ).rejects.toThrow(/row-level security/);
  });

  it('lets an admin hold a read position on the same unclaimed contact', async () => {
    await asApp({ userId: OTHER_USER_ID, role: 'ADMIN', orgId: ORG_ID }, async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO "ChatReadState" (id, "userId", "contactId", kind, "lastReadAt", "updatedAt")
         VALUES ('crs-orgless-admin', '${OTHER_USER_ID}', '${ORGLESS_CONTACT_ID}', 'CUSTOMER', now(), now())`,
      );
      const rows = await tx.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*)::bigint AS n FROM "ChatReadState" WHERE id = 'crs-orgless-admin'`,
      );
      expect(Number(rows[0]?.n ?? 0)).toBe(1);
    });
  });

  it('hides another user’s read position from the caller', async () => {
    // Seeded with the privileged client so a row exists under a different user.
    await owner.chatReadState.create({
      data: { id: 'crs-other-vis', userId: OTHER_USER_ID, leadId: LEAD_ID, lastReadAt: new Date() },
    });
    try {
      await asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
        const rows = await tx.$queryRawUnsafe<Array<{ n: bigint }>>(
          `SELECT count(*)::bigint AS n FROM "ChatReadState" WHERE "userId" = '${OTHER_USER_ID}'`,
        );
        expect(Number(rows[0]?.n ?? 0)).toBe(0);
      });
    } finally {
      await owner.chatReadState.deleteMany({ where: { id: 'crs-other-vis' } });
    }
  });

  it('refuses a read position that points at no thread at all', async () => {
    await expect(
      asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: ORG_ID }, async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "ChatReadState" (id, "userId", kind, "lastReadAt", "updatedAt")
           VALUES ('crs-no-thread', '${TELECALLER_ID}', 'CUSTOMER', now(), now())`,
        );
      }),
    ).rejects.toThrow();
  });

  it('still refuses a foreign org id in the GUC, even with a matching lead', async () => {
    await expect(
      asApp({ userId: TELECALLER_ID, role: 'TELECALLER', orgId: FOREIGN_ORG_ID }, async (tx) => {
        await insertReadState(tx, 'crs-wrong-guc', TELECALLER_ID, LEAD_ID);
      }),
    ).rejects.toThrow(/row-level security/);
  });
});
