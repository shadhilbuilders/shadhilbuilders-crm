// Dashboard stats hook - one aggregate endpoint for the project work dashboard.
//
// GET /api/dashboard/stats?projectId=<cuid2> returns all KPI + chart data in a
// single role-scoped query. The hook keys on projectId so switching projects
// refetches (react-query handles the cache invalidation).
//
// Data-confidence honesty (autoplan 2026-09-08, CEO F3): metrics that depend on
// data the team may not produce yet return null/0 HONESTLY - never a fabricated
// number. avgTimeToFirstTouch is null (KPI shows "-"), noShowRate is 0 with a
// "no outcome data yet" sub-label.
import { keepPreviousData, useQuery } from '@tanstack/react-query';

import { api, qs } from '@/apis/client';
import type { DashboardExceptions, DashboardStats } from '@shadhil/api-types';

/**
 * Dashboard KPIs.
 *
 * `visitsWindow` is the operator's day, as instants - the SAME window the
 * dashboard's visit list queries with (2026-12-04). Without it the "Visits
 * today" card bucketed on the server's UTC day while the list used the
 * browser's, and in IST those days are 5.5 hours apart: the card and the list
 * counted different visits for a third of every day.
 */
export function useDashboardStats(
  projectId?: string,
  visitsWindow?: { from: string; to: string },
  /**
   * The operator's day for the FOLLOW-UP lists (2026-12-18). Separate from the
   * visits window because the two questions are independent, even though the
   * dashboard currently sends the same instants to both. Passing it at all is what
   * keeps "today's follow-ups" on the reader's day rather than the container's UTC
   * day, the defect the visits card was fixed for on 2026-12-04.
   */
  followUpsWindow?: { from: string; to: string },
) {
  return useQuery({
    queryKey: [
      'dashboard-stats',
      projectId ?? null,
      visitsWindow?.from ?? null,
      visitsWindow?.to ?? null,
      followUpsWindow?.from ?? null,
      followUpsWindow?.to ?? null,
    ] as const,
    queryFn: ({ signal }) =>
      api<DashboardStats>(
        `/dashboard/stats${qs({
          projectId,
          visitsFrom: visitsWindow?.from,
          visitsTo: visitsWindow?.to,
          followUpsFrom: followUpsWindow?.from,
          followUpsTo: followUpsWindow?.to,
        })}`,
        { signal },
      ),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * Cross-project problem inbox (admin/owner). GET /api/dashboard/exceptions
 * returns four exception arrays - idle/not-touched leads, at-risk visits,
 * bookings whose money is not moving, and staff who have gone quiet or are
 * overloaded. ADMIN/OWNER only (service guard). Powers the /overview problem-
 * and-resolution surface.
 */
export function useDashboardExceptions() {
  return useQuery({
    queryKey: ['dashboard-exceptions'] as const,
    queryFn: ({ signal }) => api<DashboardExceptions>('/dashboard/exceptions', { signal }),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
}
