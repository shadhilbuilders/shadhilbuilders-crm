import type { ProjectLookup, SessionIdentity, TenantResult } from '@/lib/server/tenant';

/**
 * What the project route should do with a `[projectSlug]` lookup.
 *
 * Three outcomes, pulled out of the layouts so the decision is testable without a
 * request:
 *
 * - `show-project`  the caller is staffed on it, render the project.
 * - `show-notice`   the project resolved and they are on none of its teams, so say
 *                   "ask an admin" instead of letting every page inside answer its
 *                   own 403. Only reachable for roles whose RLS shows every project
 *                   in the org, and only they can be shown the project's name.
 * - `pass-to-guard` hand the result to `requireTenant`, which redirects for an
 *                   expired session, 404s for a project this caller cannot see,
 *                   and rethrows for an outage.
 *
 * The hard case is ENGINEER. Policy `project_select_team_member` hides projects an
 * engineer is not staffed on, so "not on this project" and "no such project"
 * arrive as the same empty result, and no server-side check as that role can tell
 * them apart. Widening the policy would put project names they cannot open into
 * switchers and lists, so instead:
 *
 *   - a miss 404s from the ORG layout, which renders above the loading boundary
 *     and can therefore set a real status, and
 *   - the root not-found page reads the pathname and explains both reasons ("not
 *     shared with you, or it no longer exists") rather than asserting one.
 *
 * A 404 with an honest explanation beats the two alternatives: a 200 that tells
 * crawlers the page works, or a confident "this project does not exist" shown to
 * somebody whose admin simply has not staffed them yet. 2026-11-28.
 */
export type ProjectAccessDecision = 'show-project' | 'show-notice' | 'pass-to-guard';

export function decideProjectAccess(
  result: TenantResult<ProjectLookup>,
  // Session identity is not needed today (a miss 404s for every role), but it is
  // the only thing that could ever separate a hidden project from an absent one,
  // so the call sites pass it and this signature does not have to change again.
  _identity: SessionIdentity | null,
): ProjectAccessDecision {
  if (result.ok) return result.data.isMember ? 'show-project' : 'show-notice';
  return 'pass-to-guard';
}
