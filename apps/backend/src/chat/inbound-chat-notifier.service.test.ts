// Inbound chat notifications - who hears about a customer message, and how
// often.
//
// The bug being prevented: an inbound WhatsApp message created the Message row
// and nothing else, so only someone already looking at that lead ever saw it.
// The two failure modes this pins are (a) forgetting the co-owner or notifying
// the same person twice, and (b) turning a chatty customer into a push storm.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationsService } from '../notifications/notifications.service';

const TX = {
  current: {
    notification: {
      // Typed arguments on purpose: `vi.fn(async () => null)` infers a
      // zero-parameter mock, and then `.mock.calls[0][0]` does not typecheck -
      // which is what the assertions below read.
      findFirst: vi.fn(async (_args?: unknown): Promise<{ id: string } | null> => null),
      update: vi.fn(async (args: unknown) => args),
    },
    user: {
      findMany: vi.fn(async (): Promise<Array<{ id: string }>> => []),
    },
  },
};

vi.mock('@shadhil/database', () => ({
  withRlsContext: vi.fn(
    async (_client: unknown, _ctx: unknown, callback: (tx: unknown) => unknown) =>
      callback(TX.current),
  ),
}));

import {
  inboundPreview,
  InboundChatNotifierService,
  INBOUND_CHAT_NOTIFICATION_TYPE,
} from './inbound-chat-notifier.service';

function makeService() {
  const emit = vi.fn(async (_sub: string, _payload: Record<string, unknown>) => ({ id: 'n1' }));
  const svc = new InboundChatNotifierService(
    { $client: {} } as never,
    {
      emit,
    } as unknown as NotificationsService,
  );
  return { svc, emit };
}

const base = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  leadId: 'lead-1',
  leadName: 'Priya Sharma',
  body: 'Is the villa still available?',
};

beforeEach(() => {
  vi.clearAllMocks();
  TX.current = {
    notification: {
      findFirst: vi.fn(async (_args?: unknown): Promise<{ id: string } | null> => null),
      update: vi.fn(async (args: unknown) => args),
    },
    user: {
      findMany: vi.fn(async () => []),
    },
  };
});

