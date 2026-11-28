'use client';

// UserMenu - the account popover: name, role, the admin mode switch, Settings and
// Sign out.
//
// Extracted from app-header.tsx (2026-11-28) because a second surface needs it:
// the 404 page. A signed-in visitor who lands on a dead end has no sidebar and no
// header, so Sign out was unreachable there. Both consumers now mount the same
// component, which keeps one definition of the menu, its rows and its labels.
//
// Every org-scoped row is optional by design: `settingsHref`, `adminHref` and
// `employeeHref` are null when they do not apply (wrong role, no resolved org
// slug, already on the other namespace's side), and null hides the row. The
// Settings row keeps its shape but goes inert when the slug is unresolved,
// rather than pointing at a bare `/settings` that has no route.
import {
  Button,
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
  Separator,
} from '@paalstack/react-ui';
import { LuLogOut, LuSettings } from '@paalstack/react-icons/lu';
import Link from 'next/link';
import { useState } from 'react';

import { SelfAvatar } from '@/components/shared/SelfAvatar';
import { ADMIN_LAUNCHER, EMPLOYEE_LAUNCHER } from '@/lib/nav';

export function UserMenu({
  name,
  role,
  settingsHref,
  adminHref,
  employeeHref,
  onSignOut,
}: {
  name: string;
  role: string;
  /** Resolved org-scoped Settings URL; null while the slug is unresolved. */
  settingsHref: string | null;
  /**
   * Resolved org-scoped "Switch Admin" URL, or null to hide the row: null for
   * non-admin roles, while the slug is unresolved, and on /admin/* itself
   * (where "Switch Employee" is the matching switch).
   */
  adminHref: string | null;
  /** "Switch Employee" URL, resolved only inside /admin/*; null hides the row. */
  employeeHref: string | null;
  onSignOut: () => void;
}) {
  const AdminIcon = ADMIN_LAUNCHER.icon;
  const EmployeeIcon = EMPLOYEE_LAUNCHER.icon;
  // The popup is portalled outside the route subtree, so a row click that
  // navigates (or signs out) leaves it open over the NEXT page until the user
  // dismisses it. Control the open state and close it on selection; Escape /
  // outside press still close it through onOpenChange.
  const [open, setOpen] = useState(false);
  const closeMenu = () => setOpen(false);
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 gap-2 px-3 pointer-fine:min-h-9"
            // The name span is `hidden` below `sm`, so at narrow widths this
            // icon-only button has no text content - without an explicit label
            // it has NO accessible name (axe `button-name`, critical).
            aria-label={`Account menu for ${name}`}
            data-qa="account-menu"
          >
            <SelfAvatar name={name} />
            <span className="hidden max-w-40 truncate sm:inline">{name}</span>
          </Button>
        }
      />
      <PopoverContent className="w-56" align="end">
        <div className="mb-2 flex items-center gap-2 px-1">
          <SelfAvatar name={name} />
          <div className="grid min-w-0 flex-1 leading-tight">
            <p className="truncate text-sm font-medium">{name}</p>
            <p className="text-muted-foreground text-xs">{role.replace('_', ' ')}</p>
          </div>
        </div>
        <Separator />
        {/* Admin mode switch - ABOVE Settings (owner order, 2026-11-09). It is
            a switch between namespaces, so it leads the actions block; Settings
            and Sign out stay at the bottom where they were. */}
        {adminHref !== null ? (
          <Link
            href={adminHref}
            className="hover:bg-accent mt-1 flex w-full items-center justify-start gap-2 rounded-md px-3 py-2 text-sm"
            data-qa="account-menu-admin"
            onClick={closeMenu}
          >
            <AdminIcon className="size-4 shrink-0" />
            {ADMIN_LAUNCHER.label}
          </Link>
        ) : null}
        {employeeHref !== null ? (
          <Link
            href={employeeHref}
            className="hover:bg-accent mt-1 flex w-full items-center justify-start gap-2 rounded-md px-3 py-2 text-sm"
            data-qa="account-menu-employee"
            onClick={closeMenu}
          >
            <EmployeeIcon className="size-4 shrink-0" />
            {EMPLOYEE_LAUNCHER.label}
          </Link>
        ) : null}
        {settingsHref !== null ? (
          <Link
            href={settingsHref}
            className="hover:bg-accent mt-1 flex w-full items-center justify-start gap-2 rounded-md px-3 py-2 text-sm"
            data-qa="account-menu-settings"
            onClick={closeMenu}
          >
            <LuSettings className="size-4 shrink-0" />
            Settings
          </Link>
        ) : (
          // Org slug unresolved: keep the row's shape but make it inert, rather
          // than pointing at a bare `/settings` (which has no route).
          <span
            aria-disabled="true"
            className="text-muted-foreground mt-1 flex w-full items-center justify-start gap-2 rounded-md px-3 py-2 text-sm"
            data-qa="account-menu-settings"
          >
            <LuSettings className="size-4 shrink-0" />
            Settings
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="mt-1 w-full justify-start"
          data-qa="account-menu-sign-out"
          onClick={() => {
            // Close first: sign-out redirects, and a portalled popup would
            // otherwise survive the navigation for the session-teardown paint.
            closeMenu();
            onSignOut();
          }}
        >
          <LuLogOut className="mr-2 h-4 w-4" />
          Sign out
        </Button>
      </PopoverContent>
    </PopoverRoot>
  );
}
