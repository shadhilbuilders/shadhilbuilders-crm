// Chat thread read - template rows must read as the message, not the name.
//
// Every WhatsApp template send used to store "Welcome message sent (<template>)"
// in Message.body, so both chat panes showed a template NAME where the customer
// saw a sentence. The outbox row kept the template name and its variable values,
// which is enough to rebuild the copy on read. These tests pin that rebuild, and
// pin that nothing else is touched.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JwtPayload } from '@shadhil/auth';

import { ChatService } from './chat.service';

const WELCOME = 'shadhil_welcome_enquiry';

function makeActor(): JwtPayload {
  return {
    sub: 'mgr-1',
    email: 'mgr@shadhilbuilders.in',
    role: 'MANAGER',
    organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    iat: 0,
    exp: 0,
    iss: 'shadhil-crm',
  };
}

function makeService(catalog: { textFor: (name: string) => Promise<string | null> } | undefined) {
  const client = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client)),
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    lead: { findUnique: vi.fn().mockResolvedValue({ id: 'lead-1', name: 'Ravi Kumar' }) },
    whatsappUnknownContact: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ id: 'contact-1', phoneE164: '919000000111', convertedToLeadId: null }),
    },
    message: { findMany: vi.fn(), create: vi.fn() },
  };
  const prismaService = { $client: client } as never;
  const outboundStub = { enqueue: vi.fn().mockResolvedValue(undefined) } as never;
  const service = new ChatService(
    prismaService,
    outboundStub,
    undefined,
    undefined,
    undefined,
    catalog as never,
  );
  return { service, client };
}

function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    leadId: 'lead-1',
    contactId: null,
    direction: 'OUT',
    channel: 'WHATSAPP',
    kind: 'CUSTOMER',
    body: `Welcome message sent (${WELCOME}).`,
    mediaUrl: null,
    mediaKey: null,
    mediaType: null,
    mediaFilename: null,
    createdAt: new Date('2026-12-08T10:00:00Z'),
    user: { name: 'Asha Menon' },
    recipients: [],
    outbound: {
      sendType: 'TEMPLATE',
      templateName: WELCOME,
      templateVars: { '1': 'Ravi' },
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ChatService.list - template rows', () => {
  it('replaces the placeholder sentence with the approved copy', async () => {
    const textFor = vi.fn().mockResolvedValue('Hi {{1}}, thanks for reaching out to Shadhil.');
    const { service, client } = makeService({ textFor });
    client.message.findMany.mockResolvedValue([messageRow()]);

    const rows = await service.list(makeActor(), 'lead-1', undefined, 50);

    expect(rows[0]?.body).toBe('Hi Ravi, thanks for reaching out to Shadhil.');
  });

  it('leaves a freeform message exactly as stored', async () => {
    const textFor = vi.fn().mockResolvedValue('Hi {{1}}, thanks for reaching out.');
    const { service, client } = makeService({ textFor });
    client.message.findMany.mockResolvedValue([
      messageRow({
        body: 'Called the customer, asked for a site visit on Saturday.',
        outbound: { sendType: 'FREEFORM', templateName: null, templateVars: null },
      }),
    ]);

    const rows = await service.list(makeActor(), 'lead-1', undefined, 50);

    expect(rows[0]?.body).toBe('Called the customer, asked for a site visit on Saturday.');
    expect(textFor).not.toHaveBeenCalled();
  });

  it('leaves an inbound message alone even when it mentions a template send', async () => {
    const textFor = vi.fn().mockResolvedValue('Hi {{1}}, thanks.');
    const { service, client } = makeService({ textFor });
    client.message.findMany.mockResolvedValue([
      messageRow({
        direction: 'IN',
        body: `Welcome message sent (${WELCOME}).`,
        user: null,
        outbound: null,
      }),
    ]);

    const rows = await service.list(makeActor(), 'lead-1', undefined, 50);

    expect(rows[0]?.body).toBe(`Welcome message sent (${WELCOME}).`);
    expect(textFor).not.toHaveBeenCalled();
  });

  it('keeps the stored body when the catalog cannot supply the copy', async () => {
    const textFor = vi.fn().mockResolvedValue(null);
    const { service, client } = makeService({ textFor });
    client.message.findMany.mockResolvedValue([messageRow()]);

    const rows = await service.list(makeActor(), 'lead-1', undefined, 50);

    expect(rows[0]?.body).toBe(`Welcome message sent (${WELCOME}).`);
  });

  it('looks a shared template up once for several rows', async () => {
    const textFor = vi.fn().mockResolvedValue('Hi {{1}}, thanks.');
    const { service, client } = makeService({ textFor });
    client.message.findMany.mockResolvedValue([
      messageRow({ id: 'm1' }),
      messageRow({ id: 'm2' }),
      messageRow({ id: 'm3' }),
    ]);

    await service.list(makeActor(), 'lead-1', undefined, 50);

    expect(textFor).toHaveBeenCalledTimes(1);
  });

  it('works when no catalog is wired at all (older deployments, tests)', async () => {
    const { service, client } = makeService(undefined);
    client.message.findMany.mockResolvedValue([messageRow()]);

    const rows = await service.list(makeActor(), 'lead-1', undefined, 50);

    expect(rows[0]?.body).toBe(`Welcome message sent (${WELCOME}).`);
  });
});

describe('ChatService.listContact - template rows', () => {
  it('repairs the same way on an unknown-contact thread', async () => {
    const textFor = vi.fn().mockResolvedValue('Hi {{1}}, thanks for reaching out.');
    const { service, client } = makeService({ textFor });
    client.message.findMany.mockResolvedValue([
      messageRow({ leadId: null, contactId: 'contact-1' }),
    ]);

    const rows = await service.listContact(makeActor(), 'contact-1', 50);

    expect(rows[0]?.body).toBe('Hi Ravi, thanks for reaching out.');
  });
});
