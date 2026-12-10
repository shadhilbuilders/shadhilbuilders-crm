// The WhatsApp inbox list on a real database (2026-12-10).
//
// Two things this must prove, both of which a stub cannot:
//   1. Only LEAD threads are listed. The WhatsappUnknownContact branch is gone;
//      a legacy contact row with messages must not surface as a conversation.
//   2. The visibility split is the RLS policy: an admin sees every thread in the
//      org, a sales exec sees only the leads they own. The role GATE is covered
//      separately in users/roles.wa-inbox.test.ts; this is the data underneath it.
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
const P = 'test-chat-lead-only-';

const ids = {
  admin: `${P}admin-${RUN}`,
  exec: `${P}exec-${RUN}`,
  otherExec: `${P}other-${RUN}`,
  project: `${P}proj-${RUN}`,
  team: `${P}team-${RUN}`,
  lead: `${P}lead-${RUN}`,
  otherLead: `${P}lead2-${RUN}`,
  contact: `${P}contact-${RUN}`,
  leadMessage: `${P}msg-${RUN}`,
  otherLeadMessage: `${P}msg2-${RUN}`,
  contactMessage: `${P}msgc-${RUN}`,
};

const LEAD_PHONE = `95${String(RUN).slice(-8)}`;
const OTHER_LEAD_PHONE = `96${String(RUN).slice(-8)}`;
const CONTACT_PHONE = `97${String(RUN).slice(-8)}`;

let tenant: TestTenant;
let ORG: string;

function actor(sub: string, role: JwtPayload['role']): JwtPayload {
  return {
    sub,
    email: `${sub}@example.com`,
    role,
    organizationId: ORG,
    iat: 0,
    exp: 0,
    iss: 'shadhil-crm',
  };
}

function makeService(): ChatService {
  const catalog = { textFor: vi.fn().mockResolvedValue('') };
  return new ChatService(
    { $client: prisma } as unknown as PrismaService,
    { enqueue: vi.fn() } as never,
    undefined,
    undefined,
    undefined,
    catalog as never,
  );
}

describe.skipIf(!HAS_DB)('WhatsApp inbox lists leads only', () => {
  beforeAll(async () => {
    tenant = await createTestTenant('chat-lead-only');
    ORG = tenant.organizationId;
    const admin = tenant.admin;

    for (const [id, role] of [
      [ids.admin, 'ADMIN'],
      [ids.exec, 'SALES_EXEC'],
      [ids.otherExec, 'SALES_EXEC'],
    ] as const) {
      await admin.user.create({
        data: { id, email: `${id}@example.com`, name: id, role, organizationId: ORG },
      });
    }
    await admin.project.create({
      data: {
        id: ids.project,
        name: 'lead only',
        slug: `${P}${RUN}`,
        address: 't',
        organizationId: ORG,
      },
    });
    await admin.team.create({
      data: { id: ids.team, name: `lead only ${RUN}`, organizationId: ORG },
    });
    await admin.lead.create({
      data: {
        id: ids.lead,
        name: 'Owned Lead',
        phone: LEAD_PHONE,
        phoneE164: LEAD_PHONE,
        source: 'WHATSAPP',
        ownerId: ids.exec,
        ownerType: 'SALES_EXEC',
        teamId: ids.team,
        organizationId: ORG,
        projectId: ids.project,
      },
    });
    await admin.lead.create({
      data: {
        id: ids.otherLead,
        name: 'Someone Else Lead',
        phone: OTHER_LEAD_PHONE,
        phoneE164: OTHER_LEAD_PHONE,
        source: 'WHATSAPP',
        ownerId: ids.otherExec,
        ownerType: 'SALES_EXEC',
        teamId: ids.team,
        organizationId: ORG,
        projectId: ids.project,
      },
    });
    // One inbound per thread: the unread count is what distinguishes them.
    await admin.message.create({
      data: {
        id: ids.leadMessage,
        organizationId: ORG,
        leadId: ids.lead,
        direction: 'IN',
        channel: 'WHATSAPP',
        kind: 'CUSTOMER',
        body: 'hello from my lead',
      },
    });
    await admin.message.create({
      data: {
        id: ids.otherLeadMessage,
        organizationId: ORG,
        leadId: ids.otherLead,
        direction: 'IN',
        channel: 'WHATSAPP',
        kind: 'CUSTOMER',
        body: 'hello from their lead',
      },
    });
    // A LONE number: a contact row plus a message, with no lead holding the
    // phone. This is exactly the shape that used to appear as an "Unknown"
    // conversation and must now be invisible.
    await admin.whatsappUnknownContact.create({
      data: {
        id: ids.contact,
        phoneE164: CONTACT_PHONE,
        organizationId: ORG,
        firstMessageAt: new Date(),
        lastMessageAt: new Date(),
        firstMessageBody: 'who am i',
      },
    });
    await admin.message.create({
      data: {
        id: ids.contactMessage,
        organizationId: ORG,
        contactId: ids.contact,
        direction: 'IN',
        channel: 'WHATSAPP',
        kind: 'CUSTOMER',
        body: 'who am i',
      },
    });
  }, 60_000);

  afterAll(async () => {
    await tenant?.dispose();
  }, 60_000);

  it('an org admin sees every lead thread and no contact thread', async () => {
    const result = await makeService().conversations(actor(ids.admin, 'ADMIN'), {
      limit: 50,
      offset: 0,
    } as never);

    const threadIds = result.rows.map((row) => row.threadId);
    expect(threadIds).toContain(ids.lead);
    expect(threadIds).toContain(ids.otherLead);
    expect(threadIds).not.toContain(ids.contact);
    expect(result.rows.every((row) => row.threadKind === 'LEAD')).toBe(true);
  });

  it('a sales exec sees only the lead they own', async () => {
    const result = await makeService().conversations(actor(ids.exec, 'SALES_EXEC'), {
      limit: 50,
      offset: 0,
    } as never);

    const threadIds = result.rows.map((row) => row.threadId);
    expect(threadIds).toContain(ids.lead);
    expect(threadIds).not.toContain(ids.otherLead);
    expect(threadIds).not.toContain(ids.contact);
  });

  it('unread counts ignore contact threads', async () => {
    const result = await makeService().conversations(actor(ids.exec, 'SALES_EXEC'), {
      limit: 50,
      offset: 0,
    } as never);

    // One inbound on the owned lead. The contact's inbound is not a thread the
    // exec can see, so it must not inflate the badge.
    expect(result.totalUnread).toBe(1);
  });
});
