// TeamFormBody - T-AUTOASSIGN (2026-09-17) + the 2026-12-10 honesty pass.
//
// The auto-assign switch used to be settable on a team that does not receive
// leads. The routing gate wins on every path, so that setting could never take
// effect - a silent lie in a form. Pins:
//   1. a receiving team        -> the switch is enabled, no explanation
//   2. a closed team           -> the switch is disabled, and says why
//   3. create mode             -> enabled (a new team starts open)
//
// Mount with createRoot + act: the body runs useForm + two query hooks.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  useCreateTeam: vi.fn(() => ({ mutate: vi.fn(), isPending: false, error: null })),
  useUpdateTeam: vi.fn(() => ({ mutate: vi.fn(), isPending: false, error: null })),
  useUsers: vi.fn(() => ({ data: { rows: [] }, isLoading: false })),
}));

vi.mock('@/hooks/queries/teams', () => ({
  useCreateTeam: mocks.useCreateTeam,
  useUpdateTeam: mocks.useUpdateTeam,
}));

vi.mock('@/hooks/queries/users', () => ({
  useUsers: mocks.useUsers,
}));

import { TeamFormBody } from './team-form-bodies';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// Base UI's Switch (inside @paalstack/react-ui) marks disabled state with
// aria-disabled / data-disabled, not the native attribute - and those are the
// two things assistive tech and the library's own styles read. Assert those.
const isDisabled = (el: Element | null): boolean =>
  el !== null && (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled'));

const teamOf = (acceptsLeads: boolean) => ({
  id: 'team-a',
  name: 'Site Crew',
  defaultAssigneeId: null,
  memberCount: 0,
  managerId: null,
  managerName: null,
  autoAssignLeads: false,
  acceptsLeads,
});

async function mount(props: Parameters<typeof TeamFormBody>[0]): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<TeamFormBody {...props} />);
  });
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
});

describe('TeamFormBody - auto-assign switch vs the routing gate', () => {
  it('leaves the switch enabled for a team that receives leads', async () => {
    await mount({ mode: 'edit', team: teamOf(true), onDone: vi.fn() });
    const toggle = document.querySelector(
      '[aria-label="Auto-assign new leads to the least-loaded telecaller"]',
    );
    expect(toggle).not.toBeNull();
    expect(isDisabled(toggle)).toBe(false);
    expect(document.body.textContent).not.toContain('This team does not receive leads');
  });

  it('disables the switch for a closed team and says why', async () => {
    await mount({ mode: 'edit', team: teamOf(false), onDone: vi.fn() });
    const toggle = document.querySelector(
      '[aria-label="Auto-assign new leads to the least-loaded telecaller"]',
    );
    expect(toggle).not.toBeNull();
    expect(isDisabled(toggle)).toBe(true);
    // The explanation, not just a dead control.
    expect(document.body.textContent).toContain('This team does not receive leads');
  });

  it('starts enabled when creating a team', async () => {
    await mount({ mode: 'create', team: undefined, onDone: vi.fn() });
    const toggle = document.querySelector(
      '[aria-label="Auto-assign new leads to the least-loaded telecaller"]',
    );
    expect(isDisabled(toggle)).toBe(false);
  });
});
