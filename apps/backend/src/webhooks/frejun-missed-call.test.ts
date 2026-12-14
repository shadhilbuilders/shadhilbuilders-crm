// The FreJun route, end to end inside the controller (2026-12-11).
//
// protects= a missed inbound call alerts exactly the lead's owner, an event that
//           is not a missed inbound call alerts nobody, a duplicate delivery
//           never reaches the applier, and a notification failure cannot turn a
//           delivered webhook into a non-2xx that FreJun would retry forever;
// fails_when= the route forgets to notify, notifies on every status instead of
//           the transition, or lets the notifier's throw escape the handler;
// no_claim= signature verification is the guard's job and is covered by
//           frejun-signature.guard's own tests; this file calls the handler.
import 'reflect-metadata';

import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  webhookEventFindUnique: vi.fn(),
  webhookEventCreate: vi.fn(),
  orgFindFirst: vi.fn(),
  listOrgIds: vi.fn(),
  emit: vi.fn(),
  apply: vi.fn(),
  parseEvent: vi.fn(),
  callFindFirst: vi.fn(),
  // The org row answers who is marked on duty, so an inbound ring can reach
  // them as well as the lead's owner (2026-12-14).
  orgFindUnique: vi.fn(),
}));

vi.mock('@shadhil/database', () => ({
  prisma: {
    webhookEvent: {
      findUnique: mocks.webhookEventFindUnique,
      create: mocks.webhookEventCreate,
    },
  },
  // The handler asks each tenant, inside that tenant's context, whether the
  // DID is its own: Organization is FORCE RLS, so there is no context-free read.
  withRlsContext: vi.fn(
    async (
      _client: unknown,
      _ctx: unknown,
      fn: (tx: {
        organization: { findFirst: unknown; findUnique: unknown };
        webhookEvent: { findUnique: unknown; create: unknown };
        call: { findFirst: unknown };
      }) => Promise<unknown>,
    ) =>
      fn({
        organization: { findFirst: mocks.orgFindFirst, findUnique: mocks.orgFindUnique },
        webhookEvent: {
          findUnique: mocks.webhookEventFindUnique,
          create: mocks.webhookEventCreate,
        },
        // T-SEAT-LOCK: the inbound alert asks whether another call holds the
        // line before it pages anyone.
        call: { findFirst: mocks.callFindFirst },
      }),
  ),
}));

vi.mock('../common/cron-orgs', () => ({
  listOrganizationIds: mocks.listOrgIds,
  cronContextFor: (organizationId: string) => ({
    userId: 'cron-service',
    role: 'CRON_SERVICE',
    organizationId,
  }),
}));

import { NotificationsService } from '../notifications/notifications.service';
import { CallEventsService } from '../telephony/call-events.service';
import { TELEPHONY_PROVIDER } from '../telephony/telephony.provider';
import { WebhooksController } from './webhooks.controller';

const ORG = 'ceid01lpfe1esm8jwsxid41k28';
const LEAD = 'lead-1';
const OWNER = 'user-owner-1';
const DID = '+918645625049';

const build = async (): Promise<WebhooksController> => {
  const moduleRef = await Test.createTestingModule({
    controllers: [WebhooksController],
    providers: [
      { provide: CallEventsService, useValue: { apply: mocks.apply } },
      { provide: TELEPHONY_PROVIDER, useValue: { parseEvent: mocks.parseEvent } },
      { provide: NotificationsService, useValue: { emit: mocks.emit } },
    ],
  }).compile();
  return moduleRef.get(WebhooksController);
};

const missedInbound = {
  callId: 'call-1',
  leadId: LEAD,
  userId: OWNER,
  assigneeId: OWNER,
  status: 'MISSED',
  direction: 'INBOUND' as const,
  becameMissed: true,
};

beforeEach(() => {
  // reset, not clear: `clearAllMocks` keeps implementations, so one test that
  // stubs `emit` to reject would leave every later test in this file emitting
  // into a rejection - which reads as "only one recipient was paged" and cost a
  // real debugging round (2026-12-14). Every default is re-set immediately below.
  vi.resetAllMocks();
  mocks.emit.mockResolvedValue(undefined);
  mocks.webhookEventFindUnique.mockResolvedValue(null);
  mocks.webhookEventCreate.mockResolvedValue({ id: 'evt-1' });
  mocks.listOrgIds.mockResolvedValue([ORG]);
  mocks.orgFindFirst.mockResolvedValue({ id: ORG });
  mocks.parseEvent.mockReturnValue({
    providerCallId: 'pcall-1',
    transactionId: null,
    eventName: 'call.status',
    status: 'MISSED',
    rawStatus: 'missed',
    direction: 'INBOUND',
    creatorEmail: null,
    virtualNumber: DID,
    fromNumber: '+919445450410',
    toNumber: null,
    startedAt: null,
    answeredAt: null,
    endedAt: null,
    durationSec: null,
    recordingUrl: null,
  });
  mocks.apply.mockResolvedValue(missedInbound);
  // Default: the shared line is free, so an inbound ring is announced.
  mocks.callFindFirst.mockResolvedValue(null);
  // Default: nobody is marked on duty, so only the lead's owner is paged.
  mocks.orgFindUnique.mockResolvedValue({ telephonyDutyUserId: null });
});

