// T-TELEPHONY-AGENT (2026-12-11): an admin provisions a telecaller's FreJun
// agent id through PATCH /api/users/:id, and an empty value revokes it.
//
// DB-backed on purpose. `UsersService.update` runs inside withRlsContext and
// writes an audit row in the same transaction, so a stubbed Prisma would only
// prove that a mock was called. This exercises the real column, the real
// hierarchy check and the real '' -> null mapping against Postgres.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JwtPayload } from '@shadhil/auth';
import { prisma as runtimePrisma, type PrismaClient, withRlsContext } from '@shadhil/database';

import { PrismaService } from '../prisma/prisma.module';

import { UsersService } from './users.service';

const HAS_DB = Boolean(process.env.DATABASE_URL);
const ORG = 'ceid01lpfe1esm8jwsxid41k28';
const SUFFIX = 'test-agentid';

const admin: JwtPayload = {
  sub: `test-${SUFFIX}-admin`,
  email: `${SUFFIX}-admin@example.com`,
  role: 'ADMIN',
  organizationId: ORG,
  iat: 0,
  exp: 0,
  iss: 'shadhil-crm',
};

const telecaller: JwtPayload = {
  sub: `test-${SUFFIX}-caller`,
  email: `${SUFFIX}-caller@example.com`,
  role: 'TELECALLER',
  organizationId: ORG,
  iat: 0,
  exp: 0,
  iss: 'shadhil-crm',
};

const adminCtx = { userId: admin.sub, role: 'ADMIN' as const, organizationId: ORG };

describe.skipIf(!HAS_DB)('UsersService.update - telephony agent id', () => {
  const service = new UsersService({
    $client: runtimePrisma as unknown as PrismaClient,
  } as PrismaService);

  beforeAll(async () => {
    await withRlsContext(runtimePrisma, adminCtx, async (tx) => {
      const db = tx as unknown as PrismaClient;
      await db.auditLog.deleteMany({ where: { userId: admin.sub } });
      await db.user.deleteMany({ where: { id: { in: [admin.sub, telecaller.sub] } } });
      await db.user.create({
        data: {
          id: admin.sub,
          email: admin.email,
          name: 'agentid admin',
          role: 'ADMIN',
          organizationId: ORG,
        },
      });
      await db.user.create({
        data: {
          id: telecaller.sub,
          email: telecaller.email,
          name: 'agentid caller',
          role: 'TELECALLER',
          organizationId: ORG,
        },
      });
    });
  });

  afterAll(async () => {
    await withRlsContext(runtimePrisma, adminCtx, async (tx) => {
      const db = tx as unknown as PrismaClient;
      await db.auditLog.deleteMany({ where: { userId: admin.sub } });
      await db.user.deleteMany({ where: { id: { in: [admin.sub, telecaller.sub] } } });
    });
  });

  it('stores the agent id an admin sets', async () => {
    await service.update(admin, telecaller.sub, { frejunAgentId: '50aVB9g' });

    const stored = await withRlsContext(runtimePrisma, adminCtx, (tx) =>
      (tx as unknown as PrismaClient).user.findUnique({
        where: { id: telecaller.sub },
        select: { frejunAgentId: true },
      }),
    );
    expect(stored?.frejunAgentId).toBe('50aVB9g');
  });

  it('treats an empty string as a revocation, not a stored blank', async () => {
    await service.update(admin, telecaller.sub, { frejunAgentId: '' });

    const stored = await withRlsContext(runtimePrisma, adminCtx, (tx) =>
      (tx as unknown as PrismaClient).user.findUnique({
        where: { id: telecaller.sub },
        select: { frejunAgentId: true },
      }),
    );
    // null, never '': the dialer tests for null, and an empty string there
    // would look provisioned and then fail at the provider.
    expect(stored?.frejunAgentId).toBeNull();
  });

  it('leaves the column untouched when the patch omits it', async () => {
    await service.update(admin, telecaller.sub, { frejunAgentId: 'agent-keep' });
    await service.update(admin, telecaller.sub, { name: 'agentid caller renamed' });

    const stored = await withRlsContext(runtimePrisma, adminCtx, (tx) =>
      (tx as unknown as PrismaClient).user.findUnique({
        where: { id: telecaller.sub },
        select: { frejunAgentId: true, name: true },
      }),
    );
    expect(stored?.frejunAgentId).toBe('agent-keep');
    expect(stored?.name).toBe('agentid caller renamed');
  });

  it('refuses a telecaller editing their own agent id', async () => {
    await expect(
      service.update(telecaller, telecaller.sub, { frejunAgentId: 'self-provisioned' }),
    ).rejects.toBeDefined();
  });
});
