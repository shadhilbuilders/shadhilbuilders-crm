'use client';

// Reads for the telephony slice. Kept in its own module instead of crm.ts
// because calls are a different resource with a different cache key: a call
// status changes on the webhook's schedule, not the lead's.

import { useQuery } from '@tanstack/react-query';
import type { CallDto } from '@shadhil/api-types';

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
