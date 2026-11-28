'use client';

// GuestAccountMenu - the account menu on a surface that has no app shell.
//
// Why it exists: the 404 page renders GuestTopBar instead of the sidebar layout,
// so a signed-in visitor who mistypes a URL lands on a dead end with no nav and
// no way to sign out. The menu appears only when a session actually resolves:
// a guest has nothing to sign out of, and an empty trigger would be a control
// that does nothing.
//
// Org-scoped rows are resolved from the current URL when there is one. On a
// foreign path (`/somewhere-else`) there is no slug, so Settings renders inert
// and the namespace switches stay hidden rather than linking at a guess.
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

import { UserMenu } from '@/components/user-menu';
import { useSignOut } from '@/lib/auth-actions';
import { adminLauncherHrefFor, employeeLauncherHrefFor, orgHref } from '@/lib/nav';
import { useSessionUser } from '@/lib/session';
import { useOrgSlug } from '@/lib/tenant-context';

export function GuestAccountMenu() {
  const { user, isPending } = useSessionUser();
  const signOut = useSignOut();
  const orgSlug = useOrgSlug();
  const pathname = usePathname();

  // Same hydration gate as AppHeader: the session resolves from the cookie on
  // the client, so rendering the menu during the first client paint would swap
  // markup under the server HTML and trip a hydration mismatch.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted || isPending || user === null) return null;

  const name = user.name || user.email;

  return (
    <UserMenu
      name={name}
      role={user.role}
      settingsHref={orgSlug !== null ? orgHref(orgSlug, '/settings') : null}
      adminHref={adminLauncherHrefFor(user.role, pathname, orgSlug)}
      employeeHref={employeeLauncherHrefFor(
        user.role,
        pathname,
        orgSlug,
        // The 404 has no project context, so the employee switch falls back to
        // the org's work landing page. `workLandingHref` accepts an empty list.
        workLandingFor(orgSlug),
      )}
      onSignOut={() => void signOut()}
    />
  );
}

/** `workLandingHref` needs a project list; on a 404 there is none to read. */
function workLandingFor(orgSlug: string | null): string {
  return orgSlug !== null ? orgHref(orgSlug, '/dashboard') : '/';
}
