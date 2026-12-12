'use client';

// Reads for the telephony slice. Kept in its own module instead of crm.ts
// because calls are a different resource with a different cache key: a call
// status changes on the webhook's schedule, not the lead's.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CallDto, SoftphoneSessionState } from '@shadhil/api-types';

import { api } from '@/apis/client';

/**
 * Every call logged against one lead, newest first.
 *
 * `enabled` is false for an empty id so the query does not fire a request that
 * can only 404 on the way to a lead page that is still loading.
 */
export function useLeadCalls(leadId: string | null) {
  return useQuery({
    queryKey: ['leads', leadId, 'calls'] as const,
    enabled: leadId !== null && leadId.length > 0,
    queryFn: ({ signal }) =>
      api<CallDto[]>(`/telephony/leads/${leadId as string}/calls`, { signal }),
    // A call in progress flips state on webhook delivery; 10s keeps the row
    // honest without polling hard enough to matter on a shared line.
    staleTime: 10_000,
  });
}

/**
 * Place one call to a lead (POST /api/telephony/calls).
 *
 * The server owns every rule here: which number it dials from, whether the org
 * has telephony switched on, whether the caller has a FreJun agent id. The
 * button therefore never pre-checks any of that client-side; it presses, and a
 * refusal comes back as a coded ApiError whose message is shown verbatim. A
 * duplicate copy of those rules in the browser is a second source of truth that
 * drifts the moment the backend changes.
 *
 * On success the lead's call list is refetched rather than patched: the row the
 * server created already carries the right status, and a call in progress flips
 * state on the webhook's schedule anyway.
 */
export function useStartCall() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (leadId: string) =>
      api<CallDto>('/telephony/calls', { method: 'POST', json: { leadId } }),
    onSuccess: (call) => {
      void queryClient.invalidateQueries({ queryKey: ['leads', call.leadId, 'calls'] });
    },
  });
}

/**
 * What to say when the dialer refuses.
 *
 * The codes match the service's ConflictException set; anything else (a 401, a
 * network failure, a 500) falls through to the server's own message, which is
 * already written for a person. Kept next to the hook so a new refusal code
 * lands in one place rather than in each call site's catch block.
 */
export function callRefusalMessage(code: string | null, fallback: string): string {
  switch (code) {
    case 'TELEPHONY_NOT_CONFIGURED':
      return 'Telephony is not set up for this office yet. Ask an admin to add the number.';
    case 'AGENT_NOT_PROVISIONED':
      return 'Your account has no phone identity yet. Ask an admin to add your FreJun agent id.';
    case 'LEAD_HAS_NO_PHONE':
      return 'This lead has no phone number to call.';
    case 'NOT_YOUR_LEAD':
      return 'This lead belongs to someone else. Ask a manager to reassign it first.';
    case 'FREJUN_RECONNECT_REQUIRED':
      return 'Reconnect FreJun to restore the softphone.';
    default:
      return fallback;
  }
}

/**
 * The softphone's authorization: a short-lived FreJun access token plus the
 * account email the widget asks for. The refresh token never reaches the
 * browser, which is the whole reason this is a server route.
 *
 * `retry: false` matters: a 409 here means "not connected", and retrying it just
 * delays the dock telling the telecaller what to do.
 */
export function useSoftphoneSession(enabled: boolean) {
  return useQuery({
    queryKey: ['telephony', 'softphone-session'] as const,
    enabled,
    retry: false,
    // The token is good for about an hour; asking again on every navigation
    // would be a request per page view for nothing.
    staleTime: 5 * 60_000,
    refetchInterval: (query) => {
      const data = query.state.data as SoftphoneSessionState | undefined;
      if (data === undefined || !data.connected) return false;
      // Refresh shortly before it dies so a call never starts on a dead token.
      const msLeft = new Date(data.expiresAt).getTime() - Date.now();
      return Math.max(60_000, msLeft - 2 * 60_000);
    },
    queryFn: ({ signal }) => api<SoftphoneSessionState>('/telephony/softphone-session', { signal }),
  });
}

/** Consent URL for the FreJun window. Fetched on demand, never prefetched. */
export function useFreJunAuthorizeUrl() {
  return useMutation({
    mutationFn: () => api<{ url: string; state: string }>('/telephony/frejun/authorize-url'),
  });
}

/** Store the grant after consent. `code` and `email` come back from FreJun. */
export function useConnectFreJun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { code: string; email: string }) =>
      api<{ frejunEmail: string; expiresAt: string }>('/telephony/frejun/connect', {
        method: 'POST',
        json: body,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telephony', 'softphone-session'] });
    },
  });
}

/** Forget the grant. The dock goes back to "connect to call". */
export function useDisconnectFreJun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: true }>('/telephony/frejun/connection', { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telephony', 'softphone-session'] });
    },
  });
}
