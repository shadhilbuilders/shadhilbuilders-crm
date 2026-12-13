'use client';

// /projects/[projectSlug]/messages - INTERNAL notes on leads (2026-12-13).
//
// Owner's ask: "Create a new sidebar nav section, name is Messages ... we used
// WhatsApp chats for customer messages and Messages page for internal message."
//
// Two things make this surface different from WhatsApp Chats, and both are
// deliberate:
//   1. It reads `kind = INTERNAL` only. A staff note never reaches a customer
//      and a customer reply never lands here; mixing them is how a private
//      note gets quoted back to a buyer.
//   2. Its unread rule is not the WhatsApp one. WhatsApp counts inbound
//      messages; a note is staff-authored, so the rule is "somebody else wrote,
//      newer than my internal read". Your own notes never make a thread unread.
//
// Access follows the Message RLS policy, not a hard-coded role list: owner/admin
// read the org, a manager reads their teams' leads plus their own, a telecaller
// or sales exec reads the leads they own or co-own (plus any lead they were
// @mentioned on - the policy grants the whole thread there). Nothing is filtered
// twice, so the page cannot disagree with the database.
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  Heading,
  Input,
  TypographyMuted,
  TypographyP,
} from '@paalstack/react-ui';
import { dateIntl } from '@paalstack/react-ui/lib';
import { LuArrowLeft, LuMessageSquareText, LuSend } from '@paalstack/react-icons/lu';
import { useEffect, useState } from 'react';

import { PageHeader } from '@/components/shared/PageHeader';
import { Skeleton } from '@/components/shared/Skeleton';
import {
  useInternalConversations,
  useMarkChatRead,
  useMessages,
  useSendMessage,
} from '@/hooks/queries/crm';
import { canUseWhatsappInbox, useSessionUser } from '@/lib/session';
import { useOrgSlug, useProjectId, useProjectSlug } from '@/lib/tenant-context';
import { projectHref } from '@/lib/nav';

/** The wire row we render. The list is a flat array from /chat/:leadId?kind=INTERNAL. */
type NoteRow = {
  id: string;
  body: string;
  createdAt: string;
  userId: string | null;
  userName?: string | null;
  mediaUrl?: string | null;
  mediaFilename?: string | null;
};