describe('InboundChatNotifierService.notifyInbound', () => {
  it('notifies the owner and the co-owner', async () => {
    const { svc, emit } = makeService();
    await svc.notifyInbound({ ...base, recipientSubs: ['owner-1', 'co-1'] });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(
      'owner-1',
      expect.objectContaining({
        type: INBOUND_CHAT_NOTIFICATION_TYPE,
        title: 'New message from Priya Sharma',
        body: 'Is the villa still available?',
        leadId: 'lead-1',
        projectId: 'proj-1',
        organizationId: 'org-1',
      }),
    );
    expect(emit).toHaveBeenCalledWith('co-1', expect.objectContaining({ leadId: 'lead-1' }));
  });

  it('notifies one person once when owner and co-owner are the same', async () => {
    const { svc, emit } = makeService();
    await svc.notifyInbound({ ...base, recipientSubs: ['owner-1', 'owner-1'] });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('notifies only the owner when there is no co-owner', async () => {
    const { svc, emit } = makeService();
    await svc.notifyInbound({ ...base, recipientSubs: ['owner-1', null] });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('owner-1', expect.anything());
  });

  it('ignores blank ids instead of emitting to nobody', async () => {
    const { svc, emit } = makeService();
    await svc.notifyInbound({ ...base, recipientSubs: ['', '   ', undefined] });
    expect(emit).not.toHaveBeenCalled();
  });

  it('folds a second message into the unread row instead of a second push', async () => {
    // The customer sent four messages in a minute. One row, newest text, no
    // storm of pushes: the recipient is told something arrived, not how many
    // times their phone buzzed.
    const { svc, emit } = makeService();
    TX.current.notification.findFirst = vi.fn(async () => ({ id: 'notif-1' }));
    const update = vi.fn(async (args: unknown) => args);
    TX.current.notification.update = update;

    await svc.notifyInbound({ ...base, recipientSubs: ['owner-1'], body: 'and parking?' });

    expect(emit).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const arg = update.mock.calls[0]?.[0] as {
      where: { id: string };
      data: { body: string; createdAt: Date };
    };
    expect(arg.where.id).toBe('notif-1');
    expect(arg.data.body).toBe('and parking?');
    expect(arg.data.createdAt).toBeInstanceOf(Date);
  });

  it('emits again once the previous row has been read', async () => {
    const { svc, emit } = makeService();
    TX.current.notification.findFirst = vi.fn(async () => null);
    await svc.notifyInbound({ ...base, recipientSubs: ['owner-1'] });
    expect(emit).toHaveBeenCalledTimes(1);
    // The unread-only filter is what makes this true; assert it is applied.
    const firstCall = TX.current.notification.findFirst.mock.calls[0] as unknown as [
      { where: Record<string, unknown> },
    ];
    const where = firstCall[0].where;
    expect(where).toMatchObject({
      userId: 'owner-1',
      type: INBOUND_CHAT_NOTIFICATION_TYPE,
      leadId: 'lead-1',
      read: false,
    });
  });

  it('never throws, so a notification failure cannot fail the webhook', async () => {
    const svc = new InboundChatNotifierService(
      { $client: {} } as never,
      {
        emit: vi.fn(async () => {
          throw new Error('inbox down');
        }),
      } as unknown as NotificationsService,
    );
    await expect(
      svc.notifyInbound({ ...base, recipientSubs: ['owner-1'] }),
    ).resolves.toBeUndefined();
  });

  it('does nothing when the notifications service is not wired', async () => {
    const svc = new InboundChatNotifierService({ $client: {} } as never);
    await expect(
      svc.notifyInbound({ ...base, recipientSubs: ['owner-1'] }),
    ).resolves.toBeUndefined();
  });
});

describe('inboundPreview', () => {
  it('shows the text as written', () => {
    expect(inboundPreview({ body: '  Ready to visit on Sunday  ' })).toBe(
      'Ready to visit on Sunday',
    );
  });

  it('truncates long text with three dots, never a bare cut', () => {
    const long = 'a'.repeat(200);
    const out = inboundPreview({ body: long });
    expect(out).toHaveLength(120);
    expect(out.endsWith('...')).toBe(true);
  });

  it('says what the media was, instead of an empty notification', () => {
    // An image arrives with body '', which used to produce a notification with
    // a title and nothing under it.
    expect(inboundPreview({ body: '', mediaKind: 'image' })).toBe('Sent a photo');
    expect(inboundPreview({ body: '', mediaKind: 'video' })).toBe('Sent a video');
    expect(inboundPreview({ body: '', mediaKind: 'audio' })).toBe('Sent a voice note');
  });

  it('keeps a document filename, the only clue whether it matters', () => {
    expect(inboundPreview({ body: '', mediaKind: 'document', filename: 'plan.pdf' })).toBe(
      'Sent a document: plan.pdf',
    );
    expect(inboundPreview({ body: '', mediaKind: 'document' })).toBe('Sent a document');
  });

  it('falls back to the stored mime type when Meta sends no kind', () => {
    expect(inboundPreview({ body: '', mimeType: 'image/jpeg' })).toBe('Sent a photo');
    expect(inboundPreview({ body: '', mimeType: 'audio/ogg' })).toBe('Sent a voice note');
  });

  it('still says something when there is neither text nor media', () => {
    expect(inboundPreview({ body: '' })).toBe('Sent a message');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Unknown numbers (2026-12-08, owner: "for Unknown-contact inbound notify both
// admins and owner"). There is no lead, so the recipients cannot be derived
// from one - they are read from the org, and the row must stay reachable
// without a project anchor.
// ────────────────────────────────────────────────────────────────────────────

function unknownService(recipientIds: string[]) {
  TX.current.user.findMany.mockResolvedValue(recipientIds.map((id) => ({ id })));
  return makeService();
}

describe('InboundChatNotifierService.notifyUnknownContact', () => {
  it('notifies every admin and the owner, and anchors nothing to a lead', async () => {
    const { svc, emit } = unknownService(['admin-1', 'admin-2', 'owner-1']);

    await svc.notifyUnknownContact({
      organizationId: 'org-1',
      phoneE164: '+919876543210',
      body: 'Do you have 3BHK?',
    });

    expect(emit).toHaveBeenCalledTimes(3);
    for (const sub of ['admin-1', 'admin-2', 'owner-1']) {
      expect(emit).toHaveBeenCalledWith(
        sub,
        expect.objectContaining({
          type: 'chat.unknown-contact',
          title: 'New WhatsApp enquiry from +919876543210',
          body: 'Do you have 3BHK?',
          organizationId: 'org-1',
        }),
      );
    }
    // No lead, no project: the row is org-level by design.
    const payload = emit.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['leadId']).toBeUndefined();
    expect(payload['projectId']).toBeUndefined();
  });

  it('queries only ADMIN and OWNER - a telecaller cannot open that thread', async () => {
    const { svc } = unknownService([]);
    await svc.notifyUnknownContact({ organizationId: 'org-1', phoneE164: '+9190', body: 'hi' });
    expect(TX.current.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-1', role: { in: ['ADMIN', 'OWNER'] } },
      }),
    );
  });

  it('refreshes one unread row per number instead of stacking a burst', async () => {
    const { svc, emit } = unknownService(['admin-1']);
    TX.current.notification.findFirst.mockResolvedValue({ id: 'n-existing' });

    await svc.notifyUnknownContact({
      organizationId: 'org-1',
      phoneE164: '+919876543210',
      body: 'second message',
    });

    expect(emit).not.toHaveBeenCalled();
    expect(TX.current.notification.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'n-existing' },
        data: expect.objectContaining({ body: 'second message' }),
      }),
    );
  });

  it('keys the unread lookup on the number, so two numbers stay two rows', async () => {
    const { svc, emit } = unknownService(['admin-1']);
    await svc.notifyUnknownContact({
      organizationId: 'org-1',
      phoneE164: '+911111111111',
      body: 'a',
    });
    await svc.notifyUnknownContact({
      organizationId: 'org-1',
      phoneE164: '+912222222222',
      body: 'b',
    });

    expect(emit).toHaveBeenCalledTimes(2);
    const titles = TX.current.notification.findFirst.mock.calls.map(
      (call) => (call[0] as { where: { title: string } }).where.title,
    );
    expect(titles).toEqual([
      'New WhatsApp enquiry from +911111111111',
      'New WhatsApp enquiry from +912222222222',
    ]);
  });

  it('describes a photo instead of sending an empty notification', async () => {
    const { svc, emit } = unknownService(['owner-1']);
    await svc.notifyUnknownContact({
      organizationId: 'org-1',
      phoneE164: '+9190',
      body: '',
      mediaKind: 'image',
    });
    expect(emit).toHaveBeenCalledWith('owner-1', expect.objectContaining({ body: 'Sent a photo' }));
  });

  it('notifies nobody when the org has no admins and no owner', async () => {
    const { svc, emit } = unknownService([]);
    await svc.notifyUnknownContact({ organizationId: 'org-1', phoneE164: '+9190', body: 'hi' });
    expect(emit).not.toHaveBeenCalled();
  });
});
