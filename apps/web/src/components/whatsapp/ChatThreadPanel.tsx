'use client';

// ChatThreadPanel - the RIGHT pane of the WhatsApp chat system.
//
// One component serves BOTH thread types so the window looks and behaves
// identically whether you are talking to a known customer (a Lead) or to a
// number that is not a lead yet (a WhatsappUnknownContact):
//
//   kind = 'LEAD'    -> useMessages(leadId)      + POST /api/chat/send
//   kind = 'CONTACT' -> useContactMessages(id)   + POST /api/chat/send-to-contact
//
// The message bubbles are NOT reimplemented here - `ChatMessage` is imported
// from LeadChatPane so a bubble renders the same way everywhere (avatar,
// direction alignment, media, timestamps). That is deliberate: two bubble
// implementations would drift.
//
// WhatsApp Web affordances provided here:
//   - conversation header (name, phone, who it is)
//   - the 24h reply-window indicator, which BLOCKS the send outside the window
//     instead of letting it fail silently in the outbound cron (Meta only
//     accepts a freeform reply within 24h of the customer's last message)
//   - a "Convert to lead" action on unknown-contact threads
//   - composer with Enter-to-send, Shift+Enter for a newline, attachments

import {
  AvatarFallback,
  AvatarRoot,
  Button,
  Empty,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
  Marker,
  MarkerContent,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
  toast,
} from '@paalstack/react-ui';
import {
  LuArrowUp,
  LuCircleAlert,
  LuMessageSquare,
  LuPaperclip,
  LuUserPlus,
  LuX,
} from '@paalstack/react-icons/lu';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  uploadChatMedia,
  useContactMessages,
  useContactMessagesRealtime,
  useMarkChatRead,
  useMessages,
  useMessagesRealtime,
  useSendContactMessage,
  useSendMessage,
} from '@/hooks/queries/crm';
import { serviceWindowExpiry } from '@shadhil/api-types';

import { dateIntl } from '@/lib/format';
import { ChatWindowCountdown } from '@/components/shared/ChatWindowCountdown';

import {
  ChatMessage,
  separatorLabel,
  validateChatFile,
  withDateSeparators,
} from '@/components/shared/LeadChatPane';

// Derived from the helper's own return type, so a change to the separator
// shape surfaces here as a type error rather than a runtime surprise.
type GroupedEntry = ReturnType<typeof withDateSeparators>[number];

type Direction = 'IN' | 'OUT';
type Channel = 'WHATSAPP' | 'IN_APP';

export type ChatThreadSelection = {
  kind: 'LEAD' | 'CONTACT';
  id: string;
  displayName: string;
  phoneE164: string;
  /** Set for a CONTACT thread whose number is already linked to a lead. */
  linkedLeadId: string | null;
  /** ISO timestamp of the customer's last inbound, for the 24h window. */
  lastInboundAt: string | null;
  /** Where to open the full lead page (LEAD threads). */
  leadHref?: string;
};

type WireMessage = {
  id: string;
  direction?: Direction;
  channel?: Channel;
  kind?: 'CUSTOMER' | 'INTERNAL';
  body?: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  mediaFilename?: string | null;
  senderName?: string | null;
  createdAt?: string;
};

// ────────────────────────────────────────────────────────────────────────────
// The 24h WhatsApp reply window
// ────────────────────────────────────────────────────────────────────────────

/**
 * Meta only accepts a FREEFORM (plain text) reply within 24h of the customer's
 * last inbound message. Outside it, the send is rejected - and because the
 * reply is queued through the outbound cron, that failure used to be invisible
 * in the UI. Returning the state lets the composer block it and say why.
 *
 * `lastInboundAt === null` (customer has never written) also counts as closed:
 * there is no open service window to reply into.
 */
export function replyWindowState(
  lastInboundAt: string | null,
  now: Date = new Date(),
): { open: boolean; expiresAt: Date | null } {
  // The arithmetic lives in @shadhil/api-types. It used to be a local WINDOW_MS
  // addition here, which made the composer's gate and the countdown above it two
  // independent opinions about the same twenty four hours.
  const expiresAt = serviceWindowExpiry(lastInboundAt);
  if (expiresAt === null) return { open: false, expiresAt: null };
  return { open: now.getTime() < expiresAt.getTime(), expiresAt };
}

/** Human copy for the closed window, used in the composer + tooltip. */
export function closedWindowMessage(): string {
  return (
    'The 24-hour WhatsApp reply window has closed. Meta only delivers a ' +
    'freeform reply within 24h of the customer\u2019s last message, so this ' +
    'message cannot be sent until they write again.'
  );
}

// ────────────────────────────────────────────────────────────────────────────

