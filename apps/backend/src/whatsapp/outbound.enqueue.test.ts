// The outbox insert must never use RETURNING (2026-11-30).
//
// Prisma's `create()` compiles to INSERT ... RETURNING, and Postgres checks the
// rows a RETURNING clause hands back against the table's SELECT policies, not
// just the INSERT WITH CHECK. `OutboundMessage` has exactly one SELECT arm a
// non-admin could ever match, and the site-update path never matches it, so
// every engineer and manager capture was denied 42501 while an admin's went
// through. Measured on production: the delivery row and the message row wrote
// in the same transaction, with app.user_id set, and the outbox insert alone
// was refused; the same INSERT without RETURNING succeeded in that context.
//
// These assertions are about the shape of the statement, because that is what
// the policy reacts to. A future edit that "simplifies" this back to create()
// reintroduces a failure no unit test of the delivery logic can see.
import { describe, expect, it, vi } from 'vitest';

import { OutboundService } from './outbound.service';

const fakeClient = () => ({
  outboundMessage: {
    createMany: vi.fn().mockResolvedValue({ count: 1 }),
    create: vi.fn().mockResolvedValue({ id: 'should-not-be-used' }),
  },
});

const serviceFor = (client: ReturnType<typeof fakeClient>) =>
  new OutboundService(
    { $client: client } as unknown as ConstructorParameters<typeof OutboundService>[0],
    {} as ConstructorParameters<typeof OutboundService>[1],
  );

describe('OutboundService.enqueue', () => {
  it('protects= a staff actor queues an outbox row without a RETURNING clause; fails_when= the insert asks for the row back, which the policy refuses for anyone but ADMIN', async () => {
    const client = fakeClient();
    const service = serviceFor(client);

    await service.enqueue(
      {
        messageId: 'msg-1',
        organizationId: 'org-1',
        leadId: 'lead-1',
        sendType: 'TEMPLATE',
        templateName: 'shadhil_chat_reply_v2',
        templateVars: { '1': 'Asha', '2': 'GB-1101' },
      },
      client as never,
    );

    expect(client.outboundMessage.createMany).toHaveBeenCalledTimes(1);
    expect(client.outboundMessage.create).not.toHaveBeenCalled();
    const [call] = client.outboundMessage.createMany.mock.calls[0] as [{ data: unknown[] }];
    expect(call.data).toHaveLength(1);
    expect(call.data[0]).toMatchObject({
      messageId: 'msg-1',
      leadId: 'lead-1',
      organizationId: 'org-1',
      sendType: 'TEMPLATE',
      status: 'PENDING',
    });
  });

  it('refuses a send that names both threads or neither, before it reaches the database', async () => {
    const client = fakeClient();
    const service = serviceFor(client);

    await expect(
      service.enqueue(
        { messageId: 'm', organizationId: 'o', sendType: 'TEMPLATE' },
        client as never,
      ),
    ).rejects.toThrow(/exactly one of leadId\/contactId/);

    await expect(
      service.enqueue(
        { messageId: 'm', organizationId: 'o', leadId: 'l', contactId: 'c', sendType: 'TEMPLATE' },
        client as never,
      ),
    ).rejects.toThrow(/exactly one of leadId\/contactId/);
    expect(client.outboundMessage.createMany).not.toHaveBeenCalled();
  });

  it('fails loudly when the policy swallowed the row instead of counting it', async () => {
    const client = fakeClient();
    client.outboundMessage.createMany.mockResolvedValue({ count: 0 });
    const service = serviceFor(client);

    await expect(
      service.enqueue(
        { messageId: 'm', organizationId: 'o', leadId: 'l', sendType: 'TEMPLATE' },
        client as never,
      ),
    ).rejects.toThrow(/wrote 0 rows, expected 1/);
  });
});
