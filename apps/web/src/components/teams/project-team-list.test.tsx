// ProjectTeamList - T-TEAM-AUTHORITATIVE (2026-09-13, design doc UI3).
//
// Mount pattern mirrors admin/teams/[teamId]/page.test.tsx: createRoot +
// act + a real QueryClientProvider (some paalstack components call
// useQueryClient unconditionally), hooks mocked via vi.mock.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  useProjectTeams: vi.fn(),
  useLinkProjectTeam: vi.fn(),
  useUnlinkProjectTeam: vi.fn(),
  useTeams: vi.fn(),
}));

vi.mock('@/hooks/queries/project-teams', () => ({
  useProjectTeams: mocks.useProjectTeams,
  useLinkProjectTeam: mocks.useLinkProjectTeam,
  useUnlinkProjectTeam: mocks.useUnlinkProjectTeam,
}));

vi.mock('@/hooks/queries/teams', () => ({
  useTeams: mocks.useTeams,
}));

vi.mock('@/lib/tenant-context', () => ({
  useOrgSlug: () => 'shadhil-builders',
  // PageHeader resolves the "Work" breadcrumb link from these (2026-12-13).
  useProjectSlug: () => null,
}));

import { ProjectTeamList } from './project-team-list';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(props: {
  projectId?: string;
  projectName?: string;
  projectSlug?: string;
  canManage?: boolean;
}): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient();
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <ProjectTeamList
          projectId={props.projectId ?? 'proj-1'}
          projectName={props.projectName ?? 'Metro Heights'}
          projectSlug={props.projectSlug ?? 'metro-heights'}
          canManage={props.canManage ?? true}
        />
      </QueryClientProvider>,
    );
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

function baseMocks(): void {
  mocks.useTeams.mockReturnValue({ data: [] });
  mocks.useLinkProjectTeam.mockReturnValue({ mutate: vi.fn(), isPending: false });
  mocks.useUnlinkProjectTeam.mockReturnValue({ mutate: vi.fn(), isPending: false });
}

afterEach(async () => {
  await unmount();
  vi.clearAllMocks();
});

