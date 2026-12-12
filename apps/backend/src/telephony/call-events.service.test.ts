// CallEventsService (2026-12-11).
//
// protects= an inbound call from a lead's number becomes a Call row owned by
//           that lead's owner, a caller who matches no lead is dropped rather
//           than invented, an outbound event for an unknown call is not turned
//           into a phantom row, `becameMissed` fires only on the transition into
//           missed, and a live-call unique violation is swallowed;
// fails_when= a missed call re-alerts on a re-delivered terminal status, an
//           unknown caller creates a row attached to nothing, or a 23505 from
//           the one-active-per-lead index breaks the webhook;
// no_claim= the RLS transaction itself is stubbed here and proven by the
//           database package's RLS suite.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callFindFirst: vi.fn(),
  callUpdate: vi.fn(),
  callCreate: vi.fn(),
  leadFindFirst: vi.fn(),
}));

vi.mock('@shadhil/database', () => ({
  withRlsContext: vi.fn(async (_c: unknown, _ctx: unknown, cb: (t: unknown) => unknown) =>
    cb({
      call: { findFirst: mocks.callFindFirst, update: mocks.callUpdate, create: mocks.callCreate },
      lead: { findFirst: mocks.leadFindFirst },
    }),
  ),
}));

import { CallEventsService, toLeadPhoneE164 } from './call-events.service';
import type { ParsedCallEvent } from './telephony.provider';

const ORG = 'ceid01lpfe1esm8jwsxid41k28';
const LEAD = 'lead-1';
const OWNER = 'user-owner-1';

const inboundLeads = { ensureLead: vi.fn() };
const service = new CallEventsService({ $client: {} } as never, inboundLeads as never);

const event = (over: Partial<ParsedCallEvent> = {}): ParsedCallEvent => ({
  providerCallId: 'pcall-1',
  transactionId: null,
  eventName: 'call.status',
  status: 'RINGING',
  rawStatus: 'ringing',
  direction: 'INBOUND',
  creatorEmail: null,
  virtualNumber: '+918645625049',
  fromNumber: '+919445450410',
  toNumber: null,
  startedAt: new Date('2026-12-11T09:00:00Z'),
  answeredAt: null,
  endedAt: null,
  durationSec: null,
  recordingUrl: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('toLeadPhoneE164', () => {
  it('normalises the three shapes FreJun sends into the form Lead.phoneE164 stores', () => {
    expect(toLeadPhoneE164('9445450410')).toBe('919445450410');
    expect(toLeadPhoneE164('+919445450410')).toBe('919445450410');
    expect(toLeadPhoneE164('09445450410')).toBe('919445450410');
  });

  it('refuses what is not a dialable number instead of guessing a country', () => {
    expect(toLeadPhoneE164(null)).toBeNull();
    expect(toLeadPhoneE164('12345')).toBeNull();
    expect(toLeadPhoneE164('')).toBeNull();
  });
});

describe('CallEventsService.apply - inbound', () => {
  it('creates the row for a known caller and attributes it to the lead owner', async () => {
    mocks.callFindFirst.mockResolvedValueOnce(null);
    mocks.leadFindFirst.mockResolvedValueOnce({ id: LEAD, ownerId: OWNER });
    mocks.callCreate.mockResolvedValueOnce({ id: 'call-1', status: 'RINGING' });

    const applied = await service.apply(ORG, event());

    expect(mocks.leadFindFirst).toHaveBeenCalledWith({
      where: { organizationId: ORG, phoneE164: '919445450410' },
      select: { id: true, ownerId: true },
    });
    expect(mocks.callCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: ORG,
          leadId: LEAD,
          userId: OWNER,
          direction: 'INBOUND',
          providerCallId: 'pcall-1',
        }),
      }),
    );
    expect(applied).toMatchObject({
      leadId: LEAD,
      assigneeId: OWNER,
      direction: 'INBOUND',
      becameMissed: false,
    });
  });

  it('makes a lead for a caller who has none, then attaches the call to it', async () => {
    // Real evidence that this matters: the first inbound call produced four
    // webhook deliveries and zero rows, because its caller was not a lead.
    mocks.callFindFirst.mockResolvedValueOnce(null);
    mocks.leadFindFirst.mockResolvedValueOnce(null); // no lead matches the caller
    inboundLeads.ensureLead.mockResolvedValueOnce(LEAD);
    mocks.leadFindFirst.mockResolvedValueOnce({ id: LEAD, ownerId: OWNER }); // attach lookup
    mocks.callCreate.mockResolvedValueOnce({ id: 'call-1', status: 'RINGING' });

    const applied = await service.apply(ORG, event());

    expect(inboundLeads.ensureLead).toHaveBeenCalledWith({
      organizationId: ORG,
      phoneE164: '919445450410',
      // Whatever the parser produced, unchanged: this is what the caller rang from.
      callerNumber: event().fromNumber,
    });
    expect(mocks.callCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ leadId: LEAD, direction: 'INBOUND' }),
      }),
    );
    expect(applied).toMatchObject({ leadId: LEAD, direction: 'INBOUND' });
  });

  it('still writes nothing when the caller could not be made a lead', async () => {
    mocks.callFindFirst.mockResolvedValueOnce(null);
    mocks.leadFindFirst.mockResolvedValueOnce(null);
    inboundLeads.ensureLead.mockResolvedValueOnce(null);

    expect(await service.apply(ORG, event())).toBeNull();
    expect(mocks.callCreate).not.toHaveBeenCalled();
  });

  it('does not turn an unknown outbound event into a phantom row', async () => {
    mocks.callFindFirst.mockResolvedValueOnce(null);

    expect(await service.apply(ORG, event({ direction: 'OUTBOUND' }))).toBeNull();
    expect(mocks.callCreate).not.toHaveBeenCalled();
  });

  it('swallows the one-active-per-lead violation: a second call is normal life', async () => {
    mocks.callFindFirst.mockResolvedValueOnce(null);
    mocks.leadFindFirst.mockResolvedValueOnce({ id: LEAD, ownerId: OWNER });
    mocks.callCreate.mockRejectedValueOnce(
      Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }),
    );

    await expect(service.apply(ORG, event())).resolves.toBeNull();
  });

  it('reports a missed inbound call on its first terminal event', async () => {
    mocks.callFindFirst.mockResolvedValueOnce(null);
    mocks.leadFindFirst.mockResolvedValueOnce({ id: LEAD, ownerId: OWNER });
    mocks.callCreate.mockResolvedValueOnce({ id: 'call-1', status: 'MISSED' });

    const applied = await service.apply(ORG, event({ status: 'MISSED', endedAt: new Date() }));

    expect(applied?.becameMissed).toBe(true);
  });
});

