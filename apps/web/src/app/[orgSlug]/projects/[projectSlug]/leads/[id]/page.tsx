'use client';

// Lead Detail (Wireframes #5): two-column - left lead info + timeline,
// right embedded chat pane. Renders real data from GET /leads/:id and
// GET /leads/:id/activities (autoplan 2026-09-08).
//
// Layout:
//   - PageHeader (breadcrumb: Work / Leads / <name>) + BackLink
//   - Two-column grid (lg): left = lead info card + action panel +
//     visit panel + timeline; right = embedded chat pane (permanently
//     visible on desktop, per Wireframe #5).
//   - Lead info card shows the full detail row: name, phone, email,
//     source, status badge, owner, co-owner, created/updated.
//   - Timeline renders the activity rows (newest first) with the
//     acting user's name joined in ("First call (Asha)").
import {
  AlertDialog,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  toast,
} from '@paalstack/react-ui';
import { useMemo, useRef, useState, Suspense } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ApiError } from '@/apis/client';
import { LeadActionPanel } from '@/components/shared/LeadActionPanel';
import { LeadFactsPanel } from '@/components/leads/lead-facts-panel';
import { LeadMarketingConsent } from '@/components/leads/lead-marketing-consent';
import { LeadNotes } from '@/components/leads/lead-notes';
import { AddNote } from '@/components/leads/AddNote';
import { LeadChatPane } from '@/components/shared/LeadChatPane';
import { LeadStatusBadge } from '@/components/shared/LeadStatusBadge';
import { LeadVisitPanel } from '@/components/shared/LeadVisitPanel';
import { CallHistory } from '@/components/leads/call-history';
import { PhoneNumber } from '@/components/shared/PhoneNumber';
import { ModulePending } from '@/components/shared/ModulePending';
import { Skeleton } from '@/components/shared/Skeleton';
import { useDeleteLead, useLead, useLeadActivities } from '@/hooks/queries/crm';
import {
  callRefusalMessage,
  useLeadCalls,
  useStartCall,
  useTelephonySeat,
} from '@/hooks/queries/telephony';
import { useSoftphone } from '@/components/telephony/softphone-provider';
import { canDeleteLeads, useSessionUser } from '@/lib/session';
import { useFitViewportHeight } from '@/hooks/use-fit-viewport-height';
import { labelFor } from '@/lib/labels';

import { PageHeader } from '@/components/shared/PageHeader';
import { projectHref } from '@/lib/nav';
import { withQuery } from '@/lib/lead-list-params';
import { useOrgSlug, useProjectSlug } from '@/lib/tenant-context';
import { dateIntl } from '@/lib/format';
import type { LeadDetail } from '@shadhil/api-types';
import { seatBusyMessage } from '@shadhil/api-types';
import { LeadTimeline } from '@/components/leads/lead-timeline';
import { LeadEditDialog } from '@/components/leads/LeadEditDialog';
import { LeadCallButton } from '@/components/leads/LeadCallButton';
import { LuPencil, LuTrash2 } from '@paalstack/react-icons/lu';

export default function LeadDetailPage() {
  // useSearchParams() (added 2026-12-18, for the queue round trip) needs the same
  // Suspense boundary the inbox page uses.
  return (
    <Suspense fallback={<Skeleton variant="card" />}>
      <LeadDetailPageInner />
    </Suspense>
  );
}

