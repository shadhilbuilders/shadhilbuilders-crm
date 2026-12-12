// FreJunCredential against the REAL database, where the policy lives
// (2026-12-12).
//
// protects= a softphone credential is visible and writable ONLY by the user who
//           owns it, and only inside their own organisation. The tokens grant
//           telephony on the org's FreJun account, so a leak here is a standing
//           grant on a phone system, not just a data exposure;
// fails_when= the table loses FORCE RLS, a policy compares organizationId without
//           the userId, or the insert/update WITH CHECK lets a caller write a row
//           belonging to someone else;
// why here= the unit suite stubs withRlsContext, so it cannot tell a policy
//           rejection from a success. That is precisely how the webhook bug
//           shipped (see frejun-resolve.db.test.ts);
// no_claim= the OAuth exchange and token refresh themselves (credentials
//           service), and encryption at rest (token-crypto.test.ts).
// Skips cleanly with no DATABASE_URL, like the other DB-backed suites.
import { createId } from '@paralleldrive/cuid2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma as runtimePrisma, withRlsContext, type PrismaClient } from '@shadhil/database';

import { createTestTenant, type TestTenant } from '../test-utils/test-tenant';

const HAS_DB = Boolean(process.env.DATABASE_URL);

describe.skipIf(!HAS_DB)('FreJunCredential (live database, FORCE RLS)', () => {
  const prisma = runtimePrisma as PrismaClient;
  let tenant: TestTenant;
  let other: TestTenant;
  let ORG: string;
  let OTHER_ORG: string;
  let USER_A: string;
  let USER_B: string;
  let OUTSIDER: string;
  const CRED_ID = `cred-${createId()}`;

  const actor = (userId: string, organizationId: string) => ({
    userId,
    role: 'TELECALLER' as const,
    organizationId,
  });

  async function seedUser(admin: TestTenant['admin'], organizationId: string, label: string) {
    const id = `u-${label}-${createId()}`;
    await admin.user.create({
      data: { id, email: `${id}@example.test`, name: label, organizationId },
    });
    return id;
  }

  beforeAll(async () => {
    tenant = await createTestTenant('frejuncred');
    other = await createTestTenant('frejuncred-other');
    ORG = tenant.organizationId;
    OTHER_ORG = other.organizationId;
    USER_A = await seedUser(tenant.admin, ORG, 'a');
    USER_B = await seedUser(tenant.admin, ORG, 'b');
    OUTSIDER = await seedUser(other.admin, OTHER_ORG, 'outsider');

    // The owner writes the row the way the credentials service will.
    await withRlsContext(prisma, actor(USER_A, ORG), async (tx) => {
      await tx.freJunCredential.create({
        data: {
          id: CRED_ID,
          organizationId: ORG,
          userId: USER_A,
          frejunEmail: 'contact@shadhilbuilders.in',
          accessTokenEnc: 'v1:iv:tag:ct',
          refreshTokenEnc: 'v1:iv:tag:ct',
          accessExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
    });
  }, 60_000);

  afterAll(async () => {
    if (tenant !== undefined) await tenant.dispose();
    if (other !== undefined) await other.dispose();
  }, 60_000);

  it('lets the owning user read their own credential', async () => {
    const rows = await withRlsContext(prisma, actor(USER_A, ORG), (tx) =>
      tx.freJunCredential.findMany({ where: { id: CRED_ID } }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.frejunEmail).toBe('contact@shadhilbuilders.in');
  });

  it('hides it from a colleague in the same organisation', async () => {
    // Same tenant, different person. A telecaller has no business holding
    // another telecaller's telephony grant.
    const rows = await withRlsContext(prisma, actor(USER_B, ORG), (tx) =>
      tx.freJunCredential.findMany({ where: { id: CRED_ID } }),
    );
    expect(rows).toHaveLength(0);
  });

  it('hides it from another organisation entirely', async () => {
    const rows = await withRlsContext(prisma, actor(OUTSIDER, OTHER_ORG), (tx) =>
      tx.freJunCredential.findMany({ where: { id: CRED_ID } }),
    );
    expect(rows).toHaveLength(0);
  });

  it('refuses an update from a colleague, leaving the row untouched', async () => {
    const changed = await withRlsContext(prisma, actor(USER_B, ORG), (tx) =>
      tx.freJunCredential.updateMany({
        where: { id: CRED_ID },
        data: { frejunEmail: 'hijacked@example.test' },
      }),
    );
    // USING filters the row out, so the update matches nothing rather than
    // throwing. Either way the row is unchanged.
    expect(changed.count).toBe(0);

    const after = await tenant.admin.freJunCredential.findUnique({ where: { id: CRED_ID } });
    expect(after?.frejunEmail).toBe('contact@shadhilbuilders.in');
  });

  it('refuses a delete from a colleague', async () => {
    const deleted = await withRlsContext(prisma, actor(USER_B, ORG), (tx) =>
      tx.freJunCredential.deleteMany({ where: { id: CRED_ID } }),
    );
    expect(deleted.count).toBe(0);

    const still = await tenant.admin.freJunCredential.findUnique({ where: { id: CRED_ID } });
    expect(still).not.toBeNull();
  });

  it('refuses an insert that names another user, even inside the same org', async () => {
    // The WITH CHECK is the arm that stops "write a credential on behalf of
    // somebody else", which would otherwise hand them a token they never
    // consented to.
    await expect(
      withRlsContext(prisma, actor(USER_B, ORG), (tx) =>
        tx.freJunCredential.create({
          data: {
            id: `cred-${createId()}`,
            organizationId: ORG,
            userId: USER_A,
            frejunEmail: 'forged@example.test',
            accessTokenEnc: 'v1:iv:tag:ct',
            refreshTokenEnc: 'v1:iv:tag:ct',
            accessExpiresAt: new Date(Date.now() + 60_000),
          },
        }),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('lets the owning user update their own tokens on refresh', async () => {
    const changed = await withRlsContext(prisma, actor(USER_A, ORG), (tx) =>
      tx.freJunCredential.updateMany({
        where: { id: CRED_ID },
        data: { accessTokenEnc: 'v1:new-iv:new-tag:new-ct' },
      }),
    );
    expect(changed.count).toBe(1);
  });
});
