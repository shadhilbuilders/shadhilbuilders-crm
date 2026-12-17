'use client';

// Lead Inbox (Wireframes #4 + Implementation Plan Week 4) - REBUILT on the
// @paalstack/react-ui DataTable (autoplan 2026-09-07, plan §1) with SERVER
// pagination (T-SRVPG, 2026-09-07).
//
//   Summary line: "N overdue · M new today" above the table (D12) - the
//     SLA answer is visible before any filtering. The counts now come from
//     the server (LeadListResult.overdueCount / newTodayCount) computed for
//     the FULL filtered set, so they stay correct across pages.
//   DataTable toolbar (storybook `ToolbarWithRightSideContent` pattern):
//     - search lives IN the toolbar, server-side (D9) - wired to useLeads
//       search param via onSearchValueChange (≥2 chars hits the API).
//     - the "New lead" button now lives in the page header (action prop),
//       always visible (TELECALLER can create leads too).
//     - status filter is a server-driven Combobox multiple (toolbar left
//       side) - feeds the `state` query param.
//   Pagination: SERVER-side. The page passes `total`/`currentPage`/
//     `onPageChange`/`onPageSizeChange` to the DataTable; each page change
//     refetches `{ limit, offset }` from the API. Selection OFF (D11).
//   Columns (D12 order): Name+phone → Status(+Overdue) → Last activity →
//     Owner → Source (reference data demoted to last).
//   Sort: overdue-first is enforced SERVER-side (Decision 0.2) so pages
//     come back in a consistent order - NEW + createdAt older than 30 min
//     float to the top (freshest first), then most recent activity.
//   Row actions: View / Edit (LeadEditDialog) / Delete (canDeleteLeads
//     only, D14) with AlertDialog confirm (Cancel gets initial focus).
//   URL state (D23): search survives back-navigation via useSearchParams.
import {
  Button,
  Input,
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
  TypographyP,
  toast,
} from '@paalstack/react-ui';
import { useMediaQuery } from '@paalstack/react-hooks';
import type { DateRange } from 'react-day-picker';
import { Combobox } from '@/components/shared/AppCombobox';
import { LeadDateRangeFilter } from '@/components/leads/LeadDateRangeFilter';
import { AlertDialog, Checkbox, DataTable, DataTableRowActions } from '@paalstack/react-ui';
import type { DataTableColumnDef, DateRangePreset } from '@paalstack/react-ui';
import { LEAD_BUDGET_BANDS, LEAD_OWNER_UNASSIGNED, type LeadBudgetBand } from '@shadhil/api-types';
import { SortableHeader } from '@/components/shared/SortableHeader';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';

import { LeadStatusBadge } from '@/components/shared/LeadStatusBadge';
import { PhoneNumber } from '@/components/shared/PhoneNumber';
import { Skeleton } from '@/components/shared/Skeleton';
import { LeadImportButton, LeadExportButton } from '@/components/leads/LeadCsvControls';
import { LeadEditDialog } from '@/components/leads/LeadEditDialog';
import { LeadReassignDialog } from '@/components/leads/LeadReassignDialog';

import {
  useBulkDeleteLeads,
  useDeleteLead,
  useLeadFacets,
  useLeads,
  useLeadsEnvelope,
  type LeadFacets,
} from '@/hooks/queries/crm';
import { projectHref } from '@/lib/nav';
import { useProjectId, useOrgSlug, useProjectSlug } from '@/lib/tenant-context';
import {
  canDeleteLeads,
  canExportLeads,
  canImportLeads,
  canReassign,
  isAdminLike,
  useSessionUser,
} from '@/lib/session';
import { useProjectTeams } from '@/hooks/queries/project-teams';
import {
  bulkDeleteSummary,
  isOverdue,
  leadAgeTier,
  LEAD_AGE_TIER_CLASS,
  LEAD_STATES,
} from '@/lib/leads';
import { useAgingTick } from '@/lib/use-aging-tick';
import {
  createdWindowForRange,
  dateRangeCalendarBounds,
  leadDatePresets,
  presetForRange,
  rangeForPreset,
  rangeFromParams,
  rangeToParams,
} from '@/lib/lead-date-range';
import { labelFor } from '@/lib/labels';
import { dateIntl } from '@/lib/format';

import { PageHeader } from '@/components/shared/PageHeader';
import { LuInfo, LuPlus, LuTrash2 } from '@paalstack/react-icons/lu';

type LeadRow = {
  id: string;
  name: string;
  phone?: string;
  // T-NOTES (2026-11-27): seeded into the Edit dialog from the row, because the
  // dialog sends every field it renders - a row without them would clear the
  // lead's note and email on Save.
  notes?: string | null;
  email?: string | null;
  // T-LEAD-BUDGET: same reason as `notes` - the edit dialog submits every field
  // it renders, so a row without the band would clear it on Save.
  budget?: LeadBudgetBand | null;
  status?: string;
  source?: string;
  ownerName?: string;
  ownerId?: string;
  createdAt?: string;
  updatedAt?: string;
};

const DEFAULT_PAGE_SIZE = 10;

// Zod schema for DataTableRowActions (it parses row.original with it).
// Cast to the library's AnyZodObject shape (zod v4 vs the lib's v3-typed
// reference) - the schema itself is the source of truth for the row shape.
const leadRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  phone: z.string().optional(),
  // T-NOTES: DataTableRowActions parses the row with this schema before calling
  // onEdit, and zod strips unknown keys - leaving these out would hand the edit
  // dialog a row with no note and no email, and Save would clear both.
  notes: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  // T-LEAD-BUDGET: zod strips what this schema does not name, so the band has to
  // be listed here or it never reaches the edit dialog. The closed set keeps a
  // stray value from becoming an unlabelled option.
  budget: z.enum(LEAD_BUDGET_BANDS).nullable().optional(),
  status: z.string().optional(),
  source: z.string().optional(),
  ownerName: z.string().optional(),
  ownerId: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}) as unknown as Parameters<typeof DataTableRowActions>[0]['rowSchema'];

