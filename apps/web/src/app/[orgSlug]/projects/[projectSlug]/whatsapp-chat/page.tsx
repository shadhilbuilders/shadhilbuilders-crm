'use client';

// /projects/[projectSlug]/whatsapp-chat - the WhatsApp chat system (T-WA-INBOX, 2026-09-25).
//
// A WhatsApp-Web-style two-pane inbox:
//
//   ┌──────────────────┬──────────────────────────────────────┐
//   │ conversation list│ chat panel for the SELECTED thread    │
//   │ (leads, unread)  │ (bubbles, 24h window state, composer) │
//   └──────────────────┴──────────────────────────────────────┘
//
// Selecting a row in the left pane drives the right pane; nothing is loaded
// until a thread is chosen.
//
// Every thread is a lead (2026-12-10): a message from a number with no lead
// creates one and assigns it, so there is no unknown-number list, badge or
// convert flow here any more.
//
// ACCESS: everyone who works a lead, each limited to their own slice -
//   1. the nav item follows `canUseWhatsappInbox` in lib/nav.ts,
//   2. this page re-checks and renders "Not authorized" (a direct URL is the
//      obvious way round a hidden nav item),
//   3. the backend controller 403s and the Message RLS policies do the real
//      filtering: admins and owners see the org, a manager sees their teams and
//      their own leads, a telecaller or sales exec sees only their own.
// A user without access therefore cannot reach the data by any route.

import { Button, Heading, TypographyP } from '@paalstack/react-ui';
import { LuArrowLeft, LuMessagesSquare } from '@paalstack/react-icons/lu';
import { useEffect, useState } from 'react';

import { PageHeader } from '@/components/shared/PageHeader';
import { Skeleton } from '@/components/shared/Skeleton';
import { ChatConversationList } from '@/components/whatsapp/ChatConversationList';
import { ChatThreadPanel, type ChatThreadSelection } from '@/components/whatsapp/ChatThreadPanel';
import { useSessionUser } from '@/lib/session';
import { canUseWhatsappInbox } from '@/lib/session';
import { projectHref } from '@/lib/nav';
import { useOrgSlug, useProjectSlug } from '@/lib/tenant-context';

export default function WhatsappChatPage() {
  const { user, isPending: sessionPending } = useSessionUser();
  const orgSlug = useOrgSlug();
  const projectSlug = useProjectSlug();
  const [mounted, setMounted] = useState(false);
  const [selected, setSelected] = useState<ChatThreadSelection | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted || sessionPending) {
    return (
      <div className="mt-3 flex h-[calc(100dvh-12rem)] max-h-[calc(100dvh-12rem)] min-h-96 gap-4">
        <div className="hidden w-80 md:block lg:w-96">
          <Skeleton variant="list" count={1} />
        </div>
        <div className="flex-1">
          <Skeleton variant="card" />
        </div>
      </div>
    );
  }

  // The org slug is required to build lead links; without it the panels
  // cannot render anything useful, so wait for it (same as other pages that
  // read useOrgSlug()).
  if (user === null || !canUseWhatsappInbox(user.role) || orgSlug === null) {
    return (
      <div className="py-24 text-center text-sm">
        <Heading className="mb-2">Not authorized</Heading>
        <TypographyP className="text-muted-foreground">
          WhatsApp chats are available to staff who work leads. Nothing is shown because this
          account does not handle WhatsApp conversations.
        </TypographyP>
      </div>
    );
  }

  return (
    <>
      <PageHeader
        title="WhatsApp Chats"
        breadcrumb={[
          {
            label: 'Work',
            href:
              orgSlug && projectSlug ? projectHref(orgSlug, projectSlug, '/dashboard') : '/work',
          },
          { label: 'WhatsApp Chats' },
        ]}
        subtitle="Every WhatsApp conversation. A number that writes in becomes a lead and is assigned."
      />

      {/* Two panes. The list is hidden on small screens once a thread is
          open, so a phone shows one pane at a time (as WhatsApp Web does).

          Height: `dvh`, not `vh`. `100vh` on a phone is the height the page
          would have with the browser chrome hidden, so the panel ran past the
          bottom of the screen and the composer sat under the URL bar. `dvh`
          follows the visible viewport. The `max-h` is the ceiling that keeps a
          tall thread or a stretched flex parent from pushing the panel past the
          screen: the panel scrolls inside instead (the message list already
          carries `min-h-0 overflow-hidden`). */}
      <div
        className="border-border mt-3 flex h-[calc(100dvh-12rem)] max-h-[calc(100dvh-12rem)] min-h-96 overflow-hidden rounded-lg border"
        data-qa="whatsapp-chat-page"
      >
        <div
          className={`${selected !== null ? 'hidden md:flex' : 'flex'} h-full w-full md:w-80 md:shrink-0 lg:w-96`}
        >
          <ChatConversationList
            selectedKey={selected === null ? null : `${selected.kind}:${selected.id}`}
            onSelect={setSelected}
            orgSlug={orgSlug}
            {...(projectSlug !== null ? { projectSlug } : {})}
          />
        </div>

        <div
          className={`${selected !== null ? 'flex' : 'hidden md:flex'} border-border h-full min-w-0 flex-1 md:border-l`}
        >
          {selected === null ? (
            // Empty state, mirroring WhatsApp Web's "select a chat" panel.
            <div className="bg-muted/20 flex h-full w-full flex-col items-center justify-center gap-3 p-8 text-center">
              <LuMessagesSquare className="text-muted-foreground size-12" />
              <Heading as="h2" className="text-base">
                Select a conversation
              </Heading>
              <TypographyP className="text-muted-foreground max-w-sm text-xs">
                Pick a chat on the left to read the history and reply. Replies go out on WhatsApp to
                the customer.
              </TypographyP>
            </div>
          ) : (
            <div className="flex h-full min-w-0 flex-1 flex-col">
              {/* Back link for the small-screen single-pane view. */}
              <div className="border-border flex items-center justify-between border-b px-3 py-2 md:hidden">
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={<LuArrowLeft className="size-4" />}
                  onClick={() => setSelected(null)}
                >
                  All chats
                </Button>
              </div>
              <div className="min-h-0 flex-1">
                <ChatThreadPanel key={`${selected.kind}:${selected.id}`} thread={selected} />
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
