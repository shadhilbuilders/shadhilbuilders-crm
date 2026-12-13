'use client';

// /projects/[projectSlug]/messages - INTERNAL notes on leads (2026-12-13).
//
// Owner's ask: "Create a new sidebar nav section, name is Messages ... we used
// WhatsApp chats for customer messages and Messages page for internal message."
//
// Owner, later the same week: "i want messages page look like a whatsapp-chat
// page view but this purposes for internal messages like we have in lead chat
// panel, i want same functionality". So the thread pane IS the lead page's chat
// pane (`LeadChatPane`, pinned to INTERNAL) rather than a second chat built to
// look like the first, and the three note flags ride in its header.
//
// Three things make this surface different from WhatsApp Chats, and all three
// are deliberate:
//   1. It reads `kind = INTERNAL` only. A staff note never reaches a customer
//      and a customer reply never lands here; mixing them is how a private
//      note gets quoted back to a buyer.
//   2. Its unread rule is not the WhatsApp one. WhatsApp counts inbound
//      messages; a note is staff-authored, so the rule is "somebody else wrote,
//      newer than my internal read". Your own notes never make a thread unread.
//   3. The colour flag is the lead's, not the message's: mark a lead urgent here
//      and the lead page says the same thing when someone opens it.
//
// Access follows the Message RLS policy, not a hard-coded role list: owner/admin
// read the org, a manager reads their teams' leads plus their own, a telecaller
// or sales exec reads the leads they own or co-own (plus any lead they were
// @mentioned on - the policy grants the whole thread there). Nothing is filtered
// twice, so the page cannot disagree with the database.
import {
  AvatarFallback,
  AvatarRoot,
  Button,
  Heading,
  Input,
  TypographyMuted,
  TypographyP,
} from '@paalstack/react-ui';
import { dateIntl } from '@paalstack/react-ui/lib';
import { LuArrowLeft, LuMessageSquareText } from '@paalstack/react-icons/lu';
import { useEffect, useRef, useState } from 'react';

import { LeadChatPane, initials } from '@/components/shared/LeadChatPane';
import { NoteColorButtons, noteTintOf } from '@/components/shared/NoteColorButtons';
import { PageHeader } from '@/components/shared/PageHeader';
import { Skeleton } from '@/components/shared/Skeleton';
import { useInternalConversations, useLead, useMarkChatRead } from '@/hooks/queries/crm';
import { canUseWhatsappInbox, useSessionUser } from '@/lib/session';
import { useOrgSlug, useProjectId, useProjectSlug } from '@/lib/tenant-context';
import { projectHref } from '@/lib/nav';

