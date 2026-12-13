// T-ORG-TEAMS (2026-09-10) - org Teams list page.
//
// Pins the render branches in apps/web/src/app/(app)/teams/page.tsx:
//   1. session pending          → <Skeleton />
//   2. user not authorized (MANAGER / TELECALLER / SALES_EXEC) → "Not authorized"
//   3. useTeams isLoading       → <Skeleton variant="table" />
//   4. useTeams data set        → DataTable rows (team, manager, member count,
//      "Reports to" = the org OWNER, T-REPORTS-TO-OWNER 2026-10-06)
//   5. useTeams error           → inline retry branch
//   6. empty                    → "No teams yet."
//
// Page has a `mounted` gate (flips true only in useEffect), so MOUNT with
// createRoot + act (runs effects) - the same pattern as users/page.test.tsx.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  useSessionUser: vi.fn(),
  useTeams: vi.fn(),
  // T-TEAM-LEADS-CLOSED (2026-12-04): the page now also toggles a team's lead
  // switch, so the hook mock must expose the mutation.
  useUpdateTeam: vi.fn(),
  // The row is clickable (it opens the team). Held here so a test can prove the
  // lead switch does NOT go through it.
  push: vi.fn(),
}));

vi.mock('@/hooks/queries/teams', () => ({
  useTeams: mocks.useTeams,
  useUpdateTeam: mocks.useUpdateTeam,
}));

vi.mock('@/lib/session', () => ({
  useSessionUser: mocks.useSessionUser,
  isAdminLike: (role: string) => role === 'ADMIN' || role === 'OWNER',
}));

vi.mock('@/lib/tenant-context', () => ({
  useOrg: () => ({ id: 'org-ceid01', slug: 'shadhil-builders', name: 'Shadhil' }),
  useOrgSlug: () => 'shadhil-builders',
  useOrgId: () => 'org-ceid01',
  // PageHeader resolves the "Work" breadcrumb link from these (2026-12-13).
  useProjectSlug: () => null,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));

import TeamsPage from './page';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<TeamsPage />);
  });
}

async function unmount(): Promise<void> {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
}

afterEach(async () => {
  await unmount();
  mocks.useSessionUser.mockReset();
  mocks.useTeams.mockReset();
});

