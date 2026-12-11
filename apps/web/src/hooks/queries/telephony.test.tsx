// The dialer's client contract (2026-12-11).
//
// `useStartCall` is the only thing between the Call button and the backend, so
// what it sends is worth pinning: the path, the verb and the body. A refactor
// that renames the field or drops the provider prefix would otherwise only show
// up as a 404 in production.
//
// apps/web has no @testing-library/react (see the paalstack-react-ui skill), so
// the hook is mounted with raw react-dom and the fetch is a spy - the same
// pattern use-nav-sync.test.tsx uses.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { callRefusalMessage, useStartCall } from './telephony';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Mutation = ReturnType<typeof useStartCall>;

describe('callRefusalMessage', () => {
  it('explains each coded refusal in words a telecaller can act on', () => {
    expect(callRefusalMessage('TELEPHONY_NOT_CONFIGURED', 'fallback')).toContain('admin');
    expect(callRefusalMessage('AGENT_NOT_PROVISIONED', 'fallback')).toContain('agent id');
    expect(callRefusalMessage('LEAD_HAS_NO_PHONE', 'fallback')).toContain('no phone number');
    expect(callRefusalMessage('NOT_YOUR_LEAD', 'fallback')).toContain('reassign');
  });

  it('falls back to the server message for anything unforeseen', () => {
    expect(callRefusalMessage(null, 'Network request failed')).toBe('Network request failed');
    expect(callRefusalMessage('SOMETHING_NEW', 'Conflict')).toBe('Conflict');
  });
});

describe('useStartCall', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let mutation: Mutation | null = null;
  const fetchSpy = vi.fn();

  function Harness() {
    mutation = useStartCall();
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal('fetch', fetchSpy);
    fetchSpy.mockReset();
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ id: 'call_1', leadId: 'lead_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(QueryClientProvider, { client }, createElement(Harness, null)));
    });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    mutation = null;
    vi.unstubAllGlobals();
  });

  it('posts the lead id to the BFF telephony route', async () => {
    await act(async () => {
      mutation?.mutate('lead_1');
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/bff/telephony/calls');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ leadId: 'lead_1' });
  });
});