function relativeTime(iso: string | undefined): string {
  if (typeof iso !== 'string' || iso.length === 0) return '-';
  // Library canonical relative-time formatter (date-fns formatRelative):
  // "5 minutes ago", "today at 14:05", "2 Sep", etc. Deterministic per
  // the library's locale/timezone config - no hand-rolled Date.now()
  // math that could diverge between SSR and the client.
  const raw = dateIntl.formatRelativeTime(iso);
  // The library returns lowercase day prefixes ("last Wednesday at 1:19 AM",
  // "today at 14:05"). Capitalize the first letter so the cell reads as a
  // sentence ("Last Wednesday at 1:19 AM").
  if (raw.length === 0) return raw;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export default function LeadInboxPage() {
  // useSearchParams() must be inside a Suspense boundary (Next.js App
  // Router requirement - same pattern as the login page) or the client
  // render throws a hydration mismatch. The inner component holds the
  // real page; this wrapper provides the boundary.
  return (
    <Suspense fallback={<Skeleton variant="table" />}>
      <LeadInboxPageInner />
    </Suspense>
  );
}

function LeadInboxPageInner() {
  const { user } = useSessionUser();
  // T-ProjectSwitch: the resolved project comes from tenant context;
  // id keys API hooks, slugs key hrefs.
  const projectId = useProjectId();
  const orgSlug = useOrgSlug();
  const projectSlug = useProjectSlug();

  // D23: search lives in the URL so back-navigation restores the slice.
  const searchParams = useSearchParams();
  const router = useRouter();
  const urlSearch = searchParams.get('q') ?? '';

  const [search, setSearch] = useState(urlSearch);
  // D9: server-side search, ≥2 chars (same contract as pre-rewrite page).
  const serverSearch = search.length >= 2 ? search : undefined;

  // T-SRVPG: server pagination state. Page is 1-indexed (the DataTable's
  // Pagination component is 1-indexed); offset = (page - 1) * pageSize.
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  // Server-driven status filter (replaces the DataTable's client-side
  // facet filter, which only sees the loaded page).
  const [selectedStates, setSelectedStates] = useState<string[]>([]);
  // OWNER FILTER (2026-12-13, owner: "facet Filter options based on lead owners
  // only for manager/admin/owner" + "multiple owners at once"). Server-driven for
  // the same reason as status: the DataTable's built-in facet filters the loaded
  // page, which under server pagination is a lie. The selection lives in the URL
  // so a refresh or a shared link keeps it.
  const [selectedOwners, setSelectedOwners] = useState<string[]>(() => {
    const raw = searchParams.get('ownerId');
    if (raw === null || raw.length === 0) return [];
    return raw.split(',').filter((v) => v.length > 0);
  });
  // CREATED-DATE FILTER (2026-12-16). The API has carried a half-open createdAt
  // window since `T-DASH-NEWTODAY` needed the browser's day instead of the
  // server's UTC one; the inbox now exposes that same window as a picker.
  // Server-side for the same reason status and owner are: the DataTable's own
  // filtering only ever sees the loaded page.
  const [dateRange, setDateRange] = useState<DateRange | undefined>(() =>
    rangeFromParams(searchParams.get('from'), searchParams.get('to')),
  );
  const createdWindow = useMemo(() => createdWindowForRange(dateRange), [dateRange]);
  // Server-side sort (T-SRVPG): the DataTable sorts client-side over the
  // loaded page, which is wrong under server pagination. The page passes
  // the sort column + direction to the API. Default: NO sort (undefined) -
  // the server returns its natural/default ordering (overdue NEW first,
  // then fresh NEW, then the rest, each most-recent) until the user
  // explicitly picks a column.
  const [sortBy, setSortBy] = useState<'updatedAt' | 'createdAt' | 'name' | undefined>(undefined);
  const [sortDir, setSortDir] = useState<'asc' | 'desc' | undefined>(undefined);

  const filter = {
    projectId: projectId ?? undefined,
    search: serverSearch,
    state: selectedStates.length > 0 ? selectedStates : undefined,
    ownerId: selectedOwners.length > 0 ? selectedOwners : undefined,
    createdFrom: createdWindow?.createdFrom,
    createdTo: createdWindow?.createdTo,
    limit: pageSize,
    offset: (page - 1) * pageSize,
    sortBy,
    sortDir,
  } as const;

  const leadsQuery = useLeads(filter);
  const envelope = useLeadsEnvelope(filter);
  // Counts per filter option (owner, 2026-12-13). Same filter object as the list,
  // minus pagination - the endpoint ignores limit/offset anyway.
  const facets = useLeadFacets(filter);

  const rows = Array.isArray(leadsQuery.data) ? (leadsQuery.data as LeadRow[]) : [];
  const total = envelope?.total ?? 0;
  const overdueCount = envelope?.overdueCount ?? 0;
  const newTodayCount = envelope?.newTodayCount ?? 0;

  // Row tints and the Overdue badge age client-side, but the summary KPI
  // line (`overdueCount` / `newTodayCount`) is server-computed. Without a
  // refetch when a NEW lead crosses the 30-min SLA while the page is open,
  // the table can show Overdue while the summary still says "0 overdue".
  // Same 30s heartbeat as the row tint - one timer, two consumers.
  const hasNewLead = rows.some((r) => r.status === 'NEW');
  const agingTick = useAgingTick(hasNewLead);
  const refetchLeads = leadsQuery.refetch;
  useEffect(() => {
    // tick starts at 0; skip the mount render so we don't double-fetch.
    if (agingTick === 0) return;
    void refetchLeads();
  }, [agingTick, refetchLeads]);

  const canDelete = user !== null && canDeleteLeads(user.role);
  const canAssign = user !== null && canReassign(user.role);
  // CSV transfer rights mirror the server gates: canImportLeads covers the
  // campaign role (granted projects), canExportLeads does not (the export
  // carries the phone column).
  const canImport = user !== null && canImportLeads(user.role);
  const canExport = user !== null && canExportLeads(user.role);
  const staffLane = user !== null && (user.role === 'TELECALLER' || user.role === 'SALES_EXEC');

  // OWNER FILTER (item 2, 2026-12-13): manager/admin/owner only, and the option
  // list is the people who can actually hold a lead on THIS project (the team
  // roster), not every user in the org. A role that cannot reassign a lead has
  // no business filtering by owner, so the control is not rendered for them.
  const canFilterByOwner = user !== null && (isAdminLike(user.role) || user.role === 'MANAGER');
  // Only the roles that get the control fetch the roster; for everyone else the
  // hook is disabled, so a rep's inbox does not pay for a list they cannot use.
  const teamsQuery = useProjectTeams(canFilterByOwner ? (projectId ?? undefined) : undefined);
  const ownerOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const team of teamsQuery.data?.teams ?? []) {
      for (const member of team.members) {
        if (!seen.has(member.userId)) seen.set(member.userId, member.name);
      }
    }
    // COUNT PER OPTION (owner, 2026-12-13). The number is what the list would
    // show if you picked that owner, computed with the status filter and the
    // search still applied, so it is a preview rather than a total. A trailing
    // "(0)" is kept on purpose: an option that can only return nothing is worth
    // knowing before the click.
    const withCount = ([value, label]: [string, string]) => {
      // `?? 0` on purpose: the endpoint only returns keys that HAVE rows, so a
      // missing key means zero. Printing nothing there made an empty owner look
      // like an owner with an unknown number of leads.
      const count = facets === null ? undefined : (facets.owners[value] ?? 0);
      return { value, label: count === undefined ? label : `${label} (${count})` };
    };
    const members = [...seen.entries()].map(withCount);
    // Owners can leave a lead unassigned, and that bucket is a real answer to
    // "who has this?" - so it is a filter option of its own when any lead sits in
    // it. `LEAD_OWNER_UNASSIGNED` is the sentinel the API parses back into an
    // `ownerId IS NULL` arm.
    if (facets !== null && facets.unassigned > 0) {
      members.push({ value: LEAD_OWNER_UNASSIGNED, label: `Unassigned (${facets.unassigned})` });
    }
    return members.sort((left, right) =>
      left.label.localeCompare(right.label, undefined, { numeric: true }),
    );
  }, [teamsQuery.data, facets]);

  const [editTarget, setEditTarget] = useState<LeadRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LeadRow | null>(null);
  const [reassignTarget, setReassignTarget] = useState<LeadRow | null>(null);
  const deleteLead = useDeleteLead(deleteTarget?.id ?? null);

  // ── Bulk delete (2026-11-23) ────────────────────────────────────────────
  // Selection is keyed by LEAD ID, never by row index. The table is server-paged
  // and refetches under you (window focus, SSE), so an index-keyed selection
  // would delete whatever happened to land in that position next.
  //
  // WON rows are not selectable because the server refuses them anyway; a
  // checkbox that always fails is a trap. Bookings are not in the row payload,
  // so those refusals surface after the fact, by name, in the toast.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const bulkDelete = useBulkDeleteLeads();
  const deletableRows = useMemo(() => rows.filter((row) => row.status !== 'WON'), [rows]);
  const selectedCount = selectedIds.size;
  const allDeletableSelected =
    deletableRows.length > 0 && deletableRows.every((row) => selectedIds.has(row.id));

  const toggleRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = (next: boolean) => {
    setSelectedIds(next ? new Set(deletableRows.map((row) => row.id)) : new Set());
  };

  function syncUrl(
    nextQ: string,
    owners: string[] = selectedOwners,
    range: DateRange | undefined = dateRange,
  ) {
    const usp = new URLSearchParams();
    if (nextQ.length >= 2) usp.set('q', nextQ);
    if (owners.length > 0) usp.set('ownerId', owners.join(','));
    // Created-date window as plain LOCAL days (from/to), so a shared or
    // reloaded link means the same days for the next reader whatever their
    // offset. See lib/lead-date-range.ts.
    const days = rangeToParams(range);
    if (days !== null) {
      usp.set('from', days.from);
      usp.set('to', days.to);
    }
    const qs = usp.toString();
    void router.replace(qs.length > 0 ? `?${qs}` : '?', { scroll: false });
  }

  function applySearch(next: string) {
    setSearch(next);
    setPage(1); // a new search starts back at page 1
    syncUrl(next); // URL carries the server-effective search (≥2 chars)
  }

  // ONE CLICK, ONE URL WRITE (2026-12-13). Clear used to call the three appliers
  // in sequence, and the last one won: `applyOwners` rebuilt the query from
  // `serverSearch`, which still held the search being cleared, so `q` went
  // straight back into the address bar. The boxes emptied and the URL kept the
  // search - and a reload or a back-navigation then filtered by it again.
  function clearFilters() {
    setSearch('');
    setPage(1);
    setSelectedStates([]);
    setSelectedOwners([]);
    setDateRange(undefined);
    // Not syncUrl('', []): this is the one place that knowingly leaves the URL
    // with no filter parameters at all, whatever the closures still believe.
    router.replace('?', { scroll: false });
  }

  function applyStates(next: string[]) {
    setSelectedStates(next);
    setPage(1); // a new filter starts back at page 1
  }

  function applyOwners(next: string[]) {
    setSelectedOwners(next);
    setPage(1);
    syncUrl(serverSearch ?? '', next);
  }

  // The picker hands back react-day-picker's DateRange (local midnights, and a
  // second click on a finished range starts a new one). Stored as-is; the
  // window is derived once in `createdWindow` so the query string and the
  // refetch key can never disagree.
  function applyDateRange(next: DateRange | undefined) {
    setDateRange(next);
    setPage(1); // a new filter starts back at page 1
    syncUrl(serverSearch ?? '', selectedOwners, next);
  }

  // A selection belongs to the rows the operator is looking at. Paging, sorting,
  // searching or filtering replaces that slice, so the selection goes with it
  // rather than turning into a deletion of rows nobody can see any more.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [
    page,
    pageSize,
    serverSearch,
    selectedStates.join(','),
    selectedOwners.join(','),
    createdWindow?.createdFrom,
    createdWindow?.createdTo,
    sortBy,
    sortDir,
  ]);

  const summaryParts: string[] = [];
  if (overdueCount > 0) summaryParts.push(`${overdueCount} overdue`);
  // The server computes `newTodayCount` from `createdFrom` when a window is
  // supplied (T-DASH-NEWTODAY: the dashboard's card and its list must agree).
  // With a date filter on this page that window is the picked range, not
  // midnight - so the label follows the number instead of claiming "today"
  // about a lead created last week.
  if (newTodayCount > 0) {
    summaryParts.push(
      dateRange === undefined ? `${newTodayCount} new today` : `${newTodayCount} new in range`,
    );
  }
  const summaryLine =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : staffLane
        ? 'Nothing overdue for you right now.'
        : 'No overdue first-touch. Queue is clear.';

  const isFiltered =
    serverSearch !== undefined ||
    selectedStates.length > 0 ||
    selectedOwners.length > 0 ||
    createdWindow !== null;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Lead Inbox"
        breadcrumb={[{ label: 'Work' }, { label: 'Leads' }]}
        subtitle={
          staffLane
            ? 'Your assigned leads, next action first.'
            : 'Team lead queue with overdue-first sorting.'
        }
        actionLayout="stacked"
        action={
          <>
            {canImport ? <LeadImportButton projectId={projectId} /> : null}
            {canExport ? <LeadExportButton projectId={projectId} /> : null}
            <Button
              leftIcon={<LuPlus className="size-4" />}
              as={Link}
              href={projectHref(orgSlug, projectSlug, '/leads/new')}
              data-qa="new-lead-button"
            >
              New lead
            </Button>
          </>
        }
      />

      {/* D12: calm summary line - the queue's one question answered first. */}
      <div
        className="text-muted-foreground flex flex-wrap items-center gap-2 px-1 text-sm"
        data-qa="leads-summary"
      >
        <span>{summaryLine}</span>
        <TooltipProvider>
          <TooltipRoot>
            <TooltipTrigger
              className="text-muted-foreground/60 hover:text-muted-foreground inline-flex cursor-help items-center"
              aria-label="What do these counts mean?"
              data-qa="leads-summary-info"
            >
              <LuInfo className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="right" className="max-w-64">
              <div className="space-y-1.5 text-xs">
                <p>
                  <span className="font-medium">Overdue</span> - NEW leads that haven't been
                  contacted within 30 minutes of creation (the time-to-first-touch SLA).
                </p>
                <p>
                  <span className="font-medium">New today</span> - leads created since midnight that
                  are still in the NEW state.
                  {dateRange === undefined
                    ? null
                    : ' With a created-date filter on, this line counts the picked range instead ("new in range").'}
                </p>
              </div>
            </TooltipContent>
          </TooltipRoot>
        </TooltipProvider>
      </div>

      {canDelete && selectedCount > 0 ? (
        <div
          className="bg-muted/60 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2"
          data-qa="leads-bulk-bar"
        >
          <span className="text-sm font-medium" data-qa="leads-bulk-count">
            {selectedCount === 1 ? '1 lead selected' : `${selectedCount} leads selected`}
          </span>
          <span className="text-muted-foreground text-xs">
            Only this page. WON leads, and leads with an active booking, cannot be deleted.
          </span>
          <div className="ml-auto flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelectedIds(new Set())}
              data-qa="leads-bulk-clear"
            >
              Clear
            </Button>
            <Button
              variant="destructive"
              size="sm"
              leftIcon={<LuTrash2 className="size-4" />}
              onClick={() => setBulkConfirmOpen(true)}
              data-qa="leads-bulk-delete"
            >
              Delete {selectedCount === 1 ? 'lead' : `${selectedCount} leads`}
            </Button>
          </div>
        </div>
      ) : null}

      {leadsQuery.isLoading ? (
        <Skeleton variant="table" />
      ) : leadsQuery.error !== null && leadsQuery.error !== undefined ? (
        // D21: list fetch errors are retryable - inline error + retry,
        // not ModulePending (that surface means "module not shipped").
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 rounded-lg border p-6 text-center"
        >
          <p className="text-sm font-medium">Couldn&apos;t load the lead queue.</p>
          <p className="text-muted-foreground mt-1 text-xs">
            {leadsQuery.error instanceof Error ? leadsQuery.error.message : 'Unexpected error.'}
          </p>
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => void leadsQuery.refetch()}
            data-qa="leads-retry-button"
          >
            Try again
          </Button>
        </div>
      ) : Array.isArray(leadsQuery.data) ? (
        <LeadTable
          rows={rows}
          total={total}
          page={page}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(1);
          }}
          sortBy={sortBy}
          sortDir={sortDir}
          onSortChange={(by, dir) => {
            setSortBy(by);
            setSortDir(dir);
            setPage(1); // a new sort starts back at page 1
          }}
          selectedStates={selectedStates}
          onStatesChange={applyStates}
          selectedOwners={selectedOwners}
          onOwnersChange={applyOwners}
          ownerOptions={ownerOptions}
          canFilterByOwner={canFilterByOwner}
          dateRange={dateRange}
          onDateRangeChange={applyDateRange}
          onPresetPick={(preset) => applyDateRange(rangeForPreset(preset))}
          facets={facets}
          projectSlug={projectSlug}
          orgSlug={orgSlug}
          canDelete={canDelete}
          selectedIds={selectedIds}
          allDeletableSelected={allDeletableSelected}
          onToggleRow={toggleRow}
          onToggleAll={toggleAll}
          isFiltered={isFiltered}
          search={search}
          onSearchChange={applySearch}
          onClearAllFilters={clearFilters}
          agingTick={agingTick}
          onEdit={(row) => {
            setEditTarget(row);
          }}
          onDelete={(row) => {
            setDeleteTarget(row);
          }}
          onReassign={(row) => {
            setReassignTarget(row);
          }}
          onView={(row) => {
            if (projectId === null) return;
            void router.push(projectHref(orgSlug, projectSlug, `/leads/${row.id}`));
          }}
          canAssign={canAssign}
        />
      ) : null}

      <LeadEditDialog
        lead={
          editTarget === null
            ? null
            : {
                id: editTarget.id,
                name: editTarget.name,
                phone: editTarget.phone ?? '',
                // T-NOTES (2026-11-27): the dialog sends every field it renders,
                // so the row must carry them. Passing null here (the old shape)
                // meant Save from the inbox wiped the lead's email.
                email: editTarget.email,
                notes: editTarget.notes,
                budget: editTarget.budget,
              }
        }
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open) setEditTarget(null);
        }}
      />

      <DeleteConfirmDialog
        target={deleteTarget}
        pending={deleteLead.isPending}
        onConfirm={() => {
          if (deleteTarget === null) return;
          deleteLead.mutate(undefined, {
            onSuccess: () => {
              toast.success(`Lead ${deleteTarget.name} deleted`);
              setDeleteTarget(null);
            },
            onError: (error) => {
              // Server copy arrives verbatim (409 guidance, 403 reason).
              const msg = error instanceof Error ? error.message : 'Delete failed';
              toast.error(msg);
            },
          });
        }}
        onCancel={() => {
          setDeleteTarget(null);
        }}
      />

      <AuditBulkDeleteDialog
        open={bulkConfirmOpen}
        count={selectedCount}
        pending={bulkDelete.isPending}
        onConfirm={() => {
          const ids = Array.from(selectedIds);
          bulkDelete.mutate(ids, {
            onSuccess: (result) => {
              // Server copy, summarised: refusals are protected rows, not errors.
              toast.success(bulkDeleteSummary(result));
              setSelectedIds(new Set());
              setBulkConfirmOpen(false);
            },
            onError: (error) => {
              toast.error(error instanceof Error ? error.message : 'Bulk delete failed');
            },
          });
        }}
        onCancel={() => setBulkConfirmOpen(false)}
      />

      <LeadReassignDialog
        lead={
          reassignTarget === null
            ? null
            : {
                id: reassignTarget.id,
                name: reassignTarget.name,
                status: reassignTarget.status,
              }
        }
        currentOwnerId={reassignTarget?.ownerId ?? ''}
        open={reassignTarget !== null}
        onOpenChange={(open) => {
          if (!open) setReassignTarget(null);
        }}
      />
    </div>
  );
}

