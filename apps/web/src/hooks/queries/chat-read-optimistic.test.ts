// @vitest-environment node
// Opening a thread has to clear its unread count NOW, not when the refetch lands.
//
// The live symptom (measured 2026-12-13 with a browser probe): clicking a WhatsApp
// conversation left the row showing "1 unread" for 1679ms while the list total had
// already dropped, so the two disagreed on screen and the click looked ignored. The
// internal inbox was 242ms, which is one round trip and reads as instant.
//
// Tested through pure transforms, like chat-window-invalidation.test.ts: what
// matters is the payload the row renders from, not a mounted component.
import { describe, expect, it } from 'vitest';

import type { ChatConversationsResult } from '@shadhil/api-types';

import { clearInternalUnread, clearThreadUnread, type InternalConversationsResult } from './crm';

const row = (over: Partial<ChatConversationsResult['rows'][number]> = {}) => ({
  threadKind: 'LEAD' as const,
  threadId: 'lead-1',
  threadKey: 'LEAD:lead-1',
  displayName: 'Asha',
  phoneE164: '919000000001',
  linkedLeadId: 'lead-1',
  projectName: 'Demo Villas',
  lastMessageBody: 'hello',
  lastMessageDirection: 'IN' as const,
  lastMessageAt: new Date().toISOString(),
  lastInboundAt: new Date().toISOString(),
  unreadCount: 2,
  ...over,
});

const conversations = (rows: ChatConversationsResult['rows']): ChatConversationsResult => ({
  rows,
  total: rows.length,
  totalUnread: rows.reduce((n, r) => n + r.unreadCount, 0),
});

describe('an opened thread clears its own unread, and only its own', () => {
  it('zeroes the opened lead thread and subtracts exactly its count from the total', () => {
    const data = conversations([
      row(),
      row({ threadId: 'lead-2', displayName: 'Ravi', unreadCount: 3 }),
    ]);

    const next = clearThreadUnread(data, { leadId: 'lead-1' });

    expect(next?.rows[0]?.unreadCount).toBe(0);
    expect(next?.rows[1]?.unreadCount).toBe(3);
    expect(next?.totalUnread).toBe(3);
  });

  it('matches a contact thread by contactId, not by the lead', () => {
    const data = conversations([
      row({
        threadKind: 'CONTACT',
        threadId: 'contact-9',
        threadKey: 'CONTACT:contact-9',
        linkedLeadId: null,
        projectName: null,
        unreadCount: 1,
      }),
    ]);

    expect(clearThreadUnread(data, { contactId: 'contact-9' })?.totalUnread).toBe(0);
    expect(clearThreadUnread(data, { leadId: 'contact-9' })?.totalUnread).toBe(1);
  });

  it('is a no-op when the thread is already read, so the cache is not churned', () => {
    const data = conversations([row({ unreadCount: 0 })]);
    expect(clearThreadUnread(data, { leadId: 'lead-1' })).toBe(data);
  });

  it('survives a missing payload (query not resolved yet)', () => {
    expect(clearThreadUnread(undefined, { leadId: 'lead-1' })).toBeUndefined();
  });
});

describe('the internal inbox uses the same rule on its own shape', () => {
  const noteRow = (over: Partial<InternalConversationsResult['rows'][number]> = {}) => ({
    leadId: 'lead-1',
    leadName: 'Asha',
    lastBody: 'call after 6',
    lastAt: new Date().toISOString(),
    lastAuthorName: 'Site Engineer',
    unread: true,
    ...over,
  });

  const inbox = (rows: InternalConversationsResult['rows']): InternalConversationsResult => ({
    rows,
    total: rows.length,
    totalUnread: rows.filter((r) => r.unread).length,
  });

  it('clears the opened lead and leaves the other thread unread', () => {
    const data = inbox([noteRow(), noteRow({ leadId: 'lead-2', unread: true })]);

    const next = clearInternalUnread(data, 'lead-1');

    expect(next?.rows[0]?.unread).toBe(false);
    expect(next?.rows[1]?.unread).toBe(true);
    expect(next?.totalUnread).toBe(1);
  });

  it('is a no-op for an already-read thread or an unknown lead', () => {
    const data = inbox([noteRow({ unread: false })]);
    expect(clearInternalUnread(data, 'lead-1')).toBe(data);
    expect(clearInternalUnread(data, undefined)).toBe(data);
  });
});