describe('TeamsPage - org teams list', () => {
  beforeEach(() => {
    // The lead switch's mutation: idle by default, so `isPending`/`variables`
    // are undefined and no row is disabled.
    mocks.useUpdateTeam.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      variables: undefined,
    });
  });

  it('session pending renders <Skeleton>', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: null,
      isPending: true,
      error: null,
    });
    mocks.useTeams.mockReturnValue({ data: [], isLoading: false });

    await mount();
    const html = container?.innerHTML ?? '';
    expect(html).toContain('data-slot="skeleton"');
  });

  it('MANAGER is NOT authorized (org teams is admin/owner only)', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-mgr', name: 'M', email: 'm@x', role: 'MANAGER', teamId: 't1' },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({ data: [], isLoading: false });

    await mount();
    const html = container?.innerHTML ?? '';
    expect(html).toContain('Not authorized');
    expect(html).toContain('Only admins can view the org teams');
  });

  it('loading renders a table Skeleton', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', name: 'Admin', email: 'a@x', role: 'ADMIN', teamId: null },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({ data: undefined, isLoading: true, error: null });

    await mount();
    const html = container?.innerHTML ?? '';
    expect(html).toContain('Deleting a team with members or an active manager is blocked');
    expect(html).toContain('data-slot="skeleton"');
  });

  it("shows each team's lead switch in the state the server sent", async () => {
    // T-TEAM-LEADS-CLOSED (2026-12-04): the switch is not decoration - a closed
    // team must be visibly off, or an admin cannot tell why leads stopped
    // arriving. It reads the SERVER's value (acceptsLeads), never local state, so
    // a failed PATCH leaves the row showing the truth.
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', role: 'ADMIN', name: 'Admin', email: 'a@x' },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({
      data: [
        {
          id: 't-on',
          name: 'Takes Work',
          defaultAssigneeId: null,
          memberCount: 2,
          managerId: null,
          managerName: null,
          autoAssignLeads: true,
          acceptsLeads: true,
          ownerName: 'Deepak Owner',
        },
        {
          id: 't-off',
          name: 'Closed Desk',
          defaultAssigneeId: null,
          memberCount: 0,
          managerId: null,
          managerName: null,
          autoAssignLeads: false,
          acceptsLeads: false,
          ownerName: 'Deepak Owner',
        },
      ],
      isLoading: false,
      error: null,
    });

    await mount();
    const on = container?.querySelector('[data-qa="team-accepts-leads-t-on"]');
    const off = container?.querySelector('[data-qa="team-accepts-leads-t-off"]');
    expect(on?.getAttribute('aria-checked')).toBe('true');
    expect(off?.getAttribute('aria-checked')).toBe('false');
    expect(on?.getAttribute('aria-label')).toBe('Assign leads to Takes Work');
  });

  it('names the switch for what it does, and a closed team reads "No leads" whatever its auto-assign says', async () => {
    // 2026-12-10: "Takes leads" read like a preference. It is the outer routing
    // gate - off means nothing routes here - so the header says "Receives
    // leads", and the badge for a closed team says "No leads" even when
    // auto-assign is switched on, because the gate wins on every path.
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', role: 'ADMIN', name: 'Admin', email: 'a@x' },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({
      data: [
        {
          id: 't-closed',
          name: 'Site Crew',
          defaultAssigneeId: null,
          memberCount: 3,
          managerId: null,
          managerName: null,
          autoAssignLeads: true,
          acceptsLeads: false,
          ownerName: 'Deepak Owner',
        },
      ],
      isLoading: false,
      error: null,
    });

    await mount();
    expect(container?.textContent).toContain('Receives leads');
    expect(container?.textContent).not.toContain('Takes leads');
    const badge = container?.querySelector('[data-qa="team-auto-assign-t-closed"]');
    expect(badge?.textContent?.trim()).toBe('No leads');
  });

  it('the lead switch does not navigate - clicking it (or its label) stays put', async () => {
    // Owner report, 2026-12-04: flipping the switch opened the team page, because
    // the whole row is a click target. The switch and the "On"/"Off" label belong
    // to the row's DATA, not to the row's navigation.
    const mutate = vi.fn();
    mocks.useUpdateTeam.mockReturnValue({ mutate, isPending: false, variables: undefined });
    mocks.push.mockClear();
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', role: 'ADMIN', name: 'Admin', email: 'a@x' },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({
      data: [
        {
          id: 't-1',
          name: 'Construction Desk',
          defaultAssigneeId: null,
          memberCount: 2,
          managerId: null,
          managerName: null,
          autoAssignLeads: false,
          acceptsLeads: false,
          ownerName: 'Deepak Owner',
        },
      ],
      isLoading: false,
      error: null,
    });

    await mount();
    const label = container?.querySelector('label[for="team-accepts-leads-switch-t-1"]');
    expect(label?.textContent).toBe('Off');
    await act(async () => {
      label?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(mocks.push).not.toHaveBeenCalled();

    const control = container?.querySelector('[data-qa="team-accepts-leads-t-1"]');
    await act(async () => {
      control?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('renders team rows (name, manager, member count)', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', name: 'Admin', email: 'a@x', role: 'ADMIN', teamId: null },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({
      data: [
        {
          id: 't-1',
          name: 'Construction Desk',
          defaultAssigneeId: null,
          memberCount: 4,
          managerId: 'mgr-1',
          managerName: 'Maya Rao',
          autoAssignLeads: true,
          ownerName: 'Deepak Owner',
        },
        {
          id: 't-2',
          name: 'Real Estate Desk',
          defaultAssigneeId: null,
          memberCount: 2,
          managerId: null,
          managerName: null,
          autoAssignLeads: false,
          ownerName: 'Deepak Owner',
        },
      ],
      isLoading: false,
      error: null,
    });

    await mount();
    const html = container?.innerHTML ?? '';
    expect(html).toContain('Construction Desk');
    expect(html).toContain('Maya Rao');
    expect(html).toContain('Real Estate Desk');
    expect(html).toContain('No manager assigned');
    // Links to the roster pages, prefixed with the active org slug.
    expect(html).toContain('data-qa="team-row-link-t-1"');
    expect(html).toContain('href="/shadhil-builders/admin/teams/t-1"');
    // T-AUTOASSIGN badge next to the team name (enabled vs disabled).
    expect(html).toContain('data-qa="team-auto-assign-t-1"');
    expect(html).toContain('Auto-assign');
    expect(html).toContain('data-qa="team-auto-assign-t-2"');
    expect(html).toContain('Manager first');
    // T-REPORTS-TO-OWNER: a led team shows the org owner's name; an unled
    // team shows "—" even though `ownerName` is populated, since there's
    // no manager on that team to report to the owner yet.
    expect(html).toContain('Deepak Owner');
    expect(html).toContain('—');
  });

  it('error surfaces inline', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', name: 'Admin', email: 'a@x', role: 'ADMIN', teamId: null },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('API 500'),
    });

    await mount();
    const html = container?.innerHTML ?? '';
    expect(html).toContain("Couldn't load teams.");
    expect(html).toContain('API 500');
  });

  it('empty state shows "No teams yet."', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', name: 'Admin', email: 'a@x', role: 'ADMIN', teamId: null },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({ data: [], isLoading: false, error: null });

    await mount();
    const html = container?.innerHTML ?? '';
    expect(html).toContain('No teams yet.');
  });

  it('renders the New team header action + a row actions menu per team (ADMIN/OWNER surface)', async () => {
    mocks.useSessionUser.mockReturnValue({
      user: { id: 'u-1', name: 'Admin', email: 'a@x', role: 'ADMIN', teamId: null },
      isPending: false,
      error: null,
    });
    mocks.useTeams.mockReturnValue({
      data: [
        {
          id: 't-1',
          name: 'Construction Desk',
          defaultAssigneeId: null,
          memberCount: 4,
          managerId: 'mgr-1',
          managerName: 'Maya Rao',
        },
      ],
      isLoading: false,
      error: null,
    });

    await mount();
    const html = container?.innerHTML ?? '';
    // Header action - the create dialog trigger.
    expect(html).toContain('New team');
    // Row actions menu (Edit / Reassign all members / Delete), same
    // ellipsis-trigger shape as ProjectRowActions/UserRowActions.
    expect(html).toContain('data-qa="team-row-actions"');
    expect(html).toContain('data-qa="data-table-row-actions-button"');
  });
});