describe('ProjectTeamList', () => {
  it('renders a loading skeleton while the query is pending', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({ isLoading: true, error: null, data: undefined });
    await mount({});
    expect(container?.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
  });

  it('renders the warm empty state when no teams are linked', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: { projectId: 'proj-1', teams: [] },
    });
    await mount({});
    expect(document.body.textContent).toContain('No teams work on this project yet');
    expect(document.body.textContent).toContain(
      'Link a team so its members and manager get project access.',
    );
  });

  it('the empty state read-only copy differs for non-admin viewers', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: { projectId: 'proj-1', teams: [] },
    });
    await mount({ canManage: false });
    // 2026-12-10 (T-STAFF-SCOPE): a non-admin only ever sees their own teams,
    // so an empty list means "none of YOUR teams is linked", not "this project
    // has no teams".
    expect(document.body.textContent).toContain(
      'None of your teams is linked to this project yet. Ask an admin to link it.',
    );
  });

  it('hides the Link team button for non-admin viewers', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: { projectId: 'proj-1', teams: [] },
    });
    await mount({ canManage: false });
    expect(container?.querySelector('[data-qa="project-team-link-button"]')).toBeNull();
  });

  it('shows an error alert with retry on query failure', async () => {
    baseMocks();
    const refetch = vi.fn();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: new Error('network down'),
      data: undefined,
      refetch,
    });
    await mount({});
    expect(document.body.textContent).toContain("Couldn't load linked teams.");
    expect(document.body.textContent).toContain('network down');
  });

  it('one linked team auto-expands and pins the manager first with a badge', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: {
        projectId: 'proj-1',
        teams: [
          {
            teamId: 'team-a',
            teamName: 'Metro Sales',
            manager: { id: 'mgr-a', name: 'Meera' },
            memberCount: 2,
            leadCount: 0,
            canUnlink: true,
            members: [
              {
                userId: 'tc-1',
                name: 'Priya',
                email: 'priya@x.in',
                role: 'TELECALLER',
                assignedAt: new Date().toISOString(),
                isManagerSlot: false,
              },
              {
                userId: 'mgr-a',
                name: 'Meera',
                email: 'meera@x.in',
                role: 'MANAGER',
                assignedAt: new Date(0).toISOString(),
                isManagerSlot: true,
              },
            ],
          },
        ],
      },
    });
    await mount({});
    expect(document.body.textContent).toContain('1 linked team');
    expect(document.body.textContent).toContain('Metro Sales');
    expect(document.body.textContent).toContain('Meera · 2 members · 0 leads');
    // Auto-expanded (single linked team) - both members visible without a click.
    expect(document.body.textContent).toContain('Priya');
    // Manager badge present.
    expect(container?.querySelector('[data-qa="project-team-manager-badge-mgr-a"]')).not.toBeNull();
  });

  it('multiple linked teams start collapsed', async () => {
    baseMocks();
    const team = (id: string, name: string) => ({
      teamId: id,
      teamName: name,
      manager: null,
      memberCount: 1,
      leadCount: 0,
      canUnlink: true,
      members: [
        {
          userId: `user-${id}`,
          teamId: id,
          name: `Member of ${name}`,
          email: 'x@x.in',
          role: 'TELECALLER',
          assignedAt: new Date().toISOString(),
          isManagerSlot: false,
        },
      ],
    });
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: {
        projectId: 'proj-1',
        teams: [team('team-a', 'Metro Sales'), team('team-b', 'Closing Desk')],
      },
    });
    await mount({});
    expect(document.body.textContent).toContain('2 linked teams');
    // Neither team's members render until expanded.
    expect(document.body.textContent).not.toContain('Member of Metro Sales');
    expect(document.body.textContent).not.toContain('Member of Closing Desk');
  });

  it('a manager-only team (no ordinary members yet) shows "No members yet" when expanded (design doc partial/stale row)', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: {
        projectId: 'proj-1',
        teams: [
          {
            teamId: 'team-a',
            teamName: 'Weekend Enquiries',
            manager: { id: 'mgr-a', name: 'Priya' },
            memberCount: 0,
            leadCount: 0,
            canUnlink: true,
            members: [],
          },
        ],
      },
    });
    await mount({});
    // Single linked team auto-expands.
    expect(document.body.textContent).toContain('No members yet.');
  });

  it('a team with assigned leads shows the "Blocked" unlink reason and disables the action (PROJECT_TEAM_HAS_LEADS)', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: {
        projectId: 'proj-1',
        teams: [
          {
            teamId: 'team-a',
            teamName: 'Metro Sales',
            manager: { id: 'mgr-a', name: 'Meera' },
            memberCount: 1,
            leadCount: 18,
            canUnlink: false,
            members: [],
          },
        ],
      },
    });
    await mount({});
    // Open the actions dropdown to reveal the unlink menu item's label.
    const trigger = container?.querySelector('[data-qa="project-team-actions-team-a"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      (trigger as HTMLButtonElement).click();
    });
    expect(document.body.textContent).toContain('Blocked: 18 leads assigned here');
    const unlinkItem = document.querySelector('[data-qa="project-team-unlink-team-a"]');
    expect(unlinkItem?.getAttribute('aria-disabled')).toBe('true');
    // Blocked rows link to the filtered Leads view (design doc).
    expect(document.querySelector('[data-qa="project-team-view-leads-team-a"]')).not.toBeNull();
  });

  it('canManage=false never renders the actions menu (design doc: Owner/Admin-only link/unlink)', async () => {
    baseMocks();
    mocks.useProjectTeams.mockReturnValue({
      isLoading: false,
      error: null,
      data: {
        projectId: 'proj-1',
        teams: [
          {
            teamId: 'team-a',
            teamName: 'Metro Sales',
            manager: { id: 'mgr-a', name: 'Meera' },
            memberCount: 1,
            leadCount: 0,
            canUnlink: true,
            members: [],
          },
        ],
      },
    });
    await mount({ canManage: false });
    expect(container?.querySelector('[data-qa="project-team-actions-team-a"]')).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Photo-lead switch visibility (2026-11-07).
//
// The switch used to render only on ENGINEER rows while the endpoint and the
// RLS policy accepted ANY staffed member. The seeded demo data grants
// PHOTO_LEAD to a MANAGER, whose row therefore showed no switch - so that
// grant could not be revoked from the UI at all. The switch now follows the
// endpoint's authority; these pin that it appears for every member row an
// admin can see and for nobody else.
// ────────────────────────────────────────────────────────────────────────────

function rosterWith(
  members: Array<{
    userId: string;
    name: string;
    role: string;
    photoLead: boolean;
    isManagerSlot?: boolean;
  }>,
) {
  baseMocks();
  mocks.useProjectTeams.mockReturnValue({
    isLoading: false,
    error: null,
    data: {
      projectId: 'proj-1',
      teams: [
        {
          teamId: 'team-a',
          teamName: 'Metro Sales',
          manager: { id: 'mgr-a', name: 'Meera' },
          memberCount: members.length,
          leadCount: 0,
          canUnlink: true,
          members: members.map((m) => ({
            teamId: 'team-a',
            email: `${m.userId}@x.in`,
            assignedAt: new Date().toISOString(),
            isManagerSlot: m.isManagerSlot ?? false,
            ...m,
          })),
        },
      ],
    },
  });
}

describe('ProjectTeamList - photo-lead switch visibility', () => {
  it('protects= a MANAGER row shows the switch (the seeded Metro Heights grant is revocable)', async () => {
    rosterWith([
      { userId: 'eng-1', name: 'Ravi', role: 'ENGINEER', photoLead: false },
      { userId: 'mgr-b', name: 'Suresh', role: 'MANAGER', photoLead: true },
    ]);
    await mount({ canManage: true });

    expect(container?.querySelector('[data-qa="photo-lead-toggle-eng-1"]')).not.toBeNull();
    expect(container?.querySelector('[data-qa="photo-lead-toggle-mgr-b"]')).not.toBeNull();
  });

  it('fails_when= a grant exists but its row renders no switch (the one-way door)', async () => {
    rosterWith([{ userId: 'mgr-b', name: 'Suresh', role: 'MANAGER', photoLead: true }]);
    await mount({ canManage: true });

    const toggle = container?.querySelector('[data-qa="photo-lead-toggle-mgr-b"]');
    expect(toggle).not.toBeNull();
    // The switch must reflect the server truth, or revoke is impossible:
    // a hardwired unchecked switch sends photoLead:true on every click.
    const checkbox = toggle?.querySelector('[role="switch"]');
    expect(checkbox?.getAttribute('aria-checked')).toBe('true');
  });

  it('protects= the switch renders only for the site roles; fails_when= it offers a flag with no surface (2026-11-29)', async () => {
    rosterWith([
      { userId: 'eng-1', name: 'Ravi', role: 'ENGINEER', photoLead: false },
      { userId: 'mgr-b', name: 'Suresh', role: 'MANAGER', photoLead: false },
      { userId: 'tc-1', name: 'Priya', role: 'TELECALLER', photoLead: false },
      { userId: 'se-1', name: 'Anil', role: 'SALES_EXEC', photoLead: false },
    ]);
    await mount({ canManage: true });

    for (const id of ['eng-1', 'mgr-b']) {
      expect(container?.querySelector(`[data-qa="photo-lead-toggle-${id}"]`)).not.toBeNull();
    }
    // A telecaller or sales exec has no Site updates page: the grant used to
    // succeed and toast a success for authority nothing could exercise.
    for (const id of ['tc-1', 'se-1']) {
      expect(container?.querySelector(`[data-qa="photo-lead-toggle-${id}"]`)).toBeNull();
    }
  });

  it('fails_when= a non-admin sees the switch (canManage=false renders none)', async () => {
    rosterWith([
      { userId: 'eng-1', name: 'Ravi', role: 'ENGINEER', photoLead: false },
      { userId: 'mgr-b', name: 'Suresh', role: 'MANAGER', photoLead: true },
    ]);
    await mount({ canManage: false });

    expect(container?.querySelector('[data-qa^="photo-lead-toggle-"]')).toBeNull();
  });
});
