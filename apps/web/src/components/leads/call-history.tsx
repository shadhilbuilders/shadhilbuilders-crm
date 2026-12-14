'use client';

import type { ReactNode } from 'react';

// Call history for one lead: every call the CRM knows about, with its recording.
//
// Presentational on purpose. The page owns the query (useLeadCalls) and passes
// `calls` down, the same shape as LeadTimeline, which keeps this file testable
// with static markup and keeps the loading decision in one place.
//
// Layout notes:
//   - The lead page already stacks six cards, so this one is dense on purpose:
//     a status dot and a phone number on one line, duration in tabular numerals
//     so a column of calls does not jitter, no second row unless there is
//     something to say (a recording, a failure reason).
//   - Status colour lives on the dot only. Colouring the label too turns the
//     list into a traffic light that competes with the lead's status badge.
//
// Audio, both learned the hard way in this repo:
//   - The recording is private, so its URL is the authenticated BFF path from
//     the server (`/api/bff/media/...`), never a provider URL. FreJun's own
//     links expire, which is the whole reason we archive the bytes.
//   - A plain <audio> element: the proxy needs the session cookie, the browser
//     sends it for a same-origin media element, and native controls give
//     scrubbing for free. preload="none" so a lead with twenty calls does not
//     fetch twenty files on open.
import { Card, CardContent, CardHeader, CardTitle, TypographyMuted } from '@paalstack/react-ui';
import { dateIntl } from '@paalstack/react-ui/lib';
import type { CallDto } from '@shadhil/api-types';

import { Skeleton } from '@/components/shared/Skeleton';
import {
  CALL_DIRECTION_LABELS,
  CALL_STATUS_LABELS,
  CALL_STATUS_TONE,
  formatCallDuration,
} from '@/lib/call-labels';

const DOT_CLASS: Record<'neutral' | 'positive' | 'negative', string> = {
  neutral: 'bg-muted-foreground/50',
  positive: 'bg-emerald-500',
  negative: 'bg-destructive',
};

export function CallHistory({
  calls,
  isLoading,
  action,
}: {
  calls: CallDto[] | undefined;
  isLoading: boolean;
  /**
   * Optional control pinned to the card header - the lead page puts the dial
   * button here. A slot rather than a prop per action, so this card keeps
   * knowing nothing about telephony, permissions or mutations.
   */
  action?: ReactNode;
}) {
  if (isLoading) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="border-border text-xs font-semibold tracking-wide uppercase">Calls</div>
          {action}
        </div>
        <Skeleton variant="list" count={2} />
      </div>
    );
  }

  const rows = Array.isArray(calls) ? calls : [];

  return (
    <Card data-qa="lead-calls">
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="text-base">
          Calls
          {rows.length > 0 ? (
            <span className="text-muted-foreground ml-2 text-sm font-normal">{rows.length}</span>
          ) : null}
        </CardTitle>
        {action}
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <TypographyMuted>No calls logged yet.</TypographyMuted>
        ) : (
          // A native scroll box, not ScrollArea (2026-12-13): ScrollArea's
          // viewport is h-full inside an auto-height root, so a `max-h` on the
          // root clipped the list with overflow-hidden and it could not scroll -
          // reported from prod. The card header stays fixed above this box.
          <div
            className="mt-2 max-h-80 overflow-y-auto"
            tabIndex={0}
            role="region"
            aria-label="Call history"
            data-qa="call-history-scroll"
          >
            <ul className="divide-border divide-y">
              {rows.map((call) => (
                <li key={call.id} className="py-2.5 first:pt-0 last:pb-0" data-qa="call-row">
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${DOT_CLASS[CALL_STATUS_TONE[call.status]]}`}
                    />
                    <span className="text-sm">{CALL_DIRECTION_LABELS[call.direction]}</span>
                    <span className="text-muted-foreground text-xs">
                      {CALL_STATUS_LABELS[call.status]}
                    </span>
                    <span className="text-muted-foreground ml-auto font-mono text-xs tabular-nums">
                      {formatCallDuration(call.durationSec)}
                    </span>
                  </div>

                  <div className="mt-0.5 flex items-baseline justify-between gap-3 pl-3.5">
                    <span className="text-muted-foreground truncate font-mono text-xs">
                      {call.direction === 'OUTBOUND' ? call.toNumber : call.fromNumber}
                    </span>
                    <time
                      className="text-muted-foreground shrink-0 text-xs whitespace-nowrap"
                      dateTime={call.startedAt}
                      title={dateIntl.formatDateTime(call.startedAt)}
                    >
                      {dateIntl.formatRelativeTime(call.startedAt)}
                    </time>
                  </div>

                  {call.failureReason !== null && call.failureReason.length > 0 ? (
                    <p className="text-destructive mt-1 pl-3.5 text-xs">{call.failureReason}</p>
                  ) : null}

                  {call.recordingUrl !== null ? (
                    <audio
                      controls
                      preload="none"
                      src={call.recordingUrl}
                      className="mt-1.5 h-9 w-full"
                      data-qa="call-recording"
                    />
                  ) : call.recordingStatus === 'PENDING' ? (
                    <p className="text-muted-foreground mt-1 pl-3.5 text-xs">
                      Recording arrives shortly.
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