function DeleteConfirmDialog({
  target,
  pending,
  onConfirm,
  onCancel,
}: {
  target: LeadRow | null;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      trigger={null}
      header={{
        title: `Delete ${target?.name ?? 'lead'}?`,
        description:
          'This permanently removes the lead, its chat history, activities, and visits. This action cannot be undone.',
      }}
      cancelButtonText="Cancel"
      confirmButtonText={pending ? 'Deleting...' : 'Delete lead'}
      confirmButtonProps={{
        variant: 'destructive',
        disabled: pending,
      }}
      onConfirm={() => onConfirm()}
      onCancel={() => onCancel()}
    />
  );
}

function AuditBulkDeleteDialog({
  open,
  count,
  pending,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  count: number;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      trigger={null}
      header={{
        title: `Delete ${count === 1 ? 'this lead' : `these ${count} leads`}?`,
        description:
          'This permanently removes the leads, their chat history, activities, and visits. Leads that are WON or hold an active booking stay behind, and the result will tell you which. This action cannot be undone.',
      }}
      cancelButtonText="Cancel"
      confirmButtonText={
        pending ? 'Deleting...' : count === 1 ? 'Delete lead' : `Delete ${count} leads`
      }
      confirmButtonProps={{
        variant: 'destructive',
        disabled: pending,
      }}
      onConfirm={() => onConfirm()}
      onCancel={() => onCancel()}
    />
  );
}