function LeadDetailPageInner() {
  const params = useParams<{ id: string }>();
  const leadId = typeof params?.id === 'string' ? params.id : null;
  // T-ProjectSwitch: back-navigation and breadcrumbs stay inside the
  // active project (slug-keyed via tenant context).
  const orgSlug = useOrgSlug();
  const projectSlug = useProjectSlug();

  // RETURN TO THE QUEUE YOU LEFT (2026-12-18). The inbox links here with its own
  // query attached (see leads/page.tsx), which is the whole point: a lead opened
  // from "New leads, page 2" comes back to "New leads, page 2" through the crumb
  // or the post-delete redirect, not just through the browser's Back button.
  // This page reads those params for nothing else - every fetch here is keyed by
  // the lead id.
  const searchParams = useSearchParams();
  const leadsHref = withQuery(projectHref(orgSlug, projectSlug, '/leads'), searchParams.toString());

  const leadQuery = useLead(leadId);
  const activitiesQuery = useLeadActivities(leadId);
  // Calls are their own resource and their own cache entry: the row changes on
  // the telephony webhook's schedule, not the lead's.
  const callsQuery = useLeadCalls(leadId);
  // The dialer. Every rule (org switch, DID, the caller's agent id, whose lead
  // this is) lives in CallsService; a refusal comes back coded and is shown as
  // the server worded it.
  const startCall = useStartCall();
  // T-SEAT-LOCK (2026-12-12): one FreJun account carries one browser call, so a
  // colleague on the phone is the ordinary reason this telecaller cannot dial.
  // The button says so before the click instead of after a 409.
  const seat = useTelephonySeat(leadId !== null);
  // The dock is a display for the call the server places. It gets the lead's
  // name and number first so the strip is populated the moment it appears,
  // rather than a second later when the webhook lands.
  const softphone = useSoftphone();
  const handleCall = (targetLeadId: string) => {
    softphone.showOutgoing({
      name: leadQuery.data?.name ?? 'Unknown lead',
      number: leadQuery.data?.phone ?? '',
    });
    startCall.mutate(targetLeadId, {
      onError: (error) => {
        const code = error instanceof ApiError ? error.code : null;
        toast.error(
          callRefusalMessage(
            code,
            error instanceof Error ? error.message : 'Could not place the call',
          ),
        );
      },
      onSuccess: () => {
        // Calls ring in whichever browser holds the shared FreJun account. Who
        // is signed in there is not something the CRM can see, so this says only
        // what is true: answer in the dialler.
        toast.success('Calling now. Answer in the FreJun dialler.');
      },
    });
  };

  // The chat panel is sized to the live viewport: measured from its own
  // post-sticky top to 16px above the bottom, on scroll and on resize. A CSS
  // constant cannot do that - the header above it changes height and the panel
  // sticks once scrolled (owner, 2026-12-04).
  const panelRef = useRef<HTMLElement | null>(null);
  // Fill from where the panel starts to 16px above the fold, re-measured on
  // scroll and on any screen change. An empty chat gets the same height as a
  // busy one: the box fits the viewport, it is not sized to its content
  // (owner, 2026-12-04). The floor keeps it a chat panel on a short window,
  // where the fit alone left a 200px slot; when the floor wins the hook also
  // unpins the aside, so the composer stays reachable (owner, 2026-12-08).
  // 28rem (448px) on EVERY screen - the same number the card carries below lg,
  // so the panel never changes size between phone and desktop for the same fit.
  useFitViewportHeight(panelRef, { gap: 16, minHeight: 448 });

  // Delete lives here as well as in the list (2026-11-23): you decide a lead is
  // junk while READING it, and sending the operator back to the queue to hunt
  // for the same row is how junk survives. Same role gate and same guarded
  // endpoint; the UI hiding it is defence in depth, the server refuses anyway.
  const router = useRouter();
  const { user } = useSessionUser();
  const canDelete = user !== null && canDeleteLeads(user.role);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Edit sits beside Delete (T-NOTES, 2026-11-27): the note is written while
  // you are reading the lead, and until now the only editor lived in the inbox
  // row menu.
  const [editOpen, setEditOpen] = useState(false);
  const deleteLead = useDeleteLead(leadId);

  // Pages arrive newest-first; each page is oldest-first. Reverse each page so
  // the feed reads newest -> oldest, with older pages appended below.
  const activities = useMemo(
    () =>
      activitiesQuery.data === undefined
        ? undefined
        : activitiesQuery.data.pages.flatMap((p) => [...p.items].reverse()),
    [activitiesQuery.data],
  );

  const lead = leadQuery.data;
  const leadName = typeof lead?.name === 'string' ? lead.name : 'Detail';
  // The two people the lead belongs to, in the mention picker even when they
  // sit outside this actor's team (2026-12-08). Empty names are dropped: a
  // deleted user leaves an id with nothing to type after the `@`.
  const mentionOwners = useMemo(() => {
    if (lead === undefined) return [];
    const entries = [
      { id: lead.ownerId, name: lead.ownerName, role: 'Lead owner' },
      { id: lead.coOwnerId, name: lead.coOwnerName, role: 'Co-owner' },
    ];
    return entries.filter(
      (entry): entry is { id: string; name: string; role: string } =>
        typeof entry.id === 'string' && typeof entry.name === 'string',
    );
  }, [lead]);

  // Who is holding the shared line, from this tab's point of view (T-SEAT-LOCK).
  // `null` userId means the row carries no user, so nobody can claim it is theirs.
  const seatState = seat.data;
  const myUserId = user?.id ?? null;
  const lineHeldByMe =
    seatState?.busy === true && myUserId !== null && seatState.userId === myUserId;
  const seatMessage =
    seatState !== undefined && seatState.busy && !lineHeldByMe ? seatBusyMessage(seatState) : null;
  const hasPhone =
    lead !== undefined && lead !== null && lead.phone !== null && lead.phone.trim() !== '';
  const lineIsTaken = seatState?.busy === true;

  return (
    <div className="space-y-4">
      {/* `actionLayout="inline"` (owner, 2026-12-09): on a phone this header is
          "Lead" plus Edit and Delete - about 170px of buttons beside a title
          that is one word. Stacking them (the default, right for the three-wide
          Site Visits header) spent a whole extra row on a 320px screen and
          pushed the lead itself further down, so the row stays one line at
          every width here. */}
      <PageHeader
        title="Lead"
        breadcrumb={[{ label: 'Work' }, { label: 'Leads', href: leadsHref }, { label: leadName }]}
        actionLayout="inline"
        action={
          lead !== undefined && lead !== null ? (
            <div className="flex items-center gap-2">
              {/* Call first (owner, 2026-12-13): it is what this page is for.
                  Same component as the CallHistory action, so the phone and
                  shared-line rules cannot drift between the two. */}
              <LeadCallButton
                onCall={() => handleCall(lead.id)}
                isPending={startCall.isPending}
                hasPhone={hasPhone}
                lineIsTaken={lineIsTaken}
                lineHeldByMe={lineHeldByMe}
                seatMessage={seatMessage}
              />
              <Button
                variant="outline"
                size="sm"
                leftIcon={<LuPencil className="size-4" />}
                onClick={() => setEditOpen(true)}
                data-qa="lead-edit-button"
              >
                Edit
              </Button>
              {canDelete ? (
                <Button
                  variant="soft"
                  color="danger"
                  size="sm"
                  leftIcon={<LuTrash2 className="size-4" />}
                  onClick={() => setDeleteOpen(true)}
                  data-qa="lead-delete-button"
                >
                  Delete
                </Button>
              ) : null}
            </div>
          ) : null
        }
      />

      <LeadEditDialog
        lead={
          lead !== undefined && lead !== null
            ? {
                id: lead.id,
                name: lead.name,
                phone: lead.phone,
                email: lead.email,
                notes: lead.notes,
                budget: lead.budget,
              }
            : null
        }
        open={editOpen}
        onOpenChange={setEditOpen}
        onSaved={() => {
          void leadQuery.refetch();
        }}
      />

      <AlertDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open) setDeleteOpen(false);
        }}
        trigger={null}
        header={{
          title: `Delete ${leadName}?`,
          description:
            'This permanently removes the lead, its chat history, activities, and visits. A lead that is WON or has an active booking (on hold, token paid, or approved) cannot be deleted - cancel or reject the booking first. This action cannot be undone.',
        }}
        cancelButtonText="Cancel"
        confirmButtonText={deleteLead.isPending ? 'Deleting...' : 'Delete lead'}
        confirmButtonProps={{ variant: 'destructive', disabled: deleteLead.isPending }}
        onConfirm={() => {
          deleteLead.mutate(undefined, {
            onSuccess: () => {
              toast.success(`Lead ${leadName} deleted`);
              setDeleteOpen(false);
              // Back to the queue this lead came from - its filters and page
              // travel with us (see leadsHref above).
              void router.replace(leadsHref);
            },
            onError: (error) => {
              // Server copy verbatim: the 409 names the reason and the way out.
              toast.error(error instanceof Error ? error.message : 'Delete failed');
            },
          });
        }}
        onCancel={() => setDeleteOpen(false)}
      />

      {leadQuery.isLoading ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(320px,1fr)]">
          <div className="space-y-4">
            <Skeleton variant="card" />
            <Skeleton variant="list" count={4} />
          </div>
          <Skeleton variant="card" />
        </div>
      ) : lead !== undefined && lead !== null ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(320px,1fr)]">
          {/* Left - lead info + actions + timeline */}
          <div className="space-y-4">
            <LeadInfoCard lead={lead} />
            <LeadMarketingConsent lead={lead} />
            <LeadFactsPanel leadId={lead.id} />
            <LeadActionPanel lead={lead} />
            <LeadVisitPanel lead={lead} />
            <CallHistory
              calls={callsQuery.data}
              isLoading={callsQuery.isLoading}
              action={
                <div className="flex flex-col items-end gap-1">
                  <LeadCallButton
                    onCall={() => handleCall(lead.id)}
                    isPending={startCall.isPending}
                    hasPhone={hasPhone}
                    lineIsTaken={lineIsTaken}
                    lineHeldByMe={lineHeldByMe}
                    seatMessage={seatMessage}
                  />
                  {seatMessage === null ? null : (
                    <p
                      className="text-muted-foreground max-w-[22rem] text-right text-xs"
                      data-qa="lead-call-seat-message"
                    >
                      {seatMessage}
                    </p>
                  )}
                </div>
              }
            />
            <LeadTimeline
              leadName={lead.name}
              activities={activities}
              hasMore={activitiesQuery.hasNextPage === true}
              isLoadingMore={activitiesQuery.isFetchingNextPage}
              onLoadMore={() => void activitiesQuery.fetchNextPage()}
              isLoading={activitiesQuery.isLoading}
            />
          </div>

          {/* Right - embedded chat (permanently visible on desktop).
              LeadChatPane renders its own Card (border + rounding).
              
              2026-12-04 (owner: "chat panel bottom attach with viewport height,
              small space at the bottom, calculate the viewport height
              properly"): the height is MEASURED, not a fixed subtraction. The
              panel starts under a header whose height changes and it sticks
              once scrolled - two different offsets for one box - so
              `useFitViewportHeight` reads the post-sticky top on every scroll
              and resize and fills down to a 16px gap. The header and footer
              inside the pane are shrink-0, so a long thread scrolls the message
              list and never pushes the composer out of view. */}
          <aside
            ref={panelRef}
            className="min-w-0 self-start overflow-hidden lg:sticky lg:top-20 lg:flex"
          >
            <LeadChatPane
              leadId={leadId}
              leadName={lead.name}
              whatsapp={lead.whatsapp}
              mentionExtras={mentionOwners}
              onRecheckWhatsApp={() => {
                // Re-reads the lead, which is where the verdict comes from.
                void leadQuery.refetch();
              }}
            />
          </aside>
        </div>
      ) : (
        <ModulePending
          title="Lead detail"
          description="Contact, timeline, notes, visit widget, and booking panel for a single lead (Wireframe #5)."
          error={leadQuery.error}
          isLoading={leadQuery.isLoading}
        />
      )}
    </div>
  );
}

