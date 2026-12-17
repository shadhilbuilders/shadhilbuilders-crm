// Lead Inbox - the created-date filter (2026-12-16).
//
// Three things must hold together, and each has failed somewhere before:
//
//   1. The URL form is a LOCAL DAY pair, and the request it produces is the
//      half-open instant window the API expects - `createdTo` on the NEXT
//      midnight, or the last day of the range silently loses its rows.
//   2. The trigger is fluid, not the library's 300px `min-w-75`. That width is
//      wider than a 320px phone's toolbar lane, so it would scroll the page
//      sideways.
//   3. Clear drops the date filter along with the search and the owner.
//
// Mounted with createRoot + act: this page gates on nothing, but the picker
// syncs its own state in an effect, and the query string is what we assert on.
// `window.matchMedia` comes from src/test/idb-setup.ts (jsdom has none).
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  leadFilters: [] as Array<Record<string, unknown> | undefined>,
  // Mutable so a test can arrive on a different URL (the quick-pick's label is
  // derived from the range, so "did it name the preset" needs a preset's days).
  params: 'from=2026-12-01&to=2026-12-07',
}));

// The operator arrived on a 1-7 Dec filter (the picker writes from/to as plain
// local days, never instants).
const PARAMS = 'from=2026-12-01&to=2026-12-07';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
  useSearchParams: () => new URLSearchParams(mocks.params),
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

vi.mock('@/hooks/queries/crm', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useLeads: (filter?: Record<string, unknown>) => {
      mocks.leadFilters.push(filter);
      return { data: [], isLoading: false, error: null, refetch: vi.fn() };
    },
    useLeadsEnvelope: () => ({ total: 0, overdueCount: 0, newTodayCount: 0 }),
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
  return { ...actual, toast: { success: vi.fn(), error: vi.fn() }, AlertDialog: () => null };
});

import LeadInboxPage from './page';
import { toDateParam } from '@/lib/lead-date-range';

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

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  mocks.leadFilters.length = 0;
  mocks.params = PARAMS;
  vi.clearAllMocks();
});