function LeadTable({
  rows,
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  sortBy,
  sortDir,
  onSortChange,
  selectedStates,
  onStatesChange,
  selectedOwners,
  onOwnersChange,
  ownerOptions,
  canFilterByOwner,
  dateRange,
  onDateRangeChange,
  onPresetPick,
  facets,
  projectSlug,
  orgSlug,
  canDelete,
  canAssign,
  selectedIds,
  allDeletableSelected,
  onToggleRow,
  onToggleAll,
  isFiltered,
  search,
  onSearchChange,
  onClearAllFilters,
  agingTick,
  onEdit,
  onDelete,
  onReassign,
  onView,
}: {
  rows: LeadRow[];
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  sortBy: 'updatedAt' | 'createdAt' | 'name' | undefined;
  sortDir: 'asc' | 'desc' | undefined;
  onSortChange: (by: 'updatedAt' | 'createdAt' | 'name', dir: 'asc' | 'desc') => void;
  selectedStates: string[];
  onStatesChange: (states: string[]) => void;
  selectedOwners: string[];
  onOwnersChange: (owners: string[]) => void;
  ownerOptions: Array<{ value: string; label: string }>;
  canFilterByOwner: boolean;
  /** Created-date filter: the picked range and its server-side window. */
  dateRange: DateRange | undefined;
  onDateRangeChange: (range: DateRange | undefined) => void;
  /** A quick-pick was chosen; the page turns it into a range and applies it. */
  onPresetPick: (preset: DateRangePreset) => void;
  /** Per-option counts for both filter dropdowns (see useLeadFacets). */
  facets: LeadFacets | null;
  projectSlug: string | null;
  orgSlug: string | null;
  canDelete: boolean;
  canAssign: boolean;
  selectedIds: ReadonlySet<string>;
  allDeletableSelected: boolean;
  onToggleRow: (id: string) => void;
  onToggleAll: (next: boolean) => void;
  isFiltered: boolean;
  search: string;
  onSearchChange: (next: string) => void;
  /** Resets search, status, owner and the URL together - the page owns all four. */
  onClearAllFilters: () => void;
  /** Shared aging heartbeat from the page - also drives the summary KPI refetch. */
  agingTick: number;
  onEdit: (row: LeadRow) => void;
  onDelete: (row: LeadRow) => void;
  onReassign: (row: LeadRow) => void;
  onView: (row: LeadRow) => void;
}) {
  /**
   * Row tint by lead age (user request 2026-09-15). Tiers live in
   * `@/lib/leads` so they are unit-tested + reusable; this only maps a row to
   * its class. `agingTick` is in the deps on purpose: it is what makes the
   * table re-evaluate the tiers as time passes (timer lives on the page so
   * the summary KPI line can refetch on the same beat).
   *
   * Returns undefined (no class) for everything else, so a non-NEW row keeps
   * the table's default background.
   */
  // The date-range calendar drops to one month below 768px. That is the
  // library Calendar's OWN breakpoint (`months: flex-col md:flex-row`), so below
  // it two months stack into a ~620px-tall grid, which is taller than the space
  // above the trigger on a phone - the popover then anchors above the viewport
  // with its first month off-screen. `false` as the initial value also keeps the
  // server render one-month, so a desktop's first open cannot flash a clipped
  // two-month grid.
  const isWideToolbar = useMediaQuery('(min-width: 768px)', false);

  // Quick picks and the dropdown window are built once per mount: "This week"
  // and "Last month" are calendar facts computed from today, so a module-level
  // constant would go stale the day after it was written. Cheap enough to memo.
  const datePresets = useMemo(() => leadDatePresets(), []);
  const calendarBounds = useMemo(() => dateRangeCalendarBounds(), []);
  // Which quick range is checked in the rail, DERIVED from the range and never
  // stored: a stored pick is what once left the control displaying the previous
  // choice ("-1::-1" in the owner's screenshot). Derived means a hand-picked range
  // checks nothing and a preset's days check that preset, with nothing to sync.
  const activePreset = useMemo(
    () => presetForRange(dateRange, datePresets),
    [dateRange, datePresets],
  );
  // Month + year dropdowns in the caption, so a range years back takes two picks
  // instead of a dozen taps on the back arrow. The bounds keep the year list
  // short and stop navigation into empty years.
  const calendarProps = useMemo(
    () => ({
      captionLayout: 'dropdown' as const,
      startMonth: calendarBounds.startMonth,
      endMonth: calendarBounds.endMonth,
    }),
    [calendarBounds],
  );

  const getRowClassName = useMemo(() => {
    void agingTick;
    const now = Date.now();
    return (row: { original: LeadRow }): string | undefined => {
      const tier = leadAgeTier(row.original, now);
      return tier === null ? undefined : LEAD_AGE_TIER_CLASS[tier];
    };
  }, [agingTick]);

  // SEARCH INPUT (owner, 2026-12-13). The box is ours now, so the debounce the
  // DataTable used to do inside its `search` prop lives here.
  //
  // `emitted` is what stops the two-way sync from fighting itself: the input
  // pushes a value only after its own timer fires, and the effect below adopts a
  // value that came from somewhere else (back/forward through the URL, Clear)
  // without ever echoing it back as a new keystroke.
  const [searchInput, setSearchInput] = useState(search);
  const emitted = useRef(search);

  useEffect(() => {
    if (search !== emitted.current) {
      emitted.current = search;
      setSearchInput(search);
    }
  }, [search]);

  useEffect(() => {
    if (searchInput === emitted.current) return;
    const timer = setTimeout(() => {
      emitted.current = searchInput;
      onSearchChange(searchInput);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, onSearchChange]);

  const onClearFilters = useCallback(() => {
    // The input keeps its own copy so its debounce does not fight the URL sync.
    // Clear it here too, and move `emitted` with it - otherwise the pending
    // debounce would see a difference and push the old text back 300ms later.
    emitted.current = '';
    setSearchInput('');
    onClearAllFilters();
  }, [onClearAllFilters]);

  const columns = useMemo<DataTableColumnDef<LeadRow>[]>(
    () => [
      // Selection column (2026-11-23). Keyed by lead id, NOT by row index: the
      // table is server-paged and refetches under the operator, and an index-keyed
      // selection would end up pointing at different leads after a refetch.
      ...(canDelete
        ? [
            {
              id: 'select',
              header: () => (
                <Checkbox
                  checked={allDeletableSelected}
                  onCheckedChange={(checked) => onToggleAll(checked === true)}
                  aria-label="Select every deletable lead on this page"
                  data-qa="leads-select-all"
                />
              ),
              cell: ({ row }: { row: { original: LeadRow } }) => {
                const deletable = row.original.status !== 'WON';
                return (
                  <Checkbox
                    checked={deletable && selectedIds.has(row.original.id)}
                    disabled={!deletable}
                    onCheckedChange={() => onToggleRow(row.original.id)}
                    aria-label={
                      deletable
                        ? `Select ${row.original.name}`
                        : `${row.original.name} is WON and cannot be deleted`
                    }
                    title={deletable ? undefined : 'WON leads cannot be deleted'}
                    data-qa="leads-select-row"
                    // Stop the row's click from firing, but do NOT toggle here:
                    // Base UI dispatches a click on its hidden input, so
                    // onCheckedChange is the one and only toggle path. Calling
                    // onToggleRow from both flipped the Set twice and left the
                    // checkbox visibly dead. The row handler also bails on
                    // `button`, so this is belt-and-braces, not the mechanism.
                    onClick={(event) => event.stopPropagation()}
                  />
                );
              },
              enableSorting: false,
              enableHiding: false,
            } satisfies DataTableColumnDef<LeadRow>,
          ]
        : []),
      {
        accessorKey: 'name',
        // Name sorts server-side, like Last Activity: `sortBy=name` is already in
        // the API's whitelist, and the page's `onSortingChange` already accepts it.
        // A list of 42 leads is read alphabetically as often as by recency.
        header: ({ column }) => <SortableHeader column={column} title="Name" />,
        enableSorting: true,
        cell: ({ row }) => (
          <div className="min-w-45">
            <Button
              as={Link}
              variant="link"
              href={projectHref(orgSlug, projectSlug, `/leads/${row.original.id}`)}
              className="text-link"
            >
              {row.original.name}
            </Button>
            {typeof row.original.phone === 'string' && row.original.phone.length > 0 ? (
              // Tappable, because dialling is the first thing anyone does from
              // this row. Renders the formatted number (98765 30109) rather than
              // the raw stored digits, and the tel: href carries the +91 so a
              // handset dials the country code instead of a local number.
              // A block wrapper keeps the number on its own line under the
              // name, which is how the raw span sat before it became a link.
              <div>
                <PhoneNumber
                  phone={row.original.phone}
                  className="text-link text-xs"
                  largeTapTarget
                />
              </div>
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: 'status',
        header: 'Status',
        cell: ({ row }) => {
          const overdue = isOverdue(row.original);
          return (
            <span className="flex flex-wrap items-center gap-1.5">
              <LeadStatusBadge status={row.original.status ?? 'UNKNOWN'} />
              {overdue ? (
                <span
                  className="bg-warning-soft text-warning-foreground inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
                  data-qa="lead-overdue-badge"
                >
                  Overdue
                </span>
              ) : null}
            </span>
          );
        },
        enableSorting: false,
      },
      {
        accessorKey: 'updatedAt',
        header: ({ column }) => <SortableHeader column={column} title="Last Activity" />,
        cell: ({ row }) => (
          <span className="text-muted-foreground text-sm">
            {relativeTime(row.original.updatedAt)}
          </span>
        ),
        // Server-side sort (T-SRVPG): the DataTable's built-in sorting is
        // client-side over the loaded page, which is wrong under server
        // pagination. Enable the column header so the user can click it;
        // the sort state is forwarded to the API via onSortingChange.
        enableSorting: true,
      },
      {
        accessorKey: 'createdAt',
        // Created, next to Last Activity and deliberately not merged into it:
        // "when the lead arrived" and "when anyone last touched it" answer
        // different questions, and a lead created 3 days ago that was called a
        // minute ago reads as a new lead unless the two are side by side.
        header: ({ column }) => <SortableHeader column={column} title="Created" />,
        cell: ({ row }) => (
          <span className="text-muted-foreground text-sm">
            {dateIntl.formatDateTime(row.original.createdAt)}
          </span>
        ),
        // Server-side sort, same reason as Last Activity: `sortBy=createdAt` is
        // already on the API whitelist, and client-side sorting over one page
        // would reorder the page while claiming to order all 42 leads.
        enableSorting: true,
      },
      {
        accessorKey: 'ownerName',
        header: 'Owner',
        cell: ({ row }) => (
          <span className="text-muted-foreground text-sm">{row.original.ownerName ?? '-'}</span>
        ),
        enableSorting: false,
      },
      {
        accessorKey: 'source',
        header: 'Source',
        cell: ({ row }) => (
          <span className="text-muted-foreground text-sm">
            {row.original.source ? labelFor('source', row.original.source) : '-'}
          </span>
        ),
        enableSorting: false,
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">Actions</span>,
        // Every row's menu trigger reads the same "Row actions" name otherwise,
        // which is the worst possible screen-reader experience in a table: the
        // caller hears the same four words N times and cannot tell the rows
        // apart. @paalstack/react-ui 1.7 ships `ariaLabel` for exactly this.
        cell: ({ row }) => (
          <div className="text-right">
            <DataTableRowActions
              row={row}
              ariaLabel={`Actions for ${row.original.name}`}
              rowSchema={leadRowSchema}
              actionItems={[
                { label: 'View', value: 'view', onClick: () => onView(row.original) },
                { label: 'Edit', value: 'edit', onClick: () => onEdit(row.original) },
                { label: 'Assign', value: 'assign', onClick: () => onReassign(row.original) },
                { label: 'Delete', value: 'delete', onClick: () => onDelete(row.original) },
              ].filter(
                (item) =>
                  (item.value !== 'assign' || canAssign) && (item.value !== 'delete' || canDelete),
              )}
            />
          </div>
        ),
        enableSorting: false,
        enableHiding: false,
      },
    ],
    [
      projectSlug,
      orgSlug,
      canDelete,
      canAssign,
      selectedIds,
      allDeletableSelected,
      onToggleRow,
      onToggleAll,
      onEdit,
      onDelete,
      onReassign,
      onView,
    ],
  );

  const statusOptions = useMemo(
    () =>
      LEAD_STATES.map((state) => {
        // Same preview rule as the owner list: the count keeps the owner filter
        // and the search, and drops only the status filter. `undefined` (facets
        // not loaded yet) prints the bare label instead of a wrong zero.
        // Same `?? 0` rule: a state with no leads gets "(0)" rather than no
        // number at all, so every option answers the question.
        const count = facets === null ? undefined : (facets.states[state] ?? 0);
        const label = labelFor('lead', state);
        return { value: state, label: count === undefined ? label : `${label} (${count})` };
      }),
    [facets],
  );

  return (
    <DataTable
      columns={columns}
      rows={rows}
      // The library wraps the table in a bordered div with no overflow rule, so
      // the table's min-content width (9 columns) pushed the whole PAGE sideways
      // between 1024 and ~1290px - measured: table right edge 1294 at a 1024
      // viewport, document scrollWidth 1280. Scrolling inside the card keeps the
      // shell still on an iPad in landscape.
      // Age-based row tint (10/20/30-min tiers for NEW leads). The props-API
      // DataTable merges this AFTER its base classes, so the tint wins.
      getRowClassName={getRowClassName}
      // Whole-row click → lead detail. Name cell keeps its Link
      // (middle-click / cmd-click / keyboard). Skip interactive controls
      // so the actions menu, sort header, and name link don't double-fire.
      tableRowProps={{
        className: 'cursor-pointer',
        onClick: (row, event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (target.closest('a, button, [role="menuitem"]')) return;
          onView(row.original);
        },
      }}
      // Search is server-side (onSearchValueChange → API). The DataTable's
      // built-in client-side global filter is redundant here AND throws
      // "Column with id 'phone' does not exist" because there is no standalone
      // phone column (phone renders inside the Name cell). Make the client
      // filter a no-op so it never hides rows or looks up a missing column -
      // the backend already returns the filtered set.
      globalFilterFn={() => true}
      // Server-side sort (T-SRVPG): forward the sort state to the API.
      // The DataTable's built-in sorting is client-side over the loaded
      // page, which is wrong under server pagination - so we drive it
      // through the controlled `sorting`/`onSortingChange` props and
      // refetch with the new sortBy/sortDir. Empty array = no sort
      // (server default ordering) until the user picks a column.
      sorting={sortBy !== undefined ? [{ id: sortBy, desc: sortDir === 'desc' }] : []}
      onSortingChange={(next) => {
        const s = next[0];
        if (s && (s.id === 'updatedAt' || s.id === 'createdAt' || s.id === 'name')) {
          onSortChange(s.id, s.desc ? 'desc' : 'asc');
        }
      }}
      // Storybook `ToolbarWithRightSideContent` pattern: search lives in
      // SEARCH (owner, 2026-12-13): the box moved OUT of the DataTable's `search`
      // prop and into the toolbar row with the two filters.
      //
      // The component renders `search` in a lane of its own at a fixed
      // `w-37.5 lg:w-62.5`, and `toolbarLeftSideContent` in a second lane pinned
      // to the right - so the box, the status filter and the owner filter were
      // three widths in two lanes and could never line up. One container, three
      // equal `flex-1` children, stacked on a phone.
      //
      // The trade: the DataTable debounced its own input by 300ms, so the
      // debounce is now here (see `searchInput`), and its Reset button is
      // replaced by the Clear button at the end of the row.
      toolbarContainerClassName="w-full"
      // No `items-center justify-between` lane geometry: the right container is
      // the only child now, so it takes the whole row instead of hugging the
      // right edge.
      toolbarRightSideContainerClassName="min-w-0 flex-1 justify-stretch"
      toolbarLeftSideContent={
        <div
          className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-center"
          data-qa="leads-toolbar"
        >
          <Input
            placeholder="Search by name or phone..."
            aria-label="Search by name or phone"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            // Capped, not stretched (owner, 2026-12-13): a search box the width
            // of the row reads as a text area, and the three controls drifted
            // hundreds of pixels apart on a wide screen.
            className="min-w-0 sm:max-w-80 sm:flex-1"
            data-qa="leads-search"
            autoComplete="off"
          />
          <Combobox
            multiple
            value={selectedStates}
            onValueChange={(next) => onStatesChange((next as string[]) ?? [])}
            options={statusOptions}
            placeholder="Filter by status"
            selectOptionAsValue
            maxSelectedChips={1}
            className="min-w-0 sm:max-w-80 sm:flex-1"
            data-qa="leads-status-filter"
            // A multiple Combobox renders its text input through
            // `chipsInputProps` - `inputProps` never reaches the element with the
            // caret, so the browser autocomplete would stay on.
          />
          {canFilterByOwner ? (
            <Combobox
              multiple
              value={selectedOwners}
              onValueChange={(next) => onOwnersChange((next as string[]) ?? [])}
              options={ownerOptions}
              placeholder="Filter by owner"
              selectOptionAsValue
              maxSelectedChips={1}
              className="min-w-0 sm:max-w-80 sm:flex-1"
              data-qa="leads-owner-filter"
            />
          ) : null}
          {/* CREATED-DATE FILTER (owner request). One control: the popover holds
              the calendar and the quick ranges together - the calendar for an
              arbitrary window, the rail for one click.

              The group label is the accessible name: the trigger's own label is
              just the dates it shows.

              The lane is half again as wide as the others: a range is longer
              than a status chip, and at equal shares its label ellipsized at
              768/834/1024 (measured: 91px box, 146px of text). */}
          <div
            className="min-w-0 sm:max-w-80 sm:flex-[1.5]"
            role="group"
            aria-label="Filter leads by the date they were created"
            data-qa="leads-date-filter"
          >
            <LeadDateRangeFilter
              dateRange={dateRange}
              onDateRangeChange={onDateRangeChange}
              presets={datePresets}
              onPresetPick={onPresetPick}
              activePresetLabel={activePreset?.label}
              numberOfMonths={isWideToolbar ? 2 : 1}
              calendarProps={calendarProps}
            />
          </div>
          {isFiltered ? (
            // What the DataTable's own Reset did, now that the search box is ours
            // and the component's toolbar no longer renders it.
            <Button
              variant="ghost"
              onClick={onClearFilters}
              className="shrink-0"
              data-qa="leads-clear-filters"
            >
              Clear
            </Button>
          ) : null}
        </div>
      }
      showPagination
      paginationProps={{
        total,
        currentPage: page,
        onPageChange,
        pageSize,
        onPageSizeChange,
        showTotalResults: true,
        showOnlyIfTotalGreaterThanPageSize: true,
      }}
      emptyContent={
        isFiltered ? (
          <div className="space-y-1 rounded-lg p-10 text-center">
            <TypographyP className="text-xl font-medium">No leads match these filters.</TypographyP>
            <TypographyP className="text-muted-foreground text-sm not-first:mt-0">
              Try a different name or number, a wider date range, or Clear to start again.
            </TypographyP>
          </div>
        ) : (
          <div className="space-y-1 rounded-lg p-10 text-center">
            <TypographyP className="text-xl font-medium">No leads yet.</TypographyP>
            <TypographyP className="text-muted-foreground text-sm not-first:mt-0">
              They&apos;ll appear here as soon as the landing-site webhook fires or a lead is
              created manually.
            </TypographyP>
          </div>
        )
      }
      tableContainerClassName="overflow-x-auto rounded-lg border"
    />
  );
}
