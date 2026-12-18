'use client';

// FollowUpsCard - the promised call-backs (owner, 2026-12-18).
//
// "show all follow ups leads and today follow ups leads on the dashboard for easy
// access". Two lists, because they answer two different questions and a rep needs
// both without leaving the page:
//
//   Today       the day's promises. Sits beside the visits because both are things
//               with a TIME on them; this is the list a telecaller works down.
//   All         everything still outstanding, soonest first. This is the "who have I
//               promised what" list - a manager reads it to spot a promise made for
//               next week that nobody will remember on the day.
//
// A row is only here while `Lead.followUpAt` is set, which is exactly while the lead
// is in Call back: the state transition writes the date and clears it on the way
// out, so a lead that was already called back cannot linger in this card.
//
// The row LEADS WITH THE TIME, like the visits card. For the "all" list the date is
// part of the time, because "18:00" alone is meaningless a week out.
import { Badge, Button } from '@paalstack/react-ui';
import Link from 'next/link';

import { SectionCard } from '@/components/dashboard/dashboard-shared';
import { Skeleton } from '@/components/shared/Skeleton';
import { dateIntl } from '@/lib/format';
import { labelFor } from '@/lib/labels';
import { projectHref } from '@/lib/nav';

/** The fields this card reads off a follow-up row (`LeadFollowUp`). */
type FollowUpRow = {
  id: string;
  name: string;
  phone: string;
  state: string;
  followUpAt: string;
  ownerName?: string | null;
  managerName?: string | null;
};

export type FollowUpsPayload = {
  today: unknown[];
  all: unknown[];
  todayCount: number;
  allCount: number;
  allTruncated: boolean;
};

export function FollowUpsCard({
  followUps,
  isLoading,
  orgSlug,
  projectSlug,
}: {
  followUps: FollowUpsPayload | undefined;
  isLoading: boolean;
  orgSlug: string | null;
  projectSlug: string | null;
}) {
  const todayRows = (followUps?.today ?? []) as FollowUpRow[];
  const allRows = (followUps?.all ?? []) as FollowUpRow[];
  const allCount = followUps?.allCount ?? 0;

  return (
    <SectionCard title="Follow-ups">
      {isLoading ? (
        <Skeleton variant="list" count={3} />
      ) : todayRows.length === 0 && allRows.length === 0 ? (
        // Absence must read as "nothing promised", not as a failed load.
        <p className="text-muted-foreground text-sm">
          No call-backs promised right now. A rep sets one by moving a lead to Call back with a
          date.
        </p>
      ) : (
        <div className="flex flex-col gap-5">
          <section data-qa="follow-ups-today">
            <h3 className="mb-2 flex items-baseline gap-2 text-sm font-medium">
              Today
              <span className="text-muted-foreground text-xs tabular-nums">
                {followUps?.todayCount ?? 0}
              </span>
            </h3>
            {todayRows.length === 0 ? (
              <p className="text-muted-foreground text-sm">None promised for today.</p>
            ) : (
              <FollowUpList
                rows={todayRows}
                withDate={false}
                orgSlug={orgSlug}
                projectSlug={projectSlug}
                qa="follow-ups-today-row"
              />
            )}
          </section>

          <section data-qa="follow-ups-all">
            <h3 className="mb-2 flex items-baseline gap-2 text-sm font-medium">
              All follow-ups
              {/* The count is the same number the list renders, unless the list is
                  capped - and then the label says so instead of presenting a
                  shortened page as if it were the whole queue. */}
              <span className="text-muted-foreground text-xs tabular-nums">
                {followUps?.allTruncated
                  ? `showing ${allRows.length} of ${allCount}`
                  : `${allCount} outstanding`}
              </span>
            </h3>
            {allRows.length === 0 ? (
              <p className="text-muted-foreground text-sm">Nothing outstanding.</p>
            ) : (
              <FollowUpList
                rows={allRows}
                withDate
                orgSlug={orgSlug}
                projectSlug={projectSlug}
                qa="follow-ups-all-row"
              />
            )}
          </section>
        </div>
      )}
    </SectionCard>
  );
}

function FollowUpList({
  rows,
  withDate,
  orgSlug,
  projectSlug,
  qa,
}: {
  rows: FollowUpRow[];
  withDate: boolean;
  orgSlug: string | null;
  projectSlug: string | null;
  qa: string;
}) {
  return (
    <ul role="list" className="divide-border divide-y">
      {rows.map((row) => (
        <li
          key={row.id}
          data-qa={qa}
          className="flex flex-col items-start gap-1 py-3 text-sm sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-4 sm:py-2"
        >
          <div className="flex w-full min-w-0 items-center gap-3 sm:w-auto">
            {/* dateIntl, never a hand-rolled Intl instance (standing convention). */}
            <span className="shrink-0 tabular-nums">
              {dateIntl.format(row.followUpAt, withDate ? 'dd MMM, hh:mm a' : 'hh:mm a')}
            </span>
            <span className="min-w-0 flex-1 truncate" title={row.name}>
              <Button
                as={Link}
                variant="link"
                href={projectHref(orgSlug, projectSlug, `/leads/${row.id}`)}
                className="text-link"
              >
                {row.name}
              </Button>
            </span>
            <Badge variant="outline" data-qa={`follow-up-state-${row.id}`}>
              {labelFor('lead', row.state)}
            </Badge>
          </div>
          {/* Both names are LABELLED. The same lesson as the visits card: an
              unlabelled trailing name reads as "the owner" and contradicts the lead
              page, which calls the other person Owner. */}
          <span className="text-muted-foreground flex shrink-0 flex-col items-start gap-2 text-xs sm:flex-row sm:items-center">
            <span>
              Owner: <span className="text-foreground">{row.ownerName ?? '-'}</span>
            </span>
            <span aria-hidden="true" className="hidden sm:block">
              ·
            </span>
            <span>
              Manager: <span className="text-foreground">{row.managerName ?? 'unassigned'}</span>
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}
