// CallEventsService against the REAL database (2026-12-11).
//
// protects= an inbound call from a lead's number is stored, owned by the lead's
//           owner, and the row really is visible to that owner under RLS; the
//           missed-call notification the webhook route emits is a row the owner
//           can read, which is the part unit tests cannot prove because the
//           INSERT policy checks app.user_id against the recipient;
// fails_when= the Call insert is rejected by the tenant policy, the notification
//           lands under a different user, or an unknown caller creates a row;
// no_claim= nothing about HTTP or the signature guard.
// Skips cleanly with no DATABASE_URL, like the other DB-backed suites.
import { createId } from '@paralleldrive/cuid2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma as runtimePrisma, withRlsContext, type PrismaClient } from '@shadhil/database';

import { NotificationsService } from '../notifications/notifications.service';
import { createTestTenant, type TestTenant } from '../test-utils/test-tenant';
import { CallEventsService } from './call-events.service';
import type { ParsedCallEvent } from './telephony.provider';

const HAS_DB = Boolean(process.env.DATABASE_URL);
const DID = '+918645625049';
const CALLER = '+919445450410';
const CALLER_E164 = '919445450410';

describe.skipIf(!HAS_DB)('CallEventsService (live database)', () => {
  const prisma = runtimePrisma as PrismaClient;
  // The lead factory is stubbed to null: this suite proves the RLS behaviour of
  // the row write, and creating a real lead would drag project resolution and
  // the assignment engine into it. The lead-creating path has its own unit test.
  const service = new CallEventsService(
    { $client: prisma } as never,
    {
      ensureLead: async () => null,
    } as never,
  );
  const notifications = new NotificationsService({ $client: prisma } as never);

  let tenant: TestTenant;
  let ORG: string;
  let OWNER: string;
  let LEAD: string;

  const event = (over: Partial<ParsedCallEvent> = {}): ParsedCallEvent => ({
    providerCallId: `pcall-${createId()}`,
    transactionId: null,
    eventName: 'call.status',
    status: 'RINGING',
    rawStatus: 'ringing',
    direction: 'INBOUND',
    creatorEmail: null,
    virtualNumber: DID,
    fromNumber: CALLER,
    toNumber: null,
    startedAt: new Date(),
    answeredAt: null,
    endedAt: null,
    durationSec: null,
    recordingUrl: null,
    ...over,
  });

  beforeAll(async () => {
    tenant = await createTestTenant('telephony');
    ORG = tenant.organizationId;
    const admin = tenant.admin;

    await admin.organization.update({
      where: { id: ORG },
      data: { telephonyEnabled: true, telephonyDid: DID },
    });
    // app_org_id() only answers when app.tenant_token matches this org's row, so
    // a freshly created tenant needs its key or every write fails 42501.
    await admin.tenantKey.create({ data: { organizationId: ORG, token: createId() } });

    OWNER = createId();
    await admin.user.create({
      data: {
        id: OWNER,
        email: `${OWNER}@example.test`,
        name: 'Telephony owner',
        organizationId: ORG,
      },
    });

    const project = createId();
    await admin.project.create({
      data: {
        id: project,
        name: 'Telephony project',
        slug: project,
        address: 'x',
        organizationId: ORG,
      },
    });

    const team = createId();
    await admin.team.create({
      data: { id: team, name: 'Telephony team', organizationId: ORG, managerId: OWNER },
    });

    LEAD = createId();
    await admin.lead.create({
      data: {
        id: LEAD,
        name: 'Caller with a lead',
        // The Lead_phone_equals_phoneE164 constraint wants the stored phone in
        // the same shape as the normalised column for a lead created this way.
        phone: CALLER_E164,
        phoneE164: CALLER_E164,
        ownerId: OWNER,
        ownerType: 'TELECALLER',
        teamId: team,
        organizationId: ORG,
        projectId: project,
      },
    });
  }, 60_000);

  afterAll(async () => {
    if (tenant !== undefined) await tenant.dispose();
  });

  it('stores an inbound call and attributes it to the lead owner', async () => {
    const applied = await service.apply(ORG, event({ status: 'RINGING' }));

    expect(applied).toMatchObject({ leadId: LEAD, assigneeId: OWNER, direction: 'INBOUND' });

    const row = await tenant.admin.call.findUnique({ where: { id: applied?.callId as string } });
    expect(row).toMatchObject({
      organizationId: ORG,
      leadId: LEAD,
      userId: OWNER,
      direction: 'INBOUND',
      status: 'RINGING',
      fromNumber: CALLER,
      toNumber: DID,
    });

    // RLS check: the owner can see their own call through the app path.
    const visible = await withRlsContext(
      prisma,
      { userId: OWNER, role: 'TELECALLER', organizationId: ORG },
      async (tx) => tx.call.findMany({ where: { id: applied?.callId as string } }),
    );
    expect(visible).toHaveLength(1);

    // Close it: the one-active-per-lead index would refuse the next test's call.
    await tenant.admin.call.update({
      where: { id: applied?.callId as string },
      data: { status: 'COMPLETED', endedAt: new Date() },
    });
  }, 60_000);

  it('moves the same call to missed on the next event and only then reports it', async () => {
    const providerCallId = `pcall-${createId()}`;

    const first = await service.apply(ORG, event({ providerCallId, status: 'RINGING' }));
    expect(first?.becameMissed).toBe(false);

    const missed = await service.apply(
      ORG,
      event({ providerCallId, status: 'MISSED', endedAt: new Date() }),
    );
    expect(missed?.callId).toBe(first?.callId);
    expect(missed?.becameMissed).toBe(true);

    const again = await service.apply(
      ORG,
      event({ providerCallId, status: 'MISSED', endedAt: new Date() }),
    );
    expect(again?.becameMissed).toBe(false);
  }, 60_000);

  it('writes a missed-call notification the owner can actually read', async () => {
    const applied = await service.apply(ORG, event({ status: 'MISSED', endedAt: new Date() }));
    expect(applied?.becameMissed).toBe(true);

    const body = 'A customer called your number and the call went unanswered.';
    await notifications.emit(OWNER, {
      type: 'call.missed',
      title: 'Missed call',
      body,
      leadId: LEAD,
      organizationId: ORG,
    });

    const visible = await withRlsContext(
      prisma,
      { userId: OWNER, role: 'TELECALLER', organizationId: ORG },
      async (tx) => tx.notification.findMany({ where: { type: 'call.missed' } }),
    );
    expect(visible.length).toBeGreaterThan(0);
    expect(visible[0]).toMatchObject({ userId: OWNER, leadId: LEAD, body });

    // Nobody else in the org can see it: that is the "only the assigned
    // telecaller" requirement, enforced by the policy rather than by a filter.
    const other = await withRlsContext(
      prisma,
      { userId: createId(), role: 'TELECALLER', organizationId: ORG },
      async (tx) => tx.notification.findMany({ where: { type: 'call.missed' } }),
    );
    expect(other).toHaveLength(0);
  }, 60_000);

  it('drops a caller who matches no lead', async () => {
    const applied = await service.apply(ORG, event({ fromNumber: '+919999999999' }));
    expect(applied).toBeNull();
  }, 60_000);
});
