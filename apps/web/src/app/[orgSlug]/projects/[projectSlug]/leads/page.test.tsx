// T-D3 + autoplan 2026-09-07 - Lead Inbox state matrix (rewritten page).
//
// Pins the render branches of the DataTable-based inbox:
//   1. isLoading === true         → <Skeleton variant="table" />
//   2. error + no data            → inline retry error branch (D21)
//   3. data array, empty + search → "No leads match this search."
//   4. data array, empty, clean   → "No leads yet." (warm queue empty)
//   5. data array with rows       → name link + friendly status label
//   6. overdue row                → "Overdue" badge (NEW + createdAt > 30 min)
//   7. delete action visible/hidden by role (D14: canDeleteLeads)
//
// T-SRVPG (2026-09-07): the summary counts now come from the server
// envelope (useLeadsEnvelope → overdueCount / newTodayCount), not from
// client-side row filtering. The status filter is a server-driven
// Combobox multiple (toolbar left side) instead of the DataTable's client-side
// facet filter.
//
// Uses renderToStaticMarkup per the standing rule (apps/web has no
// @testing-library/react). The hook layer is mocked via vi.mock.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useParams: () => ({ orgId: 'org-1', projectId: 'proj-1' }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

// Slug-based URL scheme: the page reads org/project SLUGS from the tenant
// context (the resolved server layout value), not from useParams anymore.
vi.mock('@/lib/tenant-context', () => ({
  useOrg: () => ({ id: 'org-1', slug: 'org-1', name: 'Org 1' }),
  useProject: () => ({ id: 'proj-1', slug: 'proj-1', name: 'Proj 1' }),
  useOrgId: () => 'org-1',
  useProjectId: () => 'proj-1',
  useOrgSlug: () => 'org-1',
  useProjectSlug: () => 'proj-1',
}));

vi.mock('@/hooks/queries/crm', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useLeads: vi.fn(),
    useLeadsEnvelope: vi.fn(() => null),
    // 2026-12-13: per-option counts. Mocked for the same reason as the rest -
    // the real hook is a react-query query and this suite has no provider.
    useLeadFacets: vi.fn(() => null),
    useDeleteLead: vi.fn(() => ({
      mutate: vi.fn(),
      isPending: false,
    })),
    useUpdateLead: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
    // 2026-11-23: multi-select + bulk delete. Mocked, not spread from actual:
    // the real hook needs a QueryClientProvider, and this suite renders the page
    // outside the provider tree.
    useBulkDeleteLeads: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
    // 2026-12-11: CSV transfer controls. Same reason as bulk delete - the real
    // hooks are mutations and this suite renders the page outside a provider.
    useImportLeads: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
    useExportLeadsCsv: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  };
});

vi.mock('@/lib/session', () => ({
  useSessionUser: vi.fn(() => ({
    user: { id: 'u-1', role: 'ADMIN', email: 'a@x', teamId: null },
    isPending: false,
  })),
  canDeleteLeads: (role: string) => role === 'ADMIN' || role === 'OWNER',
  canReassign: (role: string) => role === 'ADMIN' || role === 'OWNER' || role === 'MANAGER',
  // 2026-12-11: the page now asks these before rendering the CSV controls.
  canImportLeads: (role: string) => role !== 'CUSTOMER',
  canExportLeads: (role: string) => role === 'ADMIN' || role === 'OWNER' || role === 'MANAGER',
  // 2026-12-13: the owner filter is manager-and-above; the page asks this.
  isAdminLike: (role: string) => role === 'ADMIN' || role === 'OWNER',
}));

// 2026-12-13: the owner filter reads the project roster for its options. Mocked
// for the same reason as the CSV hooks: this suite renders outside a provider.
vi.mock('@/hooks/queries/project-teams', () => ({
  useProjectTeams: vi.fn(() => ({ data: { teams: [] }, isLoading: false, error: null })),
}));

// Mock the reassign dialog (jsdom portal rule - it calls useMutation /
// useQueryClient which would throw without a QueryClientProvider; the detail
// page test mocks LeadActionPanel the same way). The dialog's open/close
// behavior and its combobox fetch are covered by the dialog's own test.
vi.mock('@/components/leads/LeadReassignDialog', () => ({
  LeadReassignDialog: () => null,
}));

import LeadInboxPage from './page';
import { useLeads, useLeadsEnvelope } from '@/hooks/queries/crm';
import * as sessionModule from '@/lib/session';
import { LEAD_AGE_TIER_CLASS } from '@/lib/leads';