export default function MessagesPage() {
  const { user, isPending: sessionPending } = useSessionUser();
  const orgSlug = useOrgSlug();
  const projectSlug = useProjectSlug();
  const projectId = useProjectId();
  const [mounted, setMounted] = useState(false);
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');

  useEffect(() => {
    setMounted(true);
  }, []);

  const list = useInternalConversations({
    projectId,
    search: search.trim().length > 0 ? search.trim() : undefined,
    enabled: canUseWhatsappInbox(user?.role),
  });

  // Both hooks run unconditionally (hooks cannot be conditional); a null id
  // disables them, the same pattern the WhatsApp pane uses.
  const thread = useMessages(selectedLeadId, 'INTERNAL');
  const send = useSendMessage(selectedLeadId ?? '', 'INTERNAL');
  const markRead = useMarkChatRead();

  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const selected = rows.find((r) => r.leadId === selectedLeadId) ?? null;

  // Opening a thread is the read action: keyed on kind INTERNAL, so it clears
  // only this inbox's count.
  useEffect(() => {
    if (selectedLeadId === null) return;
    markRead.mutate({ leadId: selectedLeadId, kind: 'INTERNAL' });
    // `markRead.mutate` is a stable identity; the open thread is the trigger.
  }, [selectedLeadId]);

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

  const notes = (Array.isArray(thread.data) ? thread.data : []) as NoteRow[];

  const sendDraft = (): void => {
    const body = draft.trim();
    if (body.length === 0 || selectedLeadId === null) return;
    send.mutate(
      { body },
      {
        onSuccess: () => {
          setDraft('');
          void thread.refetch();
        },
      },
    );
  };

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

      <div
        className="border-border mt-3 flex h-[calc(100dvh-12rem)] max-h-[calc(100dvh-12rem)] min-h-96 overflow-hidden rounded-lg border"
        data-qa="messages-page"
      >
        {/* List pane. Hidden on a phone once a thread is open, exactly like the
            WhatsApp page, so the two chat surfaces behave the same way. */}
        <div
          className={`${selectedLeadId !== null ? 'hidden md:flex' : 'flex'} h-full w-full flex-col md:w-80 md:shrink-0 lg:w-96`}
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
                        className={`border-border hover:bg-muted/60 flex w-full flex-col gap-1 border-b px-3 py-2.5 text-left ${
                          isOpen ? 'bg-muted/60' : ''
                        }`}
                      >
                        <span className="flex items-center gap-1.5">
                          {row.unread ? (
                            <span
                              aria-hidden="true"
                              className="bg-warning size-1.5 shrink-0 rounded-full"
                            />
                          ) : null}
                          <span
                            className={`min-w-0 truncate text-sm ${
                              row.unread ? 'font-medium' : 'text-muted-foreground'
                            }`}
                          >
                            {row.leadName}
                          </span>
                          <span className="text-muted-foreground ml-auto shrink-0 text-[11px]">
                            {dateIntl.formatRelativeTime(row.lastAt)}
                          </span>
                        </span>
                        <span className="text-muted-foreground line-clamp-2 text-xs">
                          {row.lastBody}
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

        {/* Thread pane. */}
        <div
          className={`${selectedLeadId !== null ? 'flex' : 'hidden md:flex'} border-border h-full min-w-0 flex-1 flex-col md:border-l`}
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
            <>
              <div className="border-border flex items-center gap-2 border-b px-3 py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="md:hidden"
                  leftIcon={<LuArrowLeft className="size-4" />}
                  onClick={() => setSelectedLeadId(null)}
                >
                  All
                </Button>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{selected?.leadName ?? 'Lead'}</p>
                  <p className="text-muted-foreground text-[11px]">Internal notes</p>
                </div>
                {orgSlug !== null && projectSlug !== null ? (
                  <a
                    className="text-link ml-auto shrink-0 text-xs underline-offset-4 hover:underline"
                    href={`${projectHref(orgSlug, projectSlug, '/leads')}/${selectedLeadId}`}
                  >
                    Open lead
                  </a>
                ) : null}
              </div>

              <div
                className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3"
                data-qa="messages-thread"
              >
                {thread.isLoading ? (
                  <Skeleton variant="list" count={3} />
                ) : notes.length === 0 ? (
                  <div className="py-10 text-center">
                    <p className="text-sm font-medium">No notes on this lead yet.</p>
                    <TypographyMuted className="mt-1 text-xs">
                      Write the first one below. Notes cannot be edited or deleted yet.
                    </TypographyMuted>
                  </div>
                ) : (
                  notes.map((note) => (
                    <Card key={note.id} className="border-border border shadow-none">
                      <CardHeader className="flex-row items-baseline justify-between gap-2 px-3 py-1.5">
                        <span className="text-xs font-medium">
                          {note.userName ?? (note.userId === null ? 'Customer' : 'Staff')}
                        </span>
                        <span className="text-muted-foreground text-[11px]">
                          {dateIntl.formatDateTime(note.createdAt)}
                        </span>
                      </CardHeader>
                      <CardContent className="px-3 pt-0 pb-2">
                        <p className="text-sm break-words whitespace-pre-wrap">{note.body}</p>
                        {typeof note.mediaUrl === 'string' && note.mediaUrl.length > 0 ? (
                          <a
                            href={note.mediaUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-link mt-1 inline-block text-xs underline-offset-4 hover:underline"
                          >
                            {note.mediaFilename ?? 'Attachment'}
                          </a>
                        ) : null}
                      </CardContent>
                    </Card>
                  ))
                )}
              </div>

              <div className="border-border flex items-stretch gap-2 border-t p-2">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      sendDraft();
                    }
                  }}
                  rows={2}
                  maxLength={4000}
                  placeholder="Write an internal note… (Enter to send, Shift+Enter for a new line)"
                  aria-label="Internal note"
                  data-qa="messages-composer"
                  className="border-input bg-background min-h-11 flex-1 resize-y rounded-md border px-2.5 py-1.5 text-sm [overflow-wrap:anywhere] break-words"
                />
                <Button
                  type="button"
                  onClick={sendDraft}
                  disabled={draft.trim().length === 0}
                  isLoading={send.isPending}
                  loadingText="Sending…"
                  aria-label="Send note"
                  data-qa="messages-send"
                  className="self-stretch"
                >
                  <LuSend className="size-4" />
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
