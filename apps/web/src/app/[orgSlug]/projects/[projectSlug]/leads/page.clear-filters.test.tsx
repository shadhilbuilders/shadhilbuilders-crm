// Lead Inbox - Clear must empty the URL, not just the boxes.
//
// Clear called three appliers in sequence and the last one won: the owner
// applier rebuilt the query from `serverSearch`, which still held the search
// being cleared, so `q` went straight back into the address bar. The filter row
// looked empty while the URL still described a filtered list, and the next
// reload or back-navigation restored the search the operator had just dropped.
//
// Mounted with createRoot + act because this is a click sequence, not markup:
// renderToStaticMarkup cannot press a button.
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
  // The operator arrived on a filtered list: one search term, one owner.
  useSearchParams: () => new URLSearchParams('q=demo&ownerId=cmume5u5a0000nhu8et1v5qq8'),
}));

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
  status: 'CONTACTED',
  source: 'WEBSITE',
  ownerName: 'Admin',
  createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
  updatedAt: new Date().toISOString(),
};

vi.mock('@/hooks/queries/crm', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useLeads: () => ({ data: [LEAD_ROW], isLoading: false, error: null, refetch: vi.fn() }),
    useLeadsEnvelope: () => ({ total: 1, overdueCount: 0, newTodayCount: 0 }),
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

async function mount(): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<LeadInboxPage />);
  });
  return container;
}

async function click(el: HTMLDivElement, selector: string): Promise<void> {
  const button = el.querySelector<HTMLButtonElement>(selector);
  if (button === null) throw new Error(`missing element: ${selector}`);
  await act(async () => {
    button.click();
  });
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

describe('Lead Inbox - Clear filters', () => {
  it('drops the search and the owner from the URL, in one write', async () => {
    const el = await mount();
    await click(el, '[data-qa="leads-clear-filters"]');

    // One write, not three: each applier used to rewrite the whole query, so the
    // last one silently restored the term the others had just removed.
    expect(mocks.replace).toHaveBeenCalledTimes(1);
    // The decisive check is the FINAL url - that is the one the browser keeps.
    // The old code wrote '?' first and then '?q=demo', so the search survived.
    const finalUrl = String(mocks.replace.mock.calls.at(-1)?.[0]);
    expect(finalUrl).not.toContain('q=');
    expect(finalUrl).not.toContain('ownerId=');
  });

  it('empties the search box itself, not just the URL', async () => {
    const el = await mount();
    const input = el.querySelector<HTMLInputElement>('[data-qa="leads-search"]');
    expect(input?.value).toBe('demo');

    await click(el, '[data-qa="leads-clear-filters"]');

    expect(el.querySelector<HTMLInputElement>('[data-qa="leads-search"]')?.value).toBe('');
  });

  it('hides itself once there is nothing left to clear', async () => {
    const el = await mount();
    expect(el.querySelector('[data-qa="leads-clear-filters"]')).not.toBeNull();

    await click(el, '[data-qa="leads-clear-filters"]');

    expect(el.querySelector('[data-qa="leads-clear-filters"]')).toBeNull();
  });
});