describe('POST /webhooks/frejun', () => {
  it('tells the lead owner about a missed inbound call', async () => {
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({
        type: 'call.missed',
        leadId: LEAD,
        organizationId: ORG,
      }),
    );
  });

  it('stays silent on a status that is not a fresh miss', async () => {
    mocks.apply.mockResolvedValue({ ...missedInbound, becameMissed: false });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('stays silent for an outbound miss: the telecaller already knows', async () => {
    mocks.apply.mockResolvedValue({ ...missedInbound, direction: 'OUTBOUND' });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('still answers 200 when the notifier throws, so FreJun stops retrying', async () => {
    mocks.emit.mockRejectedValue(new Error('notification insert failed'));
    const controller = await build();

    await expect(controller.frejunInbound({ event: 'call.status' })).resolves.toEqual({ ok: true });
  });

  it('never re-applies a delivery it has already seen', async () => {
    mocks.webhookEventFindUnique.mockResolvedValue({ id: 'evt-1' });
    const controller = await build();

    await expect(controller.frejunInbound({ event: 'call.status' })).resolves.toEqual({
      ok: true,
      duplicate: true,
    });
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('finds the organisation by asking each tenant, never by a context-free read', async () => {
    // Organization is FORCE RLS. `prisma.organization.findMany` with no tenant
    // context reads zero rows, so the old lookup answered "unknown virtual
    // number" for every delivery no matter what the payload said. This pins the
    // route to the tenant-scoped read: the mock has no context-free model at
    // all, so going back to one throws here instead of failing quietly in prod.
    mocks.listOrgIds.mockResolvedValue(['org-a', 'org-b']);
    mocks.orgFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: ORG });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.listOrgIds).toHaveBeenCalled();
    expect(mocks.orgFindFirst).toHaveBeenCalledTimes(2);
    expect(mocks.apply).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ eventName: 'call.status' }),
    );
  });

  it('refuses to pick an organisation when two claim the same DID', async () => {
    mocks.listOrgIds.mockResolvedValue(['org-a', 'org-b']);
    mocks.orgFindFirst.mockResolvedValue({ id: 'org-a' });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('writes the dedup row inside the tenant context the table policy wants', async () => {
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.webhookEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ organizationId: ORG }) }),
    );
  });

  it('accepts a delivery for a DID no organisation owns, and applies nothing', async () => {
    mocks.orgFindFirst.mockResolvedValue(null);
    const controller = await build();

    await expect(controller.frejunInbound({ event: 'call.status' })).resolves.toEqual({ ok: true });
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});

// ── Incoming call, told to the assignee only (T-SEAT-LOCK, 2026-12-12) ──────
//
// Value: protects=a customer ringing now reaches the lead's own staff, once, and
// only when the line can actually take the call; fails_when=the alert fires on a
// re-sent status, pages the whole org instead of the assignee, or promises a ring
// while a colleague already occupies the one FreJun seat.
describe('POST /webhooks/frejun - incoming call', () => {
  const ringingInbound = {
    callId: 'call-2',
    leadId: LEAD,
    userId: OWNER,
    assigneeId: OWNER,
    status: 'RINGING',
    direction: 'INBOUND' as const,
    becameMissed: false,
    becameRinging: true,
  };

  it('pages the lead assignee the moment the call rings', async () => {
    mocks.apply.mockResolvedValue(ringingInbound);
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({
        type: 'call.incoming',
        leadId: LEAD,
        organizationId: ORG,
      }),
    );
  });

  const DUTY = 'user-duty-1';

  it('pages the person on duty as well as the lead owner', async () => {
    // Two telecallers logged in, one shared FreJun account: both browsers ring,
    // so both screens have to say who is calling. The duty holder is the person
    // the org decided should pick up.
    mocks.apply.mockResolvedValue(ringingInbound);
    mocks.orgFindUnique.mockResolvedValue({ telephonyDutyUserId: DUTY });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({ type: 'call.incoming' }),
    );
    expect(mocks.emit).toHaveBeenCalledWith(
      DUTY,
      expect.objectContaining({ type: 'call.incoming' }),
    );
    expect(mocks.emit).toHaveBeenCalledTimes(2);
  });

  it('pages the duty holder once when they are also the lead owner', async () => {
    mocks.apply.mockResolvedValue(ringingInbound);
    mocks.orgFindUnique.mockResolvedValue({ telephonyDutyUserId: OWNER });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.emit).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({ type: 'call.incoming' }),
    );
  });

  it('says nothing a second time for the same ring', async () => {
    mocks.apply.mockResolvedValue({ ...ringingInbound, becameRinging: false });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('says nothing while a colleague already holds the line', async () => {
    // One seat, one call: this ring cannot become a conversation, so announcing
    // it would promise something the account cannot do. The missed-call alert
    // still reaches the same person if nobody picks up.
    mocks.apply.mockResolvedValue(ringingInbound);
    mocks.callFindFirst.mockResolvedValue({ id: 'call-other' });
    const controller = await build();

    await controller.frejunInbound({ event: 'call.status' });

    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('still answers 200 when the incoming alert throws', async () => {
    mocks.apply.mockResolvedValue(ringingInbound);
    mocks.emit.mockRejectedValue(new Error('inbox insert failed'));
    const controller = await build();

    await expect(controller.frejunInbound({ event: 'call.status' })).resolves.toEqual({ ok: true });
  });
});
