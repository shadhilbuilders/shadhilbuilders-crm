// Real-DB proof of the unknown-contact notification (2026-12-08).
//
// The unit tests pin the fan-out against mocks. This one pins the thing a mock
// cannot: whether RLS lets the webhook's CRON_SERVICE context (a) READ the org's
// admins and owner and (b) WRITE a Notification for each of them. A policy that
// denied either would silence the feature while every unit test stayed green -
// the users list would come back empty, or the insert would be refused, and the
// only symptom in production would be a bell that never rings.
//
// Skipped without DATABASE_URL, same as the other DB-backed suites.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma as runtimePrisma, type PrismaClient } from '@shadhil/database';

import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.module';
import { createTestTenant, type TestTenant } from '../test-utils/test-tenant';
import {
  InboundChatNotifierService,
  UNKNOWN_CONTACT_NOTIFICATION_TYPE,
} from './inbound-chat-notifier.service';

const HAS_DB = Boolean(process.env.DATABASE_URL);
const prisma: PrismaClient | null = HAS_DB ? runtimePrisma : null;
const RUN = Date.now();
const P = 'test-unknown-notify-';

const ids = {
  admin: `${P}admin-${RUN}`,
  owner: `${P}owner-${RUN}`,
  telecaller: `${P}telecaller-${RUN}`,
};

let tenant: TestTenant;
let ORG: string;

function build(): InboundChatNotifierService {
  const prismaService = { $client: prisma } as unknown as PrismaService;
  return new InboundChatNotifierService(prismaService, new NotificationsService(prismaService));
}

describe.skipIf(!HAS_DB)('unknown-contact notification on a real database', () => {
  beforeAll(async () => {
    tenant = await createTestTenant('unknown-contact-notify');
    ORG = tenant.organizationId;
    for (const [id, role] of [
      [ids.admin, 'ADMIN'],
      [ids.owner, 'OWNER'],
      [ids.telecaller, 'TELECALLER'],
    ] as const) {
      await tenant.admin.user.create({
        data: { id, email: `${id}@example.com`, name: id, role, organizationId: ORG },
      });
    }
  }, 60_000);

  afterAll(async () => {
    await tenant?.dispose();
  }, 60_000);

  it('writes one row per admin and the owner, and none for a telecaller', async () => {
    await build().notifyUnknownContact({
      organizationId: ORG,
      phoneE164: '+919876500001',
      body: 'Is the 3BHK available?',
    });

    const rows = await tenant.admin.notification.findMany({
      where: { organizationId: ORG, type: UNKNOWN_CONTACT_NOTIFICATION_TYPE },
      select: { userId: true, title: true, leadId: true, projectId: true },
    });

    expect(rows.map((r) => r.userId).sort()).toEqual([ids.admin, ids.owner].sort());
    for (const row of rows) {
      expect(row.title).toBe('New WhatsApp enquiry from +919876500001');
      // Org-level: nothing to anchor it to, and the inbox filter knows the type.
      expect(row.leadId).toBeNull();
      expect(row.projectId).toBeNull();
    }
  }, 60_000);

  it('folds a second message from the same number into the unread row', async () => {
    await build().notifyUnknownContact({
      organizationId: ORG,
      phoneE164: '+919876500001',
      body: 'Second message',
    });

    const rows = await tenant.admin.notification.findMany({
      where: { organizationId: ORG, type: UNKNOWN_CONTACT_NOTIFICATION_TYPE },
    });
    expect(rows).toHaveLength(2); // one per recipient, still
    expect(rows.every((r) => r.body === 'Second message')).toBe(true);
  }, 60_000);

  it('keeps a different number in its own row', async () => {
    await build().notifyUnknownContact({
      organizationId: ORG,
      phoneE164: '+919876500002',
      body: 'Different number',
    });

    const rows = await tenant.admin.notification.findMany({
      where: { organizationId: ORG, type: UNKNOWN_CONTACT_NOTIFICATION_TYPE },
      orderBy: { title: 'asc' },
      select: { title: true },
    });
    expect(rows.map((r) => r.title)).toEqual([
      'New WhatsApp enquiry from +919876500001',
      'New WhatsApp enquiry from +919876500001',
      'New WhatsApp enquiry from +919876500002',
      'New WhatsApp enquiry from +919876500002',
    ]);
  }, 60_000);
});
