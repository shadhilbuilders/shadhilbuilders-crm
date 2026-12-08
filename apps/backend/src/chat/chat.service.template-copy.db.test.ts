// Real-DB proof of the template-copy repair (2026-12-08).
//
// The unit tests pin the mapping against a stub. This one pins the SQL: the
// conversations() query gained a join to "OutboundMessage" (to recover the
// template name and its variable values for the last message) and the UNION has
// to stay type-compatible in both branches. A stub cannot catch a broken query.
//
// Skipped without DATABASE_URL, same as the other DB-backed suites.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma as runtimePrisma, type PrismaClient } from '@shadhil/database';
import type { JwtPayload } from '@shadhil/auth';

import { PrismaService } from '../prisma/prisma.module';
import { createTestTenant, type TestTenant } from '../test-utils/test-tenant';
import { ChatService } from './chat.service';

const HAS_DB = Boolean(process.env.DATABASE_URL);
const prisma: PrismaClient | null = HAS_DB ? runtimePrisma : null;
const RUN = Date.now();
const P = `test-chatcopy-`;
const WELCOME = 'shadhil_welcome_enquiry';
const COPY = 'Hi {{1}}, thanks for reaching out to Shadhil Builders.';

const ids = {
  admin: `${P}admin-${RUN}`,
  exec: `${P}exec-${RUN}`,
  manager: `${P}manager-${RUN}`,
  project: `${P}proj-${RUN}`,
  team: `${P}team-${RUN}`,
  lead: `${P}lead-${RUN}`,
  message: `${P}msg-${RUN}`,
};

let tenant: TestTenant;
let ORG: string;

function actor(): JwtPayload {
  return {
    sub: ids.admin,
    email: `${ids.admin}@example.com`,
    role: 'ADMIN',
    organizationId: ORG,
    iat: 0,
    exp: 0,
    iss: 'shadhil-crm',
  };
}

function makeService(): ChatService {
  const catalog = { textFor: vi.fn().mockResolvedValue(COPY) };
  return new ChatService(
    { $client: prisma } as unknown as PrismaService,
    { enqueue: vi.fn() } as never,
    undefined,
    undefined,
    undefined,
    catalog as never,
  );
}

describe.skipIf(!HAS_DB)('template copy on a real database', () => {
  beforeAll(async () => {
    tenant = await createTestTenant('chat-template-copy');
    ORG = tenant.organizationId;
    const admin = tenant.admin;

    for (const [id, role] of [
      [ids.admin, 'ADMIN'],
      [ids.manager, 'MANAGER'],
      [ids.exec, 'SALES_EXEC'],
    ] as const) {
      await admin.user.create({
        data: { id, email: `${id}@example.com`, name: id, role, organizationId: ORG },
      });
    }
    await admin.project.create({
      data: {
        id: ids.project,
        name: 'copy',
        slug: `${P}${RUN}`,
        address: 't',
        organizationId: ORG,
      },
    });
    await admin.team.create({
      data: { id: ids.team, name: `copy ${RUN}`, managerId: ids.manager, organizationId: ORG },
    });
    await admin.lead.create({
      data: {
        id: ids.lead,
        name: 'Ravi Kumar',
        phone: `94${String(RUN).slice(-8)}`,
        phoneE164: `94${String(RUN).slice(-8)}`,
        source: 'WHATSAPP',
        ownerId: ids.exec,
        ownerType: 'SALES_EXEC',
        teamId: ids.team,
        organizationId: ORG,
        projectId: ids.project,
      },
    });
    // Exactly what sendWelcome wrote before this change: the placeholder
    // sentence in Message.body, the template details on the outbox row.
    await admin.message.create({
      data: {
        id: ids.message,
        organizationId: ORG,
        leadId: ids.lead,
        userId: ids.exec,
        direction: 'OUT',
        channel: 'WHATSAPP',
        kind: 'CUSTOMER',
        body: `Welcome message sent (${WELCOME}).`,
      },
    });
    await admin.outboundMessage.create({
      data: {
        messageId: ids.message,
        leadId: ids.lead,
        organizationId: ORG,
        sendType: 'TEMPLATE',
        templateName: WELCOME,
        templateVars: { '1': 'Ravi' },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await tenant?.dispose();
  }, 60_000);

  it('the thread shows the message, not the template name', async () => {
    const rows = await makeService().list(actor(), ids.lead, undefined, 50);
    const welcome = rows.find((row) => row.id === ids.message);
    expect(welcome?.body).toBe('Hi Ravi, thanks for reaching out to Shadhil Builders.');
  });

  it('the inbox list preview is repaired by the same rules', async () => {
    const result = await makeService().conversations(actor(), { limit: 50, offset: 0 } as never);
    const thread = result.rows.find((row) => row.threadId === ids.lead);
    expect(thread?.lastMessageBody).toBe('Hi Ravi, thanks for reaching out to Shadhil Builders.');
  });
});