/** Lead info card - the full detail row (Wireframe #5 header block). */
function LeadInfoCard({ lead }: { lead: LeadDetail }) {
  const meta: Array<{ label: string; value: string | null }> = [
    // T-LEAD-BUDGET: the band, labelled the way a buyer says it. A lead nobody
    // has asked sits at '-' like the other unknown columns rather than
    // inventing a band.
    {
      label: 'Budget',
      value: typeof lead.budget === 'string' ? labelFor('leadBudget', lead.budget) : null,
    },
    { label: 'Source', value: lead.source !== null ? labelFor('source', lead.source) : null },
    { label: 'Owner', value: lead.ownerName },
    { label: 'Co-owner', value: lead.coOwnerName },
    { label: 'Email', value: lead.email },
  ];

  return (
    <Card data-qa="lead-info-card">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-xl">{lead.name}</CardTitle>
          <LeadStatusBadge status={lead.status} />
        </div>
        <div className="text-muted-foreground text-sm">
          <PhoneNumber phone={lead.phone} variant="link" showIcon />
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {meta.map((row) => (
            <div key={row.label} className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
                {row.label}
              </dt>
              <dd className="text-sm">{row.value ?? '-'}</dd>
            </div>
          ))}
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
              Created
            </dt>
            <dd className="text-sm">{formatDateTime(lead.createdAt)}</dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
              Updated
            </dt>
            <dd className="text-sm">{formatDateTime(lead.updatedAt)}</dd>
          </div>
        </dl>
        {/* T-NOTES: what the rep knows in their own words - budget, preferred
            city, whatever came off the brochure. Kept out of the definition
            list because it is prose, not a one-line fact.
            T-LEAD-NOTE-COLOR (2026-12-10): the three colour buttons ride beside
            the heading and the panel behind the text takes the tint. */}
        <LeadNotes leadId={lead.id} notes={lead.notes} noteColor={lead.noteColor} />
        {/* Write side of the Messages feature: a note left here is what the
            Messages inbox lists for the next person who opens this lead. */}
        <AddNote leadId={lead.id} />
      </CardContent>
    </Card>
  );
}

/** Format an ISO datetime for the timeline / info card. */
function formatDateTime(iso: string): string {
  if (typeof iso !== 'string' || iso.length === 0) return '-';
  const raw = dateIntl.formatDateTime(iso);
  return raw.length === 0 ? '-' : raw;
}
