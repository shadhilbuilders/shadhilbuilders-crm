// The queue round trip (owner, 2026-12-18): open a lead from a filtered list,
// come back, and the list is still filtered - the STATUS included.
//
// Two halves, and the status filter was the hole in both:
//   1. Arriving on ?state=… must actually filter. The status lived in `useState`
//      only, so this URL could not exist before.
//   2. Picking a status must put it in the URL, because the lead page hands that
//      query back to the list on the way home (crumb + post-delete redirect).
//
// Mounted with createRoot + act: this is a click sequence, not markup.
// `window.matchMedia` comes from src/test/idb-setup.ts (jsdom has none).
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  // Every filter object the page handed the list hook, newest last.
  filters: [] as Array<Record<string, unknown> | undefined>,
  // Mutable: one test arrives on a filtered queue, another on a plain one.
  params: '',
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
  useSearchParams: () => new URLSearchParams(mocks.params),
}));

// `next/link` renders real anchors in the other suites too; keeping it here is
// what lets a test read the href a lead name carries.
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('@/lib/tenant-context', () => ({
  useOrg: () => ({ id: 'org-1', slug: 'org-1', name: 'Org 1' }),
  useProject: () => ({ id: 'proj-1', slug: 'proj-1', name: 'Proj 1' }),
  useOrgId: () => 'org-1',
  useProjectId: () => 'proj-1',
  useOrgSlug: () => 'org-1',
  useProjectSlug: () => 'proj-1',
}));

vi.mock('@/lib/session', () => ({
  useSessionUser: () => ({
    user: { id: 'u-1', role: 'ADMIN', email: 'a@x', teamId: null },
    isPending: false,
  }),
  canDeleteLeads: () => true,
  canReassign: () => true,
  canImportLeads: () => true,
  canExportLeads: () => true,
  isAdminLike: () => true,
}));

vi.mock('@/hooks/queries/project-teams', () => ({
  useProjectTeams: () => ({ data: { teams: [] }, isLoading: false, error: null }),
}));

const LEAD_ROW = {
  id: 'lead-1',
  name: 'Priya Sharma',
  phone: '9876543210',
  status: 'NEW',
  source: 'WEBSITE',
  ownerName: 'Admin',
  createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  updatedAt: new Date().toISOString(),
};

vi.mock('@/hooks/queries/crm', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useLeads: (filter?: Record<string, unknown>) => {
      mocks.filters.push(filter);
      return { data: [LEAD_ROW], isLoading: false, error: null, refetch: vi.fn() };
    },
    useLeadsEnvelope: () => ({ total: 40, overdueCount: 0, newTodayCount: 0 }),
    useLeadFacets: () => null,
    useDeleteLead: () => ({ mutate: vi.fn(), isPending: false }),
    useUpdateLead: () => ({ mutate: vi.fn(), isPending: false }),
    useBulkDeleteLeads: () => ({ mutate: vi.fn(), isPending: false }),
    useImportLeads: () => ({ mutate: vi.fn(), isPending: false }),
    useExportLeadsCsv: () => ({ mutate: vi.fn(), isPending: false }),
  };
});

vi.mock('@/components/leads/LeadReassignDialog', () => ({
  LeadReassignDialog: () => null,
}));

vi.mock('@paalstack/react-ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  function DataTableRowActions(props: {
    actionItems: { label: string; value: string; onClick: () => void }[];
  }): ReactNode {
    return (
      <div>
        {props.actionItems.map((item) => (
          <button key={item.value} type="button" onClick={item.onClick}>
            {item.label}
          </button>
        ))}
      </div>
    );
  }

  return {
    ...actual,
    toast: { success: vi.fn(), error: vi.fn() },
    DataTableRowActions,
    AlertDialog: () => null,
  };
});

import LeadInboxPage from './page';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(params: string): Promise<HTMLDivElement> {
  mocks.params = params;
  mocks.filters = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<LeadInboxPage />);
  });
  return container;
}

/** The filter object the page last handed to the list query. */
function lastFilter(): Record<string, unknown> {
  const filter = mocks.filters.at(-1);
  if (filter === undefined) throw new Error('useLeads was never called');
  return filter;
}

function lastUrl(): string {
  return String(mocks.replace.mock.calls.at(-1)?.[0] ?? '');
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

describe('Lead Inbox - the queue a lead was opened from', () => {
  it('filters the list from the URL, status and page included', async () => {
    await mount('state=NEW,CONTACTED&ownerId=cmu-1&q=pri&page=2');

    const filter = lastFilter();
    // The status used to be the one filter the URL never carried, so a return
    // trip always restored the search, owner and dates but not this.
    expect(filter.state).toEqual(['NEW', 'CONTACTED']);
    expect(filter.ownerId).toEqual(['cmu-1']);
    expect(filter.search).toBe('pri');
    // page 2 at the default 10 a page: the operator's position, not page 1.
    expect(filter.limit).toBe(10);
    expect(filter.offset).toBe(10);
  });

  it('carries the whole queue on every lead link, so the crumb can bring it back', async () => {
    const el = await mount('state=NEW&ownerId=cmu-1&page=2');

    // The name cell is the link a middle-click or cmd-click follows; the row
    // click and the row menu's View use the same href.
    const href = el
      .querySelector<HTMLAnchorElement>('a[href*="/leads/lead-1"]')
      ?.getAttribute('href');
    expect(href).toBe('/org-1/projects/proj-1/leads/lead-1?state=NEW&ownerId=cmu-1&page=2');
  });

  it('writes the picked status into the URL, and drops the old page with it', async () => {
    const el = await mount('page=2');

    // The combobox renders its chip input, not a trigger button, so it opens
    // from the keyboard (the same way NoteDialog's chips combobox is driven).
    const input = el.querySelector<HTMLInputElement>('input[placeholder="Filter by status"]');
    expect(input).not.toBeNull();
    await act(async () => {
      input?.focus();
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });

    const option = Array.from(document.querySelectorAll('[role="option"]')).find((node) =>
      (node.textContent ?? '').startsWith('New'),
    );
    expect(option).toBeDefined();
    await act(async () => {
      (option as HTMLElement).click();
    });

    const url = lastUrl();
    expect(url).toContain('state=NEW');
    // A new filter starts at page 1: page 2 of the old result set is not where
    // the filtered list begins.
    expect(url).not.toContain('page=');
  });
});
