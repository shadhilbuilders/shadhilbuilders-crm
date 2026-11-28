import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { OrganizationProvider, type OrgContextValue } from '@/lib/tenant-context';
import { decideProjectAccess } from '@/lib/server/project-access';
import { projectSlugFromPath } from '@/lib/server/project-path';
import { getOrganizationBySlug, getProjectBySlug, getSessionIdentity } from '@/lib/server/tenant';
import { requireTenant } from '@/lib/server/tenant-guard';
import { AuthenticatedShell } from '@/components/authenticated-shell';

export const dynamic = 'force-dynamic';

/**
 * Server OrgLayout - resolves the `[orgSlug]` URL segment to the real org
 * and hands it (id + slug) down via OrganizationProvider. This is the ONLY
 * place that knows the URL slug maps to a tenant: pages/components consume
 * `useOrgId()` (id for API hooks) / `useOrgSlug()` (slug for hrefs) so their
 * internals stay id-keyed and only the URL surface is slug-based.
 *
 * The existing client shell (SidebarProvider + AppShell + AppHeader) is
 * rendered as <AuthenticatedShell> below, unchanged - only the wrapping
 * tenant resolution is server-side (per the confirmed 2026-09-11 design).
 *
 * FAILURE HANDLING (2026-11-19): this layout used to call `notFound()` for
 * EVERY unresolved lookup, which turned an expired session into "Page not
 * found" on every org-scoped page (reported on `/[orgSlug]/settings`).
 * `requireTenant` now routes each failure to where the user can act on it -
 * an expired session goes to sign-in, the rotation gate to /change-password,
 * an outage to the error boundary - and only a genuinely absent (or
 * invisible) tenant 404s.
 */
export default async function OrgLayout({ children, params }: LayoutProps<'/[orgSlug]'>) {
  const { orgSlug } = await params;

  // A signed-in user opening another organization's URL is not a member of it,
  // and no admin of that org can add them; "ask an admin" is the wrong answer
  // there. RLS makes the lookup fail, so the failure IS the membership answer:
  // session present but no tenant means "not yours" or "does not exist", and
  // either way sign-in is the honest destination. proxy.ts bounces a session
  // cookie on /login back into the app, so this lands them in their own
  // workspace instead of looping. 2026-11-28.
  const [identity, orgResult] = await Promise.all([
    getSessionIdentity(),
    getOrganizationBySlug(orgSlug),
  ]);

  if (!orgResult.ok && identity !== null) {
    const kind = orgResult.failure.kind;
    if (kind === 'forbidden' || kind === 'not-found') {
      redirect('/login');
    }
  }

  const organization = requireTenant(orgResult, `/${orgSlug}`, 'your workspace');

  // Project routes resolve their project HERE, one level above the segment that
  // streams. `notFound()` inside the project layout cannot set the status: by
  // then `/[orgSlug]/loading.tsx` has flushed 200 + shell, so a missing project
  // arrived as "Page not found" with a 200, which crawlers and uptime checks read
  // as a working page. This layout runs before that boundary, so the same
  // decision produces a real 404. `getProjectBySlug` is request-cached, so the
  // project layout's own call is free. 2026-11-28.
  const projectSlug = projectSlugFromPath((await headers()).get('x-pathname') ?? '');
  if (projectSlug !== null) {
    const projectResult = await getProjectBySlug(projectSlug);
    // `show-notice` is handled by the project layout, which is the only place
    // that can render inside the shell; only the 404/redirect/outage branch is
    // the guard's business.
    if (decideProjectAccess(projectResult, identity) === 'pass-to-guard') {
      requireTenant(projectResult, `/${orgSlug}/projects/${projectSlug}`, 'this project');
    }
  }

  const org: OrgContextValue = {
    id: organization.id,
    slug: organization.slug,
    name: organization.name,
  };

  return (
    <OrganizationProvider organization={org}>
      <AuthenticatedShell>{children}</AuthenticatedShell>
    </OrganizationProvider>
  );
}
