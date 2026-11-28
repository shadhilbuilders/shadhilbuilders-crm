import type { ProjectLookup, SessionIdentity, TenantResult } from '@/lib/server/tenant';

/**
 * What the project layout should do with a `[projectSlug]` lookup.
 *
 * Three outcomes, and the whole point of pulling them out of the layout is that
 * this decision is testable without a request:
 *
 * - `show-project`  the caller is staffed on it, render the project.
 * - `show-notice`   the project is in their organization but they are on none of
 *                   its teams, so say "ask an admin" instead of letting every
 *                   page inside answer its own 403.
 * - `pass-to-guard` hand the result to `requireTenant`, which redirects for an
 *                   expired session, 404s for a project this caller cannot see,
 *                   and rethrows for an outage.
 *
 * The awkward branch is the ENGINEER one. RLS policy `project_select_team_member`
 * hides every project an engineer is not staffed on, including the row itself,
 * so for them "not on this project" and "no such project" arrive as the same
 * empty result. Rather than widen the project policy (which would put project
 * names they cannot open into switchers and lists), an engineer gets the notice
 * for a miss. It costs one inaccurate word for a typo'd URL inside their own
 * org, and it is far better than the earlier behaviour: an engineer staffed on
 * nothing opened a link from a colleague and was told the project did not exist.
 * 2026-11-28.
 */
export type ProjectAccessDecision = 'show-project' | 'show-notice' | 'pass-to-guard';

/** Roles whose RLS view of `Project` is team-scoped, so a miss is ambiguous. */
const TEAM_SCOPED_ROLES = new Set(['ENGINEER']);

export function decideProjectAccess(
  result: TenantResult<ProjectLookup>,
  identity: SessionIdentity | null,
): ProjectAccessDecision {
  if (result.ok) return result.data.isMember ? 'show-project' : 'show-notice';

  // No session, an outage, or an expired token: the guard knows what to do and
  // the notice would be a lie either way.
  if (result.failure.kind !== 'not-found' && result.failure.kind !== 'forbidden') {
    return 'pass-to-guard';
  }

  if (identity !== null && TEAM_SCOPED_ROLES.has(identity.role)) return 'show-notice';

  return 'pass-to-guard';
}