export function ChatThreadPanel({
  thread,
  onConvert,
}: {
  thread: ChatThreadSelection;
  /** Present only for CONTACT threads; opens the convert-to-lead flow. */
  onConvert?: (thread: ChatThreadSelection) => void;
}) {
  const isContact = thread.kind === 'CONTACT';

  // Two data paths, one UI. Hooks cannot be called conditionally, so both are
  // always invoked and each is disabled by a null id (standard pattern in this
  // repo - see useMessages).
  const leadMessages = useMessages(isContact ? null : thread.id);
  const contactMessages = useContactMessages(isContact ? thread.id : null);
  useMessagesRealtime(isContact ? null : thread.id);
  useContactMessagesRealtime(isContact ? thread.id : null);

  const sendLead = useSendMessage(isContact ? '' : thread.id);
  const sendContact = useSendContactMessage(isContact ? thread.id : '');
  const markRead = useMarkChatRead();

  const query = isContact ? contactMessages : leadMessages;
  const send = isContact ? sendContact : sendLead;

  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<{
    file: File;
    previewUrl: string;
  } | null>(null);
  const [uploading, setUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Reset the composer when the selection changes, so a draft written for one
  // customer can never be sent to another by accident.
  useEffect(() => {
    setDraft('');
    setPending(null);
  }, [thread.kind, thread.id]);

  // Opening a thread clears THIS user's unread badge, and a message that lands
  // while the thread is open has to clear it again: otherwise the list re-flags
  // the row the moment the next inbound arrives and the badge starts blinking at
  // somebody who is already reading. Keyed on the thread identity plus the
  // newest inbound, and on nothing else - the mutation object is new on every
  // render, so including it would turn one read-mark into a request per
  // keystroke (the reason this was already held in a ref).
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;

  const rows = useMemo<WireMessage[]>(() => {
    const data = query.data;
    return Array.isArray(data) ? (data as WireMessage[]) : [];
  }, [query.data]);

  const latestInboundId = useMemo(() => {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (row !== undefined && row.direction === 'IN') return row.id;
    }
    return null;
  }, [rows]);

  useEffect(() => {
    const payload = isContact ? { contactId: thread.id } : { leadId: thread.id };
    markReadRef.current.mutate(payload);
  }, [isContact, thread.id, latestInboundId]);

  const grouped = useMemo(() => withDateSeparators(rows, new Date()), [rows]);

  // Prefer the latest INBOUND in the loaded thread over the frozen selection
  // snapshot. Without this, a customer reply that arrives while the pane is
  // open updates the bubbles (SSE/poll) but leaves the composer showing
  // "window closed" until the operator re-selects the row.
  const liveLastInboundAt = useMemo(
    () => latestInboundAt(rows) ?? thread.lastInboundAt,
    [rows, thread.lastInboundAt],
  );
  const windowState = replyWindowState(liveLastInboundAt);
  const sendDisabled = !windowState.open || draft.trim().length === 0 || send.isPending;

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sendDisabled) return;
    const body = draft.trim();
    if (body.length === 0) return;
    try {
      let media: { mediaKey: string; mediaMimeType: string; mediaFilename: string } | undefined;
      if (pending !== null) {
        setUploading(true);
        media = await uploadChatMedia(pending.file);
        setUploading(false);
      }
      await send.mutateAsync({ body, ...(media !== undefined ? { media } : {}) });
      setDraft('');
      setPending(null);
      if (textareaRef.current !== null) textareaRef.current.style.height = 'auto';
    } catch (error) {
      setUploading(false);
      toast.error(error instanceof Error ? error.message : 'Could not send the message.');
    }
  }

  function onPickFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    const validation = validateChatFile(file);
    if (!validation.ok) {
      toast.error(validation.error);
      return;
    }
    setPending({ file, previewUrl: URL.createObjectURL(file) });
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, Shift+Enter inserts a newline (WhatsApp Web behaviour).
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  return (
    <div
      className="bg-card flex h-full min-h-0 flex-col overflow-hidden"
      data-qa="chat-thread-panel"
      data-thread-kind={thread.kind}
      data-thread-id={thread.id}
    >
      {/* ── Conversation header ─────────────────────────────────────────── */}
      <div className="border-border flex items-center gap-3 border-b px-4 py-3">
        <AvatarRoot className="h-9 w-9 shrink-0 rounded-full">
          <AvatarFallback className="rounded-full text-xs">
            {initialsOf(thread.displayName)}
          </AvatarFallback>
        </AvatarRoot>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-semibold" data-qa="thread-name">
              {thread.displayName}
            </span>
            {isContact ? (
              <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                Not a lead yet
              </span>
            ) : null}
          </div>
          <div className="text-muted-foreground truncate text-xs" data-qa="thread-phone">
            {thread.phoneE164}
            {/* A contact whose number already matches a lead: say so, so staff
                know the conversation is not orphaned. */}
            {isContact && thread.linkedLeadId !== null ? ' · linked to a lead' : ''}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {thread.leadHref !== undefined ? (
            <Button variant="ghost" size="sm" asChild>
              <Link href={thread.leadHref}>Open lead</Link>
            </Button>
          ) : null}
          {isContact && onConvert !== undefined ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onConvert(thread)}
              data-qa="convert-to-lead"
            >
              <LuUserPlus className="size-4" />
              Convert to lead
            </Button>
          ) : null}
        </div>
      </div>

      {/* ── Messages ────────────────────────────────────────────────────── */}
      <div className="bg-muted/20 min-h-0 flex-1 overflow-hidden" data-qa="chat-messages">
        {query.isLoading ? (
          <p className="text-muted-foreground p-4 text-center text-xs">Loading messages...</p>
        ) : query.error !== null && query.error !== undefined ? (
          <p className="text-muted-foreground p-4 text-center text-xs">
            Could not load this conversation. Try selecting it again.
          </p>
        ) : rows.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <Empty
              className="p-6"
              media={<LuMessageSquare className="size-full" />}
              mediaVariant="icon"
              title="No messages yet"
              description="Send the first message below."
            />
          </div>
        ) : (
          <MessageScrollerProvider autoScroll defaultScrollPosition="end">
            <MessageScroller className="flex-1">
              <MessageScrollerViewport>
                <MessageScrollerContent className="min-h-full justify-end gap-3 p-4 py-4 **:data-message-scroller-spacer:hidden">
                  {grouped.map((entry: GroupedEntry) => {
                    if (entry.type === 'separator') {
                      return (
                        <Marker key={`sep-${entry.label}`} variant="separator">
                          <MarkerContent>{entry.label}</MarkerContent>
                        </Marker>
                      );
                    }
                    const m = entry.row as WireMessage;
                    const isOut = m.direction === 'OUT';
                    return (
                      <ChatMessage
                        key={m.id}
                        id={m.id}
                        isOut={isOut}
                        isInternal={m.kind === 'INTERNAL'}
                        senderName={m.senderName ?? (isOut ? 'You' : thread.displayName)}
                        body={m.body ?? ''}
                        createdAt={m.createdAt}
                        channel={m.channel}
                        mediaUrl={m.mediaUrl}
                        mediaType={m.mediaType ?? null}
                        mediaFilename={m.mediaFilename ?? null}
                      />
                    );
                  })}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              {/* Outside the viewport: see LeadChatPane - the resting
                  position of this button adds scrollable overflow, which
                  paints a scrollbar on a thread that fits. */}
              <MessageScrollerButton direction="end" />
            </MessageScroller>
          </MessageScrollerProvider>
        )}
      </div>

      {/* ── Composer ────────────────────────────────────────────────────── */}
      <div className="border-border border-t p-3">
        {pending !== null ? (
          <div className="bg-muted mb-2 flex items-center gap-2 rounded p-2 text-xs">
            <LuPaperclip className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{pending.file.name}</span>
            <button
              type="button"
              className="hover:bg-background rounded p-1"
              onClick={() => setPending(null)}
              aria-label="Remove attachment"
            >
              <LuX className="size-3.5" />
            </button>
          </div>
        ) : null}

        {/* Seconds matter here: an operator answering a customer is racing the
            clock, and the composer disappears at the end without warning. */}
        {windowState.open ? <ChatWindowCountdown lastInboundAt={liveLastInboundAt} /> : null}

        {/* The window warning replaces the composer entirely when closed:
            an input the user cannot submit is worse than a clear explanation. */}
        {!windowState.open ? (
          <div
            className="text-muted-foreground flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/5 p-3 text-xs"
            data-qa="reply-window-closed"
          >
            <LuCircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <span>{closedWindowMessage()}</span>
          </div>
        ) : (
          <form onSubmit={onSubmit}>
            <InputGroup className="items-center gap-1">
              {/* The library's Textarea defaults to min-h-16 (64px) - right for a
                  multi-line form, wrong for a one-line composer: the box grows to
                  64px, the icons centre, and the placeholder sits at the top with a
                  dead 30px strip under it. 40px matches the lead pane; the control
                  still grows with a longer draft, capped at 160px. */}
              <InputGroupTextarea
                ref={textareaRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onKeyDown}
                placeholder={`Message ${thread.displayName}`}
                rows={1}
                aria-label="Message"
                data-qa="composer"
                className="max-h-40 min-h-10 py-2.5"
              />
              <InputGroupAddon align="inline-end" className="p-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  onChange={onPickFile}
                  data-qa="composer-file"
                />
                <InputGroupButton
                  type="button"
                  size="icon-sm"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Attach a file"
                >
                  <LuPaperclip className="size-4" />
                </InputGroupButton>
                <InputGroupButton
                  type="submit"
                  size="icon-sm"
                  disabled={sendDisabled}
                  aria-label="Send"
                  data-qa="composer-send"
                >
                  <LuArrowUp />
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            {pending !== null ? null : (
              <p className="text-muted-foreground mt-1 text-[10px]">
                {uploading
                  ? 'Uploading attachment...'
                  : 'Enter to send, Shift+Enter for a new line'}
              </p>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

/**
 * Newest inbound `createdAt` in the thread, or null when the customer has
 * never written. Pure helper so the reply-window derivation is unit-testable.
 */
export function latestInboundAt(
  rows: ReadonlyArray<{ direction?: Direction; createdAt?: string }>,
): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (row.direction !== 'IN' || typeof row.createdAt !== 'string' || row.createdAt.length === 0) {
      continue;
    }
    const ms = Date.parse(row.createdAt);
    if (Number.isNaN(ms)) continue;
    if (ms >= latestMs) {
      latestMs = ms;
      latest = row.createdAt;
    }
  }
  return latest;
}

export { separatorLabel, dateIntl };
