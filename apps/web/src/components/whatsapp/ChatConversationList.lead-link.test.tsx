// The WhatsApp chat page had no "Open lead" link, and the reason was plumbing
// rather than rendering: the conversations row carries no project slug, so
// `leadHref` was only built when the LIST was told which project it sits in, and
// the whatsapp-chat page never told it. ChatThreadPanel has always rendered the
// link when it was given one.
//
// This pins the wiring end to end at the list boundary: click a LEAD row and the
// selection handed to the page must carry the full lead href. Verified in a
// browser as well (the panel's anchor resolved to
// /demo/projects/demo-villas/leads/<id>), but a browser check does not run in CI.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/queries/crm', () => ({
  useChatConversations: vi.fn(() => ({
    data: {
      rows: [
        {
          threadKind: 'LEAD',
          threadId: 'lead-1',
          threadKey: 'LEAD:lead-1',
          displayName: 'Asha Menon',
          phoneE164: '919000000111',
          linkedLeadId: 'lead-1',
          lastInboundAt: '2026-12-14T04:00:00Z',
          lastMessageAt: '2026-12-14T04:00:00Z',
          lastMessageBody: 'Hello',
          lastMessageDirection: 'IN',
          unreadCount: 0,
        },
      ],
      totalUnread: 0,
    },
    isLoading: false,
  })),
}));

import { ChatConversationList } from './ChatConversationList';

describe('ChatConversationList - lead link wiring', () => {
  it('hands the page a lead href when it knows the project', async () => {
    const onSelect = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ChatConversationList
          selectedKey={null}
          onSelect={onSelect}
          orgSlug="demo"
          projectSlug="demo-villas"
        />,
      );
    });

    const row = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Asha Menon'),
    );
    expect(row).toBeDefined();
    await act(async () => {
      row?.click();
    });

    const picked = onSelect.mock.calls[0]?.[0] as { leadHref?: string } | undefined;
    expect(picked?.leadHref).toBe('/demo/projects/demo-villas/leads/lead-1');

    await act(async () => root.unmount());
    container.remove();
  });

  it('omits the href rather than guessing when no project is known', async () => {
    const onSelect = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<ChatConversationList selectedKey={null} onSelect={onSelect} orgSlug="demo" />);
    });

    const row = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Asha Menon'),
    );
    await act(async () => {
      row?.click();
    });

    const picked = onSelect.mock.calls[0]?.[0] as { leadHref?: string } | undefined;
    expect(picked?.leadHref).toBeUndefined();

    await act(async () => root.unmount());
    container.remove();
  });
});
