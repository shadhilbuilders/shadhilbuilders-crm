// The dock's visibility gate, at the provider (2026-12-14).
//
// Owner: "don't open softphone-dock section when telephony calls off by admin,
// only show the toast message". The refusal toast belongs to the call site; the
// provider's job is to not open the strip for it. Before this, pressing Call in a
// switched-off office opened a dock that said "connect FreJun" and stayed there,
// offering a button that could not fix anything.
//
// Value: protects=the dock stays shut when the office has calling switched off,
// and still opens for a connected user; fails_when=the CALLS_DISABLED reason is
// treated like a missing grant, or the gate swallows every outgoing call;
// why_new=the provider had no test, and this is the branch the owner reported;
// seam=none; no_claim=vendor postMessage handling and real audio.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SoftphoneSessionState } from '@shadhil/api-types';

const sessionState = vi.fn<() => SoftphoneSessionState>();
const connectStart = vi.fn();

vi.mock('@/hooks/queries/telephony', () => ({
  useSoftphoneSession: () => ({ data: sessionState() }),
  useTelephonyDuty: () => ({ data: undefined }),
  telephonySeatKey: ['telephony', 'seat'],
}));

vi.mock('./use-frejun-connect', () => ({
  useFreJunConnect: () => ({ start: connectStart, busy: false }),
}));

import { SoftphoneProvider, useSoftphone } from './softphone-provider';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function PressCall(): null {
  const softphone = useSoftphone();
  (globalThis as { pressCall?: () => void }).pressCall = () =>
    softphone.showOutgoing({ name: 'Demo Amit', number: '+91 94454 50410' });
  return null;
}

async function mount(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <SoftphoneProvider>
          <PressCall />
        </SoftphoneProvider>
      </QueryClientProvider>,
    );
  });
}

function dockClass(): string {
  return container?.querySelector('[data-qa="softphone-dock"]')?.className ?? 'MISSING';
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

describe('SoftphoneProvider — calling switched off by an admin', () => {
  it('leaves the dock closed when the office has calling disabled', async () => {
    sessionState.mockReturnValue({
      connected: false,
      reason: 'CALLS_DISABLED',
      message: 'Calling is switched off for this office. An admin turns it on in Settings.',
    });
    await mount();

    await act(async () => {
      (globalThis as { pressCall?: () => void }).pressCall?.();
    });

    // The strip is mounted for the iframe's sake, so "closed" is the hidden
    // class — not absence. Nothing about the click may reveal it.
    expect(dockClass()).toContain('hidden');
    expect(container?.textContent ?? '').not.toContain('Demo Amit');
  });

  it('still opens the dock for a connected user, so the gate is specific', async () => {
    sessionState.mockReturnValue({
      connected: true,
      accessToken: 'token',
      frejunEmail: 'contact@shadhilbuilders.in',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      virtualNumber: '+918****5049',
    } as SoftphoneSessionState);
    await mount();

    await act(async () => {
      (globalThis as { pressCall?: () => void }).pressCall?.();
    });

    expect(dockClass()).not.toContain('hidden');
    expect(container?.textContent ?? '').toContain('Demo Amit');
  });
});
