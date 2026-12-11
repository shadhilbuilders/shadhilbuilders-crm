// Which URL paths a MARKETING_MANAGER may open (2026-12-11).
//
// ONE list, two readers:
//   1. `lib/nav.ts` filters the sidebar with it (`isNavItemVisible`).
//   2. `app/[orgSlug]/layout.tsx` redirects a direct navigation with it, so
//      typing a forbidden URL lands on the org root instead of rendering a page
//      whose every query the RLS wall answers with zero rows.
//
// This module carries NO 'use client' directive on purpose. A server component
// cannot import a plain value out of a client module, and the gate is a server
// component - the whole point is that it runs before any forbidden page streams.
// nav.ts re-exports these symbols so client code keeps one import site.
//
// THE REAL URLS ARE PROJECT-SCOPED. Every work page lives at
//   /[orgSlug]/projects/[projectSlug]/<surface>
// (see `projectHref` in lib/nav.ts), so a gate that compared the raw pathname
// against '/leads' would redirect a marketing manager away from their own Leads
// page. `toMarketingTemplatePath` strips the org and project segments first and
// yields the template path the sidebar uses ('/leads'), and that is what the
// allow-list is written against.
//
// The database is still the wall: every path here is backed by an RLS policy in
// migration 20261211010100. This file decides what the UI OFFERS and where a
// stale link may go; it is not the security boundary.
export const MARKETING_ALLOWED: readonly string[] = [
  '/dashboard',
  '/leads',
  '/visits',
  '/notifications',
];

/**
 * Paths the redirect gate must let through even though they are not work
 * surfaces, because redirecting them is what a loop is made of:
 *
 *   '/'     - the org root is a router: `rootRedirectTarget` sends the user to
 *             the dashboard of their first visible project, which IS an allowed
 *             surface. It is also the gate's own redirect target.
 *   '/work' - where that router sends a user with NO visible project. A
 *             marketing manager with no grant yet has nothing to open, and the
 *             only honest outcome is the projectless landing page, not a
 *             redirect that bounces back to itself.
 */
const GATE_EXEMPT: readonly string[] = ['/', '/work'];

/**
 * True when a MARKETING_MANAGER may open this template path.
 *
 * `/leads/<id>` is allowed because it starts with `/leads/`; `/leads/new` is
 * NOT, because creating a lead by hand is a write this role does not have. That
 * exclusion is explicit rather than implied, so a future reader cannot widen it
 * by accident.
 */
export function isMarketingPathAllowed(templatePath: string): boolean {
  if (templatePath === '/leads/new' || templatePath.startsWith('/leads/new/')) {
    return false;
  }
  return MARKETING_ALLOWED.some(
    (allowed) => templatePath === allowed || templatePath.startsWith(`${allowed}/`),
  );
}

/**
 * The gate's decision, which is "an allowed surface, or a redirector that
 * cannot loop".
 */
export function mayMarketingOpen(templatePath: string): boolean {
  return GATE_EXEMPT.includes(templatePath) || isMarketingPathAllowed(templatePath);
}

/**
 * Map a real pathname onto the template path the allow-list is written against.
 *
 *   /acme                                -> '/'
 *   /acme/dashboard                      -> '/dashboard'
 *   /acme/projects/villa                 -> '/dashboard'
 *   /acme/projects/villa/leads/l8mg      -> '/leads/l8mg'
 *   /acme/projects/villa/leads/new       -> '/leads/new'      (denied)
 *
 * Returns null when the pathname is not inside this org, so a caller can never
 * mistake another tenant's URL for one of ours.
 */
export function toMarketingTemplatePath(pathname: string, orgSlug: string): string | null {
  const root = `/${orgSlug}`;
  if (pathname !== root && !pathname.startsWith(`${root}/`)) return null;

  const rest = pathname.slice(root.length);
  if (rest === '') return '/';

  // The project segment carries no role meaning: `/projects/villa` is the
  // project root, and everything after it is the surface.
  const project = /^\/projects\/[^/]+(\/.*)?$/.exec(rest);
  if (project !== null) {
    const surface = project[1];
    return surface === undefined ? '/dashboard' : surface;
  }

  return rest;
}