const mockedUseLeads = vi.mocked(useLeads);
// Bulk selection is gated on the session role, so these tests drive it directly.
const mockedUseSessionUser = vi.mocked(sessionModule.useSessionUser);
const mockedUseLeadsEnvelope = vi.mocked(useLeadsEnvelope);

const baseRow = {
  id: 'lead-1',
  name: 'Priya Sharma',
  phone: '9876543210',
  status: 'NEW',
  source: 'WEBSITE',
  ownerName: 'Admin',
  createdAt: new Date(Date.now() - 60 * 60_000).toISOString(), // 60 min ago → overdue
  updatedAt: new Date().toISOString(),
};

function freshRow(overrides: Record<string, unknown>) {
  return { ...baseRow, ...overrides };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('LeadInboxPage - state matrix (rewritten)', () => {
  it('loading: renders the summary skeleton + table skeleton, no error branch', () => {
    mockedUseLeads.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).toContain('Lead Inbox');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('Try again');
  });

  it('row: renders name link, friendly status label, and per-row actions', () => {
    mockedUseLeads.mockReturnValue({
      data: [freshRow({})],
      isLoading: false,
      error: null,
    } as never);
    mockedUseLeadsEnvelope.mockReturnValue({
      total: 1,
      overdueCount: 1,
      newTodayCount: 0,
    });

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).toContain('Priya Sharma');
    expect(html).toContain('href="/org-1/projects/proj-1/leads/lead-1"');
    // Friendly label via LeadStatusBadge (T11 rule), not raw enum.
    expect(html).toContain('New');
    expect(html).not.toMatch(/>NEW</);
    // The library DataTableRowActions renders its own trigger marker.
    expect(html).toContain('data-qa="data-table-row-actions-button"');
    // Storybook ToolbarWithRightSideContent pattern: search lives in the
    // toolbar + the create button is the toolbar's right-side content.
    //
    // 2026-12-13: the search box is OUR Input now (the DataTable's own `search`
    // prop renders at a fixed width in a separate lane, which is what stopped the
    // three controls lining up). Same placeholder, same job, new marker.
    expect(html).toContain('data-qa="leads-search"');
    expect(html).toContain('Search by name or phone...');
    // OWNER, 2026-12-13: search + status + owner are ONE row of equal columns
    // from `sm` up and stacked below it. Pinned as classes because jsdom has no
    // layout: the three controls must share a single flex container and each
    // carry `sm:flex-1`, which is the whole fix for the misalignment.
    expect(html).toContain('data-qa="leads-toolbar"');
    // The Combobox does not forward `data-qa` to its root (a known trap in this
    // repo), so the filters are pinned by their placeholders instead.
    expect(html).toContain('Filter by status');
    expect(html).toContain('Filter by owner');
    expect(html.match(/sm:flex-1/g)?.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain('flex-col');
    expect(html).toContain('sm:flex-row');
    expect(html).toContain('data-qa="data-table-toolbar-right-side-content"');
    expect(html).toContain('data-qa="new-lead-button"');
  });

  it('overdue: NEW + created 60 min ago renders the Overdue badge', () => {
    mockedUseLeads.mockReturnValue({
      data: [freshRow({})],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).toContain('data-qa="lead-overdue-badge"');
    expect(html).toContain('Overdue');
  });

  it('fresh: NEW + created 5 min ago does NOT render the Overdue badge', () => {
    mockedUseLeads.mockReturnValue({
      data: [
        freshRow({
          createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        }),
      ],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).not.toContain('data-qa="lead-overdue-badge"');
  });

  it('non-NEW state never renders the Overdue badge', () => {
    mockedUseLeads.mockReturnValue({
      data: [
        freshRow({
          status: 'CONTACTED',
          createdAt: new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(),
        }),
      ],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).not.toContain('data-qa="lead-overdue-badge"');
  });

  it('summary line: reads overdue + new-today counts from the server envelope (D12 + T-SRVPG)', () => {
    mockedUseLeads.mockReturnValue({
      data: [freshRow({})],
      isLoading: false,
      error: null,
    } as never);
    mockedUseLeadsEnvelope.mockReturnValue({
      total: 2,
      overdueCount: 1,
      newTodayCount: 1,
    });

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).toContain('1 overdue');
    expect(html).toContain('1 new today');
  });

  it('empty + no search: warm queue empty state', () => {
    mockedUseLeads.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).toContain('No leads yet.');
  });

  it('error: renders the retry branch (D21), not ModulePending', () => {
    const apiError = new Error('API 500: Internal Server Error');
    mockedUseLeads.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: apiError,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    // renderToStaticMarkup escapes the apostrophe as &#x27;.
    expect(html).toContain('load the lead queue.');
    expect(html).toContain('Try again');
    expect(html).toContain('data-qa="leads-retry-button"');
  });

  it('delete action: VISIBLE for ADMIN (canDeleteLeads)', () => {
    mockedUseLeads.mockReturnValue({
      data: [freshRow({})],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    // The library DataTableRowActions trigger renders in SSR; the menu
    // content opens on click (client-only). Role-visibility is pinned at
    // the unit level in lib/session (canDeleteLeads mirrors RLS) + the
    // backend D14 tests. (The library's trigger uses a generic sr-only
    // "Open menu" label - no per-row aria-label prop.)
    expect(html).toContain('data-qa="data-table-row-actions-button"');
  });
});

// Row-tint by lead age (user request 2026-09-15). Renders the REAL page and
// asserts the tint lands on the <tr> - this is the integration half of the
// tier tests in lib/leads.test.ts: those pin the boundaries, these pin that
// the boundaries actually reach the table.
describe('LeadInboxPage - age row tint', () => {
  /** Render the page with one NEW lead created `min` minutes ago. */
  function renderWithNewLeadAged(min: number) {
    mockedUseLeads.mockReturnValue({
      data: [
        freshRow({
          status: 'NEW',
          createdAt: new Date(Date.now() - min * 60_000).toISOString(),
        }),
      ],
      isLoading: false,
      error: null,
    } as never);
    return renderToStaticMarkup(<LeadInboxPage />);
  }

  /** The class attribute of the first body row, or '' when absent. */
  function bodyRowClass(html: string): string {
    // Skip the header row; take the first row after the thead.
    const body = html.slice(html.indexOf('</thead>'));
    const m = /<tr[^>]*class="([^"]*)"/.exec(body);
    return m?.[1] ?? '';
  }

  it('under 10 minutes: no tint (default background)', () => {
    const cls = bodyRowClass(renderWithNewLeadAged(5));
    expect(cls).not.toMatch(/bg-yellow|bg-red/);
  });

  // Assert against LEAD_AGE_TIER_CLASS rather than hardcoded shades: the exact
  // Tailwind step is a design choice that gets tuned (the overdue red moved
  // 100 -> 200 on 2026-09-16), and a test that pins the literal would fail on
  // every tweak while proving nothing about the tiering. These check that the
  // RIGHT tier's class reached the row; lib/leads.test.ts owns the boundary
  // maths and asserts the tiers are visually distinct.
  /** The tier's background utility, e.g. `bg-red-200` from its class list. */
  function tierBg(tier: keyof typeof LEAD_AGE_TIER_CLASS): string {
    const m = /(?:^|\s)(bg-[a-z]+-\d+)/.exec(LEAD_AGE_TIER_CLASS[tier]);
    if (m?.[1] === undefined) throw new Error(`no bg-* in tier ${tier}`);
    return m[1];
  }

  it('10-20 minutes: the light-yellow (age) tier', () => {
    const cls = bodyRowClass(renderWithNewLeadAged(15));
    expect(cls).toContain(tierBg('age'));
  });

  it('20-30 minutes: the dark-yellow (warn) tier', () => {
    const cls = bodyRowClass(renderWithNewLeadAged(25));
    expect(cls).toContain(tierBg('warn'));
  });

  it('30+ minutes: the red (overdue) tier', () => {
    const cls = bodyRowClass(renderWithNewLeadAged(45));
    expect(cls).toContain(tierBg('overdue'));
  });

  it('each age window gets a DISTINCT tier, not the same tint', () => {
    // The real regression risk: everything lands on one colour and the
    // staircase silently collapses.
    const at = (min: number) => bodyRowClass(renderWithNewLeadAged(min));
    const bgOf = (cls: string) => /(?:^|\s)(bg-[a-z]+-\d+)/.exec(cls)?.[1] ?? '';
    const [ten, twenty, thirty] = [at(15), at(25), at(45)];
    const shades = [bgOf(ten), bgOf(twenty), bgOf(thirty)];
    expect(new Set(shades).size).toBe(3);
  });

  it('a non-NEW lead is never tinted, however old', () => {
    mockedUseLeads.mockReturnValue({
      data: [
        freshRow({
          status: 'CONTACTED',
          createdAt: new Date(Date.now() - 600 * 60_000).toISOString(),
        }),
      ],
      isLoading: false,
      error: null,
    } as never);
    const cls = bodyRowClass(renderToStaticMarkup(<LeadInboxPage />));
    expect(cls).not.toMatch(/bg-yellow|bg-red/);
  });
});

// ── Multi-select + bulk delete (2026-11-23) ────────────────────────────
// Cleaning junk one dialog at a time is what makes people stop cleaning junk. The
// selection column exists only for the roles allowed to delete, and WON rows are
// not selectable because the server refuses them anyway.
describe('LeadInboxPage - bulk selection', () => {
  const withRole = (role: string) => {
    mockedUseSessionUser.mockReturnValue({
      user: { id: 'u-1', role, email: 'a@x', teamId: null },
    } as never);
  };

  afterEach(() => {
    withRole('ADMIN');
  });

  it('gives an ADMIN a selection column, with WON rows disabled', () => {
    withRole('ADMIN');
    mockedUseLeads.mockReturnValue({
      data: [
        freshRow({ id: 'lead-open', name: 'Open Lead', status: 'NEW' }),
        freshRow({
          id: 'lead-won',
          name: 'Won Lead',
          status: 'WON',
        }),
      ],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).toContain('data-qa="leads-select-all"');
    expect(html).toContain('data-qa="leads-select-row"');
    // The WON row's checkbox is disabled - it can never be deleted.
    expect(html).toContain('Won Lead is WON and cannot be deleted');
  });

  it('gives a SALES_EXEC no selection column at all', () => {
    withRole('SALES_EXEC');
    mockedUseLeads.mockReturnValue({
      data: [freshRow({ status: 'NEW' })],
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadInboxPage />);
    expect(html).not.toContain('data-qa="leads-select-all"');
    expect(html).not.toContain('data-qa="leads-select-row"');
  });
});

// ── CSV transfer controls (2026-12-11) ─────────────────────────────────
// Import is offered to every role the API accepts rows from; Export carries the
// phone column, so it stays with the roles that may read it. The page must not
// draw a control the server would answer 403 for.
describe('LeadInboxPage - CSV controls', () => {
  function withRole(role: string) {
    mockedUseSessionUser.mockReturnValue({
      user: { id: 'u-1', role, email: 'a@x', teamId: null },
    } as never);
  }

  afterEach(() => {
    withRole('ADMIN');
  });

  function renderFor(role: string): string {
    withRole(role);
    mockedUseLeads.mockReturnValue({
      data: [freshRow({ status: 'NEW' })],
      isLoading: false,
      error: null,
    } as never);
    return renderToStaticMarkup(<LeadInboxPage />);
  }

  it('gives an ADMIN both Import and Export', () => {
    const html = renderFor('ADMIN');
    expect(html).toContain('Import CSV');
    expect(html).toContain('data-qa="leads-export-button"');
  });

  it('offers the sample before the import, because that is the order the screen asks for', () => {
    const html = renderFor('ADMIN');
    const sample = html.indexOf('Download sample');
    const importButton = html.indexOf('Import CSV');
    expect(sample).toBeGreaterThan(-1);
    expect(importButton).toBeGreaterThan(-1);
    expect(sample).toBeLessThan(importButton);
  });

  it('makes Name sortable, not just Last Activity', () => {
    const html = renderFor('ADMIN');
    expect(html).toContain('aria-label="Sort by Name"');
    expect(html).toContain('aria-label="Sort by Last Activity"');
  });

  it('shows when the lead was created, sortable from the server', () => {
    // Created and Last Activity are two different questions. Without the
    // column, a lead that arrived three days ago and was called a minute ago
    // reads as a brand-new lead, which is exactly the misreading the owner
    // reported (2026-12-14).
    const html = renderFor('ADMIN');
    expect(html).toContain('aria-label="Sort by Created"');
  });

  it('gives a TELECALLER Import but no Export', () => {
    const html = renderFor('TELECALLER');
    expect(html).toContain('Import CSV');
    expect(html).not.toContain('Export CSV');
  });

  it('gives a MARKETING_MANAGER Import but no Export', () => {
    const html = renderFor('MARKETING_MANAGER');
    expect(html).toContain('Import CSV');
    expect(html).not.toContain('Export CSV');
  });

  it('gives a CUSTOMER neither control', () => {
    const html = renderFor('CUSTOMER');
    expect(html).not.toContain('Import CSV');
    expect(html).not.toContain('Export CSV');
  });
});