describe('CallEventsService.apply - existing call', () => {
  it('alerts when a ringing call turns missed', async () => {
    mocks.callFindFirst.mockResolvedValueOnce({
      id: 'call-1',
      leadId: LEAD,
      userId: OWNER,
      status: 'RINGING',
      recordingStatus: 'NONE',
      direction: 'INBOUND',
    });
    mocks.callUpdate.mockResolvedValueOnce({
      id: 'call-1',
      leadId: LEAD,
      userId: OWNER,
      status: 'MISSED',
      direction: 'INBOUND',
    });
    mocks.leadFindFirst.mockResolvedValueOnce({ ownerId: OWNER });

    const applied = await service.apply(ORG, event({ status: 'MISSED', endedAt: new Date() }));

    expect(applied).toMatchObject({ status: 'MISSED', becameMissed: true, assigneeId: OWNER });
  });

  it('stays quiet when the provider re-sends the status it already has', async () => {
    mocks.callFindFirst.mockResolvedValueOnce({
      id: 'call-1',
      leadId: LEAD,
      userId: OWNER,
      status: 'MISSED',
      recordingStatus: 'NONE',
      direction: 'INBOUND',
    });
    mocks.callUpdate.mockResolvedValueOnce({
      id: 'call-1',
      leadId: LEAD,
      userId: OWNER,
      status: 'MISSED',
      direction: 'INBOUND',
    });
    mocks.leadFindFirst.mockResolvedValueOnce({ ownerId: OWNER });

    const applied = await service.apply(ORG, event({ status: 'MISSED' }));

    expect(applied?.becameMissed).toBe(false);
  });

  it('keeps the lead owner as the recipient even when the agent is someone else', async () => {
    mocks.callFindFirst.mockResolvedValueOnce({
      id: 'call-1',
      leadId: LEAD,
      userId: 'agent-2',
      status: 'RINGING',
      recordingStatus: 'NONE',
      direction: 'OUTBOUND',
    });
    mocks.callUpdate.mockResolvedValueOnce({
      id: 'call-1',
      leadId: LEAD,
      userId: 'agent-2',
      status: 'COMPLETED',
      direction: 'OUTBOUND',
    });
    mocks.leadFindFirst.mockResolvedValueOnce({ ownerId: OWNER });

    const applied = await service.apply(ORG, event({ status: 'COMPLETED' }));

    expect(applied).toMatchObject({ assigneeId: OWNER, userId: 'agent-2', becameMissed: false });
  });
});