export default function MessagesPage() {
  const { user, isPending: sessionPending } = useSessionUser();
  const orgSlug = useOrgSlug();
  const projectSlug = useProjectSlug();
  const projectId = useProjectId();
  const [mounted, setMounted] = useState(false);
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  useEffect(() => {
    setMounted(true);
  }, []);

  const list = useInternalConversations({
    projectId,
    search: search.trim().length > 0 ? search.trim() : undefined,
    enabled: canUseWhatsappInbox(user?.role),
  });

  // The thread itself belongs to `LeadChatPane`; this read is only for the
  // lead's note flag, which the pane and its header buttons both need. A null
  // id disables the query, the same pattern the pane uses.
  const lead = useLead(selectedLeadId);
  const markRead = useMarkChatRead();

  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const selected = rows.find((r) => r.leadId === selectedLeadId) ?? null;

  // Opening a thread is the read action: keyed on kind INTERNAL, so it clears
  // only this inbox's count. It re-fires when the open thread's newest note
  // changes (its `lastAt` moves), because a note that lands while you are
  // reading would otherwise re-flag the row and put the badge back on screen.
  // The mutation is held in a ref for the same reason ChatThreadPanel does it:
  // the object is new on every render and would re-fire the write per keystroke.
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  const openThreadLastAt = selected?.lastAt ?? null;
  useEffect(() => {
    if (selectedLeadId === null) return;
    markReadRef.current.mutate({ leadId: selectedLeadId, kind: 'INTERNAL' });
  }, [selectedLeadId, openThreadLastAt]);

  if (!mounted || sessionPending) {
    return <Skeleton variant="list" count={4} />;
  }

  if (user === null || !canUseWhatsappInbox(user.role)) {
    return (
      <div className="py-24 text-center text-sm">
        <Heading className="mb-2">Not authorized</Heading>
        <TypographyP className="text-muted-foreground">
          Messages is for staff who work leads. Nothing is shown because this account does not
          handle them.
        </TypographyP>
      </div>
    );
  }

  return (
    <>
      <PageHeader
        title="Messages"
        breadcrumb={[
          {
            label: 'Work',
            href:
              orgSlug !== null && projectSlug !== null
                ? projectHref(orgSlug, projectSlug, '/dashboard')
                : '/work',
          },
          { label: 'Messages' },
        ]}
        subtitle="Internal notes on leads. Staff-only: a note here never reaches the customer."
      />

      {/* Height: the shell hands the page a fixed slice of the viewport, and the
          panel fills exactly what is left under the header. The old
          `calc(100dvh-12rem)` guessed at the chrome above it, guessed short, and
          the bottom of the panel fell off the screen - the page scrolled as a
          whole, which is what the owner reported. Each pane now scrolls inside
          itself and the outer page never does. */}
      <div
        className="border-border mt-3 flex h-[calc(100dvh-13.75rem)] max-h-[calc(100dvh-13.75rem)] min-h-0 overflow-hidden rounded-lg border"
        data-qa="messages-page"
      >
        {/* List pane. Hidden on a phone once a thread is open, exactly like the
            WhatsApp page, so the two chat surfaces behave the same way. */}
        <div
          className={`${selectedLeadId !== null ? 'hidden md:flex' : 'flex'} h-full min-h-0 w-full flex-col md:w-80 md:shrink-0 lg:w-96`}
        >
          <div className="border-border border-b p-2">
            <Input
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
              placeholder="Search leads"
              aria-label="Search leads with notes"
              data-qa="messages-search"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto" data-qa="messages-list">
            {list.isLoading ? (
              <div className="p-3">
                <Skeleton variant="list" count={4} />
              </div>
            ) : list.error !== null && list.error !== undefined ? (
              <div role="alert" className="p-4 text-center">
                <p className="text-sm font-medium">Couldn&apos;t load messages.</p>
                <TypographyMuted className="mt-1 text-xs">
                  {list.error instanceof Error ? list.error.message : 'Unexpected error.'}
                </TypographyMuted>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => void list.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : rows.length === 0 ? (
              <div className="px-4 py-10 text-center">
                <LuMessageSquareText className="text-muted-foreground mx-auto mb-2 size-8" />
                <p className="text-sm font-medium">No internal messages yet.</p>
                <TypographyMuted className="mt-1 text-xs">
                  Notes you write on a lead appear here, and a lead&apos;s page has an Add note box.
                </TypographyMuted>
              </div>
            ) : (
              <ul>
                {rows.map((row) => {
                  const isOpen = row.leadId === selectedLeadId;
                  return (
                    <li key={row.leadId}>
                      <button
                        type="button"
                        onClick={() => setSelectedLeadId(row.leadId)}
                        aria-current={isOpen ? 'true' : undefined}
                        data-qa={`messages-row-${row.leadId}`}
                        className={`border-border hover:bg-muted/60 flex w-full items-start gap-2.5 border-b px-3 py-2.5 text-left ${
                          isOpen ? 'bg-muted/60' : ''
                        }`}
                      >
                        <AvatarRoot className="h-9 w-9 shrink-0 rounded-full">
                          <AvatarFallback className="rounded-full text-xs">
                            {initials(row.leadName)}
                          </AvatarFallback>
                        </AvatarRoot>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span
                              className={`min-w-0 truncate text-sm ${
                                row.unread ? 'font-semibold' : 'font-medium'
                              }`}
                            >
                              {row.leadName}
                            </span>
                            <span className="text-muted-foreground ml-auto shrink-0 text-[11px]">
                              {dateIntl.formatRelativeTime(row.lastAt)}
                            </span>
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5">
                            <span className="text-muted-foreground line-clamp-1 min-w-0 flex-1 text-xs">
                              {row.lastAuthorName !== null && row.lastAuthorName.length > 0 ? (
                                <span className="text-foreground/70 font-medium">
                                  {row.lastAuthorName}:{' '}
                                </span>
                              ) : null}
                              {row.lastBody}
                            </span>
                            {row.unread ? (
                              <span
                                aria-label="Unread"
                                className="bg-warning size-2 shrink-0 rounded-full"
                              />
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="border-border text-muted-foreground border-t px-3 py-1.5 text-[11px]">
            {total === 1 ? '1 lead with notes' : `${total} leads with notes`}
          </div>
        </div>

        {/* Thread pane: the lead page's chat pane, pinned to internal notes. */}
        <div
          className={`${selectedLeadId !== null ? 'flex' : 'hidden md:flex'} border-border h-full min-h-0 min-w-0 flex-1 flex-col md:border-l`}
          data-qa="messages-thread"
        >
          {selectedLeadId === null ? (
            <div className="bg-muted/20 flex h-full w-full flex-col items-center justify-center gap-3 p-8 text-center">
              <LuMessageSquareText className="text-muted-foreground size-12" />
              <Heading as="h2" className="text-base">
                Select a conversation
              </Heading>
              <TypographyP className="text-muted-foreground max-w-sm text-xs">
                Pick a lead to read the notes your team wrote about them.
              </TypographyP>
            </div>
          ) : (
            <LeadChatPane
              leadId={selectedLeadId}
              leadName={selected?.leadName ?? lead.data?.name ?? null}
              lockedKind="INTERNAL"
              flush
              noteTint={noteTintOf(lead.data?.noteColor)}
              headerLeft={
                <Button
                  variant="ghost"
                  size="sm"
                  className="md:hidden"
                  leftIcon={<LuArrowLeft className="size-4" />}
                  onClick={() => setSelectedLeadId(null)}
                  aria-label="Back to all conversations"
                />
              }
              headerActions={
                <div className="flex shrink-0 items-center gap-3">
                  {lead.data !== undefined ? (
                    <NoteColorButtons leadId={selectedLeadId} noteColor={lead.data.noteColor} />
                  ) : null}
                  {orgSlug !== null && projectSlug !== null ? (
                    <a
                      className="text-link hidden shrink-0 text-xs underline-offset-4 hover:underline sm:inline"
                      href={`${projectHref(orgSlug, projectSlug, '/leads')}/${selectedLeadId}`}
                    >
                      Open lead
                    </a>
                  ) : null}
                </div>
              }
            />
          )}
        </div>
      </div>
    </>
  );
}