describe('Lead Inbox - created-date filter', () => {
  it('reads the local day pair off the URL and shows it on the trigger', async () => {
    const el = await mount();
    const trigger = el.querySelector<HTMLButtonElement>('[data-qa="date-range-picker-button"]');
    expect(trigger).not.toBeNull();
    // Same month and year, so the month name and year are said once: a tablet
    // lane is ~230px and the long form ellipsized inside it.
    expect(trigger?.textContent).toContain('Dec 01 - 07, 2026');
  });

  it('sends a half-open window: local midnight start, NEXT midnight end', async () => {
    await mount();
    const filter = mocks.leadFilters.find((f) => f?.['createdFrom'] !== undefined);
    expect(filter).toBeDefined();

    const from = new Date(String(filter?.['createdFrom']));
    const to = new Date(String(filter?.['createdTo']));
    // Local midnights, not UTC ones: in IST a UTC-based derivation is 5h30m off
    // and would exclude leads created between 00:00 and 05:30 on the first day.
    expect(from.getHours()).toBe(0);
    expect(from.getDate()).toBe(1);
    expect(to.getHours()).toBe(0);
    expect(to.getDate()).toBe(8);
    expect(to.getTime() - from.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('gives the trigger a fluid width instead of the library min-w-75', async () => {
    const el = await mount();
    const trigger = el.querySelector<HTMLButtonElement>('[data-qa="date-range-picker-button"]');
    const classes = trigger?.className.split(/\s+/) ?? [];
    // cn() keeps the LAST min-w-* class, so `min-w-0` surviving here is the
    // proof that the library's `min-w-75` was actually overridden.
    expect(classes).toContain('min-w-0');
    expect(classes).not.toContain('min-w-75');
    expect(classes).toContain('w-full');
  });

  it('Clear drops the date pair from the URL too', async () => {
    const el = await mount();
    const clear = el.querySelector<HTMLButtonElement>('[data-qa="leads-clear-filters"]');
    expect(clear).not.toBeNull();
    await act(async () => {
      clear?.click();
    });

    const finalUrl = String(mocks.replace.mock.calls.at(-1)?.[0]);
    expect(finalUrl).not.toContain('from=');
    expect(finalUrl).not.toContain('to=');
  });
});

/**
 * The calendar's month count is a MEDIA-QUERY decision, and it has to match the
 * library Calendar's own breakpoint: below `md` (768px) it stacks months into a
 * column (`months: flex-col md:flex-row`), so two months make a ~620px-tall
 * popover that anchors above a phone's viewport with the first month off-screen.
 * jsdom never resizes, so the stub decides the branch.
 */
function stubViewport(wide: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: wide && query.includes('min-width: 768px'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

async function openCalendarMonthCount(): Promise<number> {
  const el = await mount();
  const trigger = el.querySelector<HTMLButtonElement>('[data-qa="date-range-picker-button"]');
  await act(async () => {
    trigger?.click();
  });
  // The popover is a Base UI portal, so it lands on document.body, not in `el`.
  const popover = document.querySelector('[data-qa="date-range-picker-popover"]');
  if (popover === null) throw new Error('date-range popover did not render');
  return popover.querySelectorAll('[role="grid"]').length;
}

describe('Lead Inbox - date-range calendar month count', () => {
  it('opens ONE month below the calendar breakpoint', async () => {
    stubViewport(false);
    expect(await openCalendarMonthCount()).toBe(1);
  });

  it('opens TWO months from md (768px) up', async () => {
    stubViewport(true);
    expect(await openCalendarMonthCount()).toBe(2);
  });
});

describe('Lead Inbox - date filter popover (calendar + quick ranges)', () => {
  async function openPicker(): Promise<HTMLElement> {
    const el = await mount();
    const trigger = el.querySelector<HTMLButtonElement>('[data-qa="date-range-picker-button"]');
    await act(async () => {
      trigger?.click();
    });
    const popover = document.querySelector<HTMLElement>('[data-qa="date-range-picker-popover"]');
    if (popover === null) throw new Error('date-range popover did not render');
    return popover;
  }

  const presetLabels = (popover: HTMLElement): string[] =>
    [...popover.querySelectorAll('[data-qa="date-range-preset-item"]')].map(
      (node) => node.textContent?.trim() ?? '',
    );

  it('holds the calendar AND the quick ranges in one popover', async () => {
    const popover = await openPicker();
    expect(popover.querySelector('[data-qa="date-range-picker-calendar"]')).not.toBeNull();
    expect(presetLabels(popover)).toEqual([
      'Today',
      'Yesterday',
      'Last 7 days',
      'Last 14 days',
      'Last 30 days',
      'This week',
      'Last week',
      'This month',
      'Last month',
    ]);
  });

  it('gives the calendar a month AND a year dropdown, so a range years back is two picks', async () => {
    const popover = await openPicker();
    const monthSelect = popover.querySelector('select[aria-label="Choose the Month"]');
    const yearSelect = popover.querySelector('select[aria-label="Choose the Year"]');
    expect(monthSelect).not.toBeNull();
    expect(yearSelect).not.toBeNull();

    const years = [...(yearSelect?.querySelectorAll('option') ?? [])].map((o) => o.value);
    // Bounded, not open-ended: three years back through the current one.
    expect(years).toContain(String(new Date().getFullYear()));
    expect(years.length).toBeGreaterThan(1);
    expect(years.length).toBeLessThanOrEqual(6);
  });

  it('checks the quick range the current range IS, and only that one', async () => {
    // Last 7 days, the way the rail writes it: today-6..today, local days.
    const today = new Date();
    const start = new Date(today.getTime());
    start.setDate(start.getDate() - 6);
    mocks.params = `from=${toDateParam(start)}&to=${toDateParam(today)}`;

    const popover = await openPicker();
    const checked = [...popover.querySelectorAll('[data-active="true"]')].map((n) =>
      n.textContent?.trim(),
    );
    expect(checked).toEqual(['Last 7 days']);
  });

  it('checks nothing for a range that is not a quick pick', async () => {
    const popover = await openPicker(); // 1-7 Dec 2026, not one of them
    expect(popover.querySelectorAll('[data-active="true"]')).toHaveLength(0);
  });

  it('a quick-range click writes from/to as days and closes the popover', async () => {
    const popover = await openPicker();
    const item = [
      ...popover.querySelectorAll<HTMLElement>('[data-qa="date-range-preset-item"]'),
    ].find((node) => node.textContent?.trim() === 'Last 14 days');
    expect(item).toBeDefined();
    await act(async () => {
      item?.click();
    });

    const written = String(mocks.replace.mock.calls.at(-1)?.[0]);
    const today = new Date();
    const start = new Date(today.getTime());
    start.setDate(start.getDate() - 13);
    expect(written).toContain(`from=${toDateParam(start)}`);
    expect(written).toContain(`to=${toDateParam(today)}`);
    // The preset is a complete answer: the popover is gone.
    expect(document.querySelector('[data-qa="date-range-picker-popover"]')).toBeNull();
  });
});
