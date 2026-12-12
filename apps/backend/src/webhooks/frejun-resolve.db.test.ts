// The FreJun route against the REAL database, where the RLS policies live
// (2026-12-11).
//
// protects= a delivery that names an organisation's DID is resolved to that
//           organisation even though the handler starts with no tenant context,
//           and its dedup row is written under the CRON_SERVICE policy that
//           WebhookEvent documents;
// fails_when= the organisation lookup runs as a context-free read (Organization
//           is FORCE RLS, which returns no rows - production showed that as
//           "unknown virtual number" on every single delivery), or the dedup row
//           is inserted without the policy's context;
// no_claim= the Call row and its owner, which call-events.db.test.ts proves
//           against this same database, and the signature guard, which has its
//           own suite.
//
// The unit suite stubs withRlsContext, so it cannot tell a policy rejection from
// a success. That is exactly how the bug shipped, which is why this file exists.
// Skips cleanly with no DATABASE_URL, like the other DB-backed suites.
import { createId } from '@paralleldrive/cuid2';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma as runtimePrisma, withRlsContext, type PrismaClient } from '@shadhil/database';

import { NotificationsService } from '../notifications/notifications.service';
import { CallEventsService } from '../telephony/call-events.service';
import { TELEPHONY_PROVIDER, type ParsedCallEvent } from '../telephony/telephony.provider';
import { createTestTenant, type TestTenant } from '../test-utils/test-tenant';
import { WebhooksController } from './webhooks.controller';

const HAS_DB = Boolean(process.env.DATABASE_URL);

describe.skipIf(!HAS_DB)('POST /webhooks/frejun (live database)', () => {
  const prisma = runtimePrisma as PrismaClient;
  let tenant: TestTenant;
  let ORG: string;
  let DID: string;
  let OWNER: string;
  let controller: WebhooksController;
  // Unique per run: WebhookEvent.externalId is globally unique, so a fixed id
  // would make the second run of this file look like a duplicate of the first.
  const CALL_ID = `pcall-${createId()}`;

  const payload = (): ParsedCallEvent => ({
    providerCallId: CALL_ID,
    transactionId: null,
    eventName: 'call.status',
    status: 'RINGING',
    rawStatus: 'ringing',
    direction: 'INBOUND',
    creatorEmail: null,
    virtualNumber: DID,
    fromNumber: '+919445040411',
    toNumber: null,
    startedAt: new Date(),
    answeredAt: null,
    endedAt: null,
    durationSec: null,
    recordingUrl: null,
  });

  beforeAll(async () => {
    tenant = await createTestTenant('frejun-resolve');
    ORG = tenant.organizationId;
    const admin = tenant.admin;

    // Derived per run from the tenant id. The test database holds other suites'
    // organisations running in parallel, and a DID shared with one of them makes
    // the route refuse the delivery as ambiguous - correct behaviour, and useless
    // for what this file means to prove.
    const digits = ORG.replace(/\D/g, '').padEnd(9, '7').slice(0, 9);
    DID = `+916${digits}`;

    await admin.organization.update({
      where: { id: ORG },
      data: { telephonyEnabled: true, telephonyDid: DID },
    });
    await admin.tenantKey.create({ data: { organizationId: ORG, token: createId() } });

    OWNER = createId();
    await admin.user.create({
      data: {
        id: OWNER,
        email: `${OWNER}@example.test`,
        name: 'Resolve owner',
        organizationId: ORG,
      },
    });

    const project = createId();
    await admin.project.create({
      data: {
        id: project,
        name: 'Resolve project',
        slug: project,
        address: 'x',
        organizationId: ORG,
      },
    });

    const team = createId();
    await admin.team.create({
      data: { id: team, name: 'Resolve team', organizationId: ORG, managerId: OWNER },
    });

    const lead = createId();
    const PHONE = '919445040411';
    await admin.lead.create({
      data: {
        id: lead,
        name: 'Caller who rings in',
        phone: PHONE,
        phoneE164: PHONE,
        ownerId: OWNER,
        ownerType: 'TELECALLER',
        teamId: team,
        organizationId: ORG,
        projectId: project,
      },
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        {
          provide: CallEventsService,
          useValue: new CallEventsService(
            { $client: prisma } as never,
            {
              ensureLead: async () => null,
            } as never,
          ),
        },
        {
          provide: NotificationsService,
          useValue: new NotificationsService({ $client: prisma } as never),
        },
        { provide: TELEPHONY_PROVIDER, useValue: { parseEvent: (): ParsedCallEvent => payload() } },
      ],
    }).compile();
    controller = moduleRef.get(WebhooksController);
  }, 60_000);

  afterAll(async () => {
    if (tenant !== undefined) await tenant.dispose();
  }, 60_000);

  it('reads nothing when an organisation is queried without a tenant context', async () => {
    // The bug, stated as an assertion. If this ever returns a row, FORCE RLS on
    // Organization was weakened and the tenant-scoped lookup below stops being
    // load-bearing.
    const blind = await prisma.organization.findFirst({ where: { telephonyDid: DID } });
    expect(blind).toBeNull();

    const scoped = await withRlsContext(
      prisma,
      { userId: 'cron-service', role: 'CRON_SERVICE', organizationId: ORG },
      (tx) => tx.organization.findFirst({ where: { telephonyDid: DID }, select: { id: true } }),
    );
    expect(scoped?.id).toBe(ORG);
  });

  it('records the delivery against the organisation that owns the DID', async () => {
    const result = await controller.frejunInbound({ event: 'call.status' });
    expect(result).toEqual({ ok: true });

    const events = await tenant.admin.webhookEvent.findMany({ where: { organizationId: ORG } });
    expect(events).toHaveLength(1);
    expect(events[0]?.externalId).toBe(`${CALL_ID}:call.status:ringing`);
    expect(events[0]?.source).toBe('FREJUN');

    // And the call itself lands, owned by the lead's owner: the delivery is not
    // just recorded, it is applied. The Call insert runs as CRON_SERVICE, which
    // the table's policies have to allow.
    const calls = await tenant.admin.call.findMany({ where: { organizationId: ORG } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.userId).toBe(OWNER);
  });

  it('treats a repeat delivery of the same event as a duplicate', async () => {
    const result = await controller.frejunInbound({ event: 'call.status' });
    expect(result).toEqual({ ok: true, duplicate: true });

    const events = await tenant.admin.webhookEvent.findMany({ where: { organizationId: ORG } });
    expect(events).toHaveLength(1);
    const calls = await tenant.admin.call.findMany({ where: { organizationId: ORG } });
    expect(calls).toHaveLength(1);
  });
});
