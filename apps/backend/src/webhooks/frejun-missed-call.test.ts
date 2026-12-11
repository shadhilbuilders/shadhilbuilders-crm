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
  orgFindMany: vi.fn(),
  emit: vi.fn(),
  apply: vi.fn(),
  parseEvent: vi.fn(),
}));

vi.mock('@shadhil/database', () => ({
  prisma: {
    webhookEvent: {
      findUnique: mocks.webhookEventFindUnique,
      create: mocks.webhookEventCreate,
    },
    organization: { findMany: mocks.orgFindMany },
  },
  withRlsContext: vi.fn(),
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
  vi.clearAllMocks();
  mocks.webhookEventFindUnique.mockResolvedValue(null);
  mocks.webhookEventCreate.mockResolvedValue({ id: 'evt-1' });
  mocks.orgFindMany.mockResolvedValue([{ id: ORG }]);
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

  it('accepts a delivery for a DID no organisation owns, and applies nothing', async () => {
    mocks.orgFindMany.mockResolvedValue([]);
    const controller = await build();

    await expect(controller.frejunInbound({ event: 'call.status' })).resolves.toEqual({ ok: true });
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});
