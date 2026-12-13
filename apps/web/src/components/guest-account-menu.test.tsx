// GuestAccountMenu - the account menu for surfaces with no app shell (404).
//
// protects= a signed-in visitor on the 404 can reach Sign out, and a guest sees
//           no account control at all (nothing to sign out of, no dead button);
// fails_when= the menu renders for a guest, the menu is missing for a session,
//           or the Sign out row does not call the sign-out action;
// no_claim= does not test the auth round trip. `useSignOut` is mocked; the real
//           one redirects and is covered by the auth suites.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  user: null as null | { name: string; email: string; role: string },
  isPending: false,
  signOut: vi.fn(),
}));

vi.mock('@/lib/session', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useSessionUser: () => ({ user: mocks.user, isPending: mocks.isPending }),
  };
});

vi.mock('@/lib/auth-actions', () => ({
  useSignOut: () => mocks.signOut,
}));

vi.mock('@/lib/tenant-context', () => ({
  useOrgSlug: () => 'demo',
  // PageHeader resolves the "Work" breadcrumb link from these (2026-12-13).
  useProjectSlug: () => null,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/demo/does-not-exist',
}));

import { GuestAccountMenu } from './guest-account-menu';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient();
  act(() => {
    root?.render(
      <QueryClientProvider client={qc}>
        <GuestAccountMenu />
      </QueryClientProvider>,
    );
  });
}

const byQa = (qa: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-qa="${qa}"]`);

beforeEach(() => {
  mocks.user = null;
  mocks.isPending = false;
  mocks.signOut.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  document.body.innerHTML = '';
});

describe('GuestAccountMenu', () => {
  it('renders nothing for a guest', () => {
    mount();
    expect(byQa('account-menu')).toBeNull();
    expect(document.body.textContent).not.toContain('Sign out');
  });

  it('renders nothing while the session is still resolving', () => {
    mocks.isPending = true;
    mount();
    expect(byQa('account-menu')).toBeNull();
  });

  it('offers the account menu to a signed-in visitor', () => {
    mocks.user = {
      name: 'Demo Engineer',
      email: 'engineer-demo@shadhilbuilders.in',
      role: 'ENGINEER',
    };
    mount();

    const trigger = byQa('account-menu');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Account menu for Demo Engineer');
  });

  it('protects= Sign out is reachable and calls the sign-out action', () => {
    mocks.user = {
      name: 'Demo Engineer',
      email: 'engineer-demo@shadhilbuilders.in',
      role: 'ENGINEER',
    };
    mount();

    act(() => byQa('account-menu')?.click());
    const signOutRow = byQa('account-menu-sign-out');
    expect(signOutRow).not.toBeNull();

    act(() => signOutRow?.click());
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });
});
