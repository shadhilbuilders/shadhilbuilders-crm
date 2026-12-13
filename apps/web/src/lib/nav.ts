// Single source of truth for the authenticated app navigation.
//
// History: Phase-1 (Aug 2026) declared `NAV_ITEMS` directly in
// `app-header.tsx:29-35` as `{href, label}[]` because the top-nav only needed
// text links. The redesigned sidebar needs icons + group + per-item
// visibility + (later) live counts from `useLeads` / `useNotifications`.
// Keeping two parallel arrays in two files guarantees a DRY regression the
// next time a route is added - so the source of truth moves here, and both
// the sidebar (`app-shell.tsx`) and the slim topbar (`app-header.tsx`) read
// from the same shape.
//
// Locked decisions (DESIGN.md §4 + plan §3 / §11 / §14 + Decision #38):
//   - Detailed Admin nav is OWNER/ADMIN only under `/admin/*`.
//   - Admin nav shows a `Work` launcher back to the default project dashboard.
//   - 2026-11-09: the entry INTO admin is NOT a nav item any more - it is the
//     "Switch Admin" row in the account menus (topbar + sidebar footer), see
//     ADMIN_LAUNCHER / adminLauncherHref below. Owner decision: the admin
//     namespace is a mode switch, so it belongs with Settings/Sign out, not
//     among the work pages.
//   - Friendly labels (D2) are handled separately in `lib/labels.ts`; this
//     file only owns the nav structure, not display copy for enums.
//   - Role helpers in `lib/session.ts` are the canonical permission source -
//     do not hand-roll role checks here. Drift would re-open the RBAC holes
//     the helpers were extracted to close.
//   - The mobile `<Sheet>` sidebar should close on route change so users
//     never see a Sheet that opens over a fresh route; `useNavSync()` is the
//     library-drift-resistant bridge (plan T37).
//
// ASCII tree (matches §3.1 + §3.2 of the plan):
//
//   SidebarProvider
//   ├── Sidebar (desktop)   ─┐ same content
//   │   / Sheet (≤768px)    ─┘
//   │   ├── Header: logo + brand
//   │   ├── Content
//   │   │   ├── Group "Work"
//   │   │   ├── Dashboard        (no badge)
//   │   │   ├── Leads            (badge: lead count)
//   │   │   ├── Teams            (per-project staff, admin+manager)
//   │   │   ├── Visits           (no badge)
//   │   │   ├── Inventory        (no badge)
//   │   │   ├── Bookings         (no badge - T-F5, T-BOOK backend)
//   │   │   └── Notifications    (badge: unread count)
//   │   │   (the Admin launcher is NOT here - it is the account menu's
//   │   │    "Switch Admin" row; see ADMIN_LAUNCHER in lib/nav.ts)
//   │   │   ├── SidebarSeparator  [admin-class only]
//   │   │   └── Group "Admin"     [role-gated]
//   │   │       ├── Users          [canManageUsers]
//   │   │       ├── Audit          [canViewAudit]
//   │   └── Footer: UserMenu + Sign out
//   └── SidebarInset
//       ├── Topbar (SidebarTrigger + page title + bell + UserMenu)
//       └── Page content
'use client';

// Icons are re-exported by @paalstack/react-icons (lucide subpath).
// We import the components (not string identifiers) so that sidebars/
// topbars get a real React node to drop into `SidebarMenuButton asChild`.
import {
  LuLayoutDashboard,
  LuUsers,
  LuCalendarDays,
  LuPackage,
  LuBell,
  LuArrowLeftRight,
  LuShieldCheck,
  LuUserCog,
  LuUsersRound,
  LuHandshake,
  LuMessageCircleQuestion,
  LuFolderKanban,
  LuMessageSquareText,
  LuInbox,
  LuSatellite,
  LuSend,
  LuSettings,
  LuMessagesSquare,
  LuMap,
  LuCamera,
} from '@paalstack/react-icons/lu';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';

import { useSidebar } from '@paalstack/react-ui';

import {
  canTriageFeedback,
  canUseWhatsappInbox,
  canViewSiteUpdates,
  isAdminLike,
  isSiteOnlyRole,
  isSiteRole,
} from '@/lib/session';
import type { Role } from '@/apis/client';

// ---------------------------------------------------------------------------
// Nav item shape
// ---------------------------------------------------------------------------

/** Discriminator that lets `getVisibleNav` filter without re-walking icon
 *  components. A new nav item must pick exactly one. */
export type NavGroup = 'work' | 'admin';

/** Loosened to match react-icons' `IconType` return signature
 *  (`ReactNode`, not the narrower `JSX.Element`). */
export type IconComponent = (props: { className?: string }) => React.ReactNode;

export type NavItem = {
  /** Template route path (e.g. `'/leads'`). Project-scoped items are
   *  resolved with `projectHref(activeProjectId, href)`. */
  href: string;
  /** Short label used by both the sidebar menu button and the topbar. */
  label: string;
  /** Lucide icon component (already a React component, not a string). */
  icon: IconComponent;
  /** Which group the item belongs to (drives SidebarGroup + role gating). */
  group: NavGroup;
  /** When false, `navItemHref` returns the href unchanged (top-level route
   *  like the admin `/overview` command center). Defaults to true. */
  scoped?: boolean;
  /**
   * Stable key used by `useNavBadge` to look up a live count from the
   * query layer. Undefined = static item, no badge slot rendered.
   */
  badgeKey?: NavBadgeKey;
  /**
   * A pulsing dot beside the label while the badge is non-zero AND this item's
   * route is not the one on screen (2026-12-13, owner: "shows count and blink
   * ... once user clicked the nav path then don't show the blink, only count").
   * Colour separates the two chat surfaces; it carries no severity.
   */
  badgePulse?: 'green' | 'yellow';
  /**
   * Optional collapsed-submenu children. When present, the item renders as
   * a `Collapsible` trigger and its children (`children.map`) render as
   * `SidebarMenuSub` items (e.g. the WhatsApp submenu: WA Unknown / Webhooks
   * / WA Delivery). Visibility of the parent follows `getVisibleNav`.
   */
  children?: readonly NavItem[];
};

/** Badge source identifiers. The actual count fetch lives in
 *  `useNavBadge` so the data layer can be swapped without touching this file. */
export type NavBadgeKey = 'leadCount' | 'unreadNotifications' | 'unreadChats' | 'unreadInternal';

// ---------------------------------------------------------------------------
// Authoritative nav tree (T1 - single source of truth)
// ---------------------------------------------------------------------------

export const NAV_ITEMS: readonly NavItem[] = [
  { href: '/dashboard', label: 'Dashboard', icon: LuLayoutDashboard, group: 'work' },
  {
    href: '/leads',
    label: 'Leads',
    icon: LuUsers,
    group: 'work',
    badgeKey: 'leadCount',
  },
  { href: '/visits', label: 'Visits', icon: LuCalendarDays, group: 'work' },
  {
    href: '/my-team',
    label: 'My Team',
    icon: LuUsersRound,
    group: 'work',
  },
  {
    href: '/staff',
    label: 'Staff',
    icon: LuUsersRound,
    group: 'work',
  },
  {
    href: '/inventory',
    label: 'Inventory',
    icon: LuPackage,
    group: 'work',
  },
  // Site staff (2026-11-08) get their own home: the engineer's real question is
  // "which villa have I not photographed yet", and a rupee grid answers none of
  // it. `/inventory` is hidden for those roles in isNavItemVisible, so no role
  // ever sees two links to the same job.
  {
    href: '/site',
    label: 'Site updates',
    icon: LuCamera,
    group: 'work',
  },
  // Interactive CMDA plot layout. Visible to every authenticated role, like
  // Inventory - the map is a read-only view of the same availability the
  // inventory grid shows, and booking decisions still go through the
  // bookings module. Project-scoped: each project has its own drawing.
  {
    href: '/plots',
    label: 'Plot Layout',
    icon: LuMap,
    group: 'work',
  },
  // T-F5 (T-BOOK backend). Bookings are visible to every authenticated
  // user (the bookings controller has no role guard for the list path;
  // transition is MANAGER+ via PATCH /bookings/:id - a per-row gate
  // handled on the page, not by hiding the route).
  {
    href: '/bookings',
    label: 'Bookings',
    icon: LuHandshake,
    group: 'work',
  },
  // T-WA-INBOX (2026-09-25): the WhatsApp chat system. MANAGER/ADMIN/OWNER
  // only - a WORK item (staff surface) rather than an Admin one, because a
  // manager works out of it day to day. Per-item visibility is enforced in
  // isNavItemVisible below; the badge counts the current user's unread chats.
  // Project-scoped: the inbox shows conversations for the active project only.
  {
    href: '/whatsapp-chat',
    label: 'WhatsApp Chats',
    icon: LuMessagesSquare,
    group: 'work',
    // Project-scoped (the inbox lists conversations in the active project).
    // `scoped: true` is the default; the route resolves through `projectHref`
    // to `/{orgSlug}/projects/{projectSlug}/whatsapp-chat`.
    badgeKey: 'unreadChats',
    badgePulse: 'green',
  },
  // MESSAGES (2026-12-13, owner): internal notes about leads - staff-only,
  // never WhatsApp. A separate surface from WhatsApp Chats because the two
  // answer different questions ("what did we tell the customer" vs "what did we
  // tell each other about this lead"), and the badges are separate counts.
  {
    href: '/messages',
    label: 'Messages',
    icon: LuMessageSquareText,
    group: 'work',
    badgeKey: 'unreadInternal',
    badgePulse: 'yellow',
  },
  {
    href: '/notifications',
    label: 'Notifications',
    icon: LuBell,
    group: 'work',
    badgeKey: 'unreadNotifications',
  },
  // Feedback triage (2026-12-04, owner): MOVED out of the admin group into Work
  // and re-scoped to MANAGER/ADMIN/OWNER. `scoped: false` because a
  // landing-page submission belongs to the company, not a project - the route
  // resolves to `/{orgSlug}/feedback` rather than `/{orgSlug}/projects/<slug>/…`.
  {
    href: '/feedback',
    label: 'Feedback',
    // Not LuMessageSquareText: Messages already owns that shape (2026-12-13,
    // owner: "feedback path and Messages path has same icon, change it"). A
    // landing-page submission is something that ARRIVED and needs triage, so an
    // inbox reads right beside the messages and notification bells.
    icon: LuInbox,
    group: 'work',
    scoped: false,
  },
  // NOTE (2026-11-09): the Admin launcher used to be a `work` item here
  // (`href: '/admin'`). It MOVED into the account menus as "Switch Admin" -
  // see ADMIN_LAUNCHER below. It is not a nav entry because it is a mode
  // switch out of the work namespace, not a work page.
  // ── admin group (OWNER/ADMIN only; shown on /admin/* paths) ─
  // NOTE: the "Go to Work" exit is a standalone link above the group
  // label (see `app-shell.tsx`'s `AdminNavGroup`), not a NAV_ITEMS entry -
  // it isn't a page inside the admin namespace, so it doesn't belong in
  // the role-gated item list that `getVisibleNav` walks.
  {
    href: '/admin/overview',
    label: 'Overview',
    icon: LuLayoutDashboard,
    group: 'admin',
    scoped: false,
  },
  {
    href: '/admin/users',
    label: 'Users',
    icon: LuUserCog,
    group: 'admin',
    scoped: false,
  },
  {
    href: '/admin/projects',
    label: 'Projects',
    icon: LuFolderKanban,
    group: 'admin',
    scoped: false,
  },
  {
    href: '/admin/teams',
    label: 'Teams',
    icon: LuUsersRound,
    group: 'admin',
    scoped: false,
  },
  {
    href: '/admin/audit',
    label: 'Audit',
    icon: LuShieldCheck,
    group: 'admin',
    scoped: false,
  },
  {
    href: '/admin/webhooks',
    label: 'WhatsApp',
    icon: LuMessageCircleQuestion,
    group: 'admin',
    scoped: false,
    children: [
      // WA Unknown was removed from the menu on 2026-12-10: an inbound message
      // from an unknown number now creates a lead, so the triage queue has
      // nothing to fill it. The route stays for one release in case of a
      // bookmark, then goes.
      {
        href: '/admin/whatsapp-delivery',
        label: 'WA Delivery',
        icon: LuSend,
        group: 'admin',
        scoped: false,
      },
      {
        href: '/admin/webhooks',
        label: 'Webhooks',
        icon: LuSatellite,
        group: 'admin',
        scoped: false,
      },
    ],
  },
  {
    href: '/admin/settings',
    label: 'Settings',
    icon: LuSettings,
    group: 'admin',
    scoped: false,
  },
  // NOTE (2026-12-04): Feedback used to be the last item here. It moved to the
  // WORK group - see `/feedback` above - because triage is manager work, not an
  // admin-only surface.
] as const;

// ---------------------------------------------------------------------------
// Admin launcher - the "Switch Admin" entry in the account menus
// ---------------------------------------------------------------------------
// 2026-11-09 (owner decision): ENTERING the admin namespace moved out of the
// sidebar's Work group and into the account menu, as a "Switch Admin" row
// ABOVE Settings. It is a MODE SWITCH (work surfaces <-> admin surfaces), the
// same class of action as Settings / Sign out, so it belongs with them rather
// than among the work pages.
//
// It is deliberately NOT in NAV_ITEMS: that array is the list of pages the
// sidebar walks, and `/admin` is not a work page (it immediately redirects to
// `/admin/overview`). Keeping it here preserves the single-source-of-truth
// contract - both consumer menus import the same shape, and both read the
// role gate from `isAdminLike` via `adminLauncherHrefFor`.
//
// The exit direction is the "Switch Employee" row (EMPLOYEE_LAUNCHER below),
// shown in the same account menus inside /admin/*.

/** Label + icon + route for the account menu's "Switch Admin" row. */
export const ADMIN_LAUNCHER = {
  /** Template path - resolve with `adminLauncherHref(orgSlug)`. */
  href: '/admin',
  label: 'Switch Admin',
  icon: LuShieldCheck,
} as const;

/**
 * Resolve the admin launcher to an org-scoped URL.
 * `shadhil-builders` → `/shadhil-builders/admin`; null → the template path
 * (callers render the row inert rather than linking to a route-less `/admin`).
 */
export function adminLauncherHref(orgSlug: string | null): string {
  return orgHref(orgSlug, ADMIN_LAUNCHER.href);
}

/**
 * The ONE gate for the "Switch Admin" row - null means "hide it". Both account
 * menus (topbar `UserMenu`, sidebar `NavUser`) call this so they can never
 * disagree about who sees the row or where it points.
 *
 * Hidden when:
 *   - the role is not admin-class (the namespace 403s for everyone else), or
 *   - the org slug has not resolved (a bare `/admin` matches no route), or
 *   - the pathname is already under `/admin/*` - there the sidebar's own
 *     "Switch Employee" is the matching switch, and this row would link to the page
 *     in view.
 */
export function adminLauncherHrefFor(
  role: Role | undefined,
  pathname: string,
  orgSlug: string | null,
): string | null {
  if (!isAdminLike(role)) return null;
  if (isAdminPathname(pathname)) return null;
  if (orgSlug === null) return null;
  return adminLauncherHref(orgSlug);
}

/** Label + icon for the account menu's "Switch Employee" row (the way back out of /admin/*). */
export const EMPLOYEE_LAUNCHER = {
  label: 'Switch Employee',
  icon: LuArrowLeftRight,
} as const;

/**
 * The ONE gate for the "Switch Employee" row - the mirror of
 * `adminLauncherHrefFor`. Shown only INSIDE `/admin/*` for admin-class roles;
 * `workHref` is the resolved work landing page (see `workLandingHref`).
 * Replaces the sidebar's old "Go to Work" link.
 */
export function employeeLauncherHrefFor(
  role: Role | undefined,
  pathname: string,
  orgSlug: string | null,
  workHref: string,
): string | null {
  if (!isAdminLike(role)) return null;
  if (!isAdminPathname(pathname)) return null;
  if (orgSlug === null) return null;
  return workHref;
}

// MARKETING_MANAGER (2026-12-11): the allow-list lives in `lib/marketing-access.ts`
// because the SERVER layout `app/[orgSlug]/layout.tsx` redirects on it, and a
// server component cannot import a plain value out of this 'use client' module.
// Re-exported here so client code keeps one import site for nav concerns.
import { isMarketingPathAllowed } from './marketing-access';
export { MARKETING_ALLOWED, isMarketingPathAllowed } from './marketing-access';

/**
 * Filter the nav tree by the current role. Pure function so it can be
 * exhaustively unit-tested in `nav.test.ts` without rendering.
 *
 * Rule (DESIGN.md §4 + plan §3.1):
 *   - The "admin" group is shown only when at least one of its items is
 *     visible; we don't render an empty group with just a label.
 */
export function getVisibleNav(role: Role | undefined): NavItem[] {
  const items: NavItem[] = [];
  for (const item of NAV_ITEMS) {
    if (item.group === 'work') {
      // Per-project Staff is viewable by every authenticated role.
      if (!isNavItemVisible(item, role)) continue;
      items.push(item);
      continue;
    }
    // group === 'admin' - OWNER/ADMIN only

    if (item.children !== undefined) {
      const visibleChildren = item.children.filter((c) => isNavItemVisible(c, role));
      if (visibleChildren.length > 0) {
        items.push({ ...item, children: visibleChildren });
      }
      continue;
    }

    if (isNavItemVisible(item, role)) items.push(item);
  }
  return items;
}

/** Per-item visibility. Admin namespace + Admin launcher: OWNER/ADMIN only.
 *  My Team: MANAGER only (design doc UI1 - "Managers receive a Work ->
 *  My Team route"; other staff don't manage/belong-to teams in a way
 *  this surface is useful for, and Admin/Owner already use Admin -> Teams).
 *  ENGINEER (issue #7 slice 1): site-staff surface = Inventory (units +
 *  UnitDetailSheet's Progress tab) only; every other Work item is filtered
 *  out. RLS is the wall; this is the courtesy that keeps the nav honest. */
function isNavItemVisible(item: Pick<NavItem, 'href' | 'group'>, role: Role | undefined): boolean {
  if (item.href === '/admin' || item.href === '/work' || item.href.startsWith('/admin/')) {
    return isAdminLike(role);
  }
  if (item.href === '/my-team') {
    return role === 'MANAGER';
  }
  // MARKETING_MANAGER (2026-12-11): four surfaces and nothing else. This must sit
  // before the work catch-all at the end of this function, which would otherwise
  // advertise Inventory, Bookings, Plot Layout, Staff and WhatsApp to a role the
  // API answers with an empty list or a 403.
  if (role === 'MARKETING_MANAGER') {
    return isMarketingPathAllowed(item.href);
  }
  // CUSTOMER (issue #8 slice 2) has no staff surface at all: the portal has
  // its own layout and nav. The staff shell must never list anything for them.
  if (role === 'CUSTOMER') return false;
  // Site updates (2026-11-10): engineer (captures) + manager/admin/owner
  // (review). Since the 2026-11-29 role matrix a MANAGER also captures, on the
  // villas of engineers on a team they lead. TELECALLER no longer gets the page.
  if (item.href === '/site') return canViewSiteUpdates(role);
  if (isSiteRole(role)) {
    // Site staff work out of the site capture surface. `/inventory` is hidden
    // here: the site home replaces it, and two links to the same job is a nav
    // bug. The inventory ROUTE still resolves for them (the capture screen's
    // back button and the plot map link into it) - it is just not advertised.
    //
    // ENGINEER (issue #7) is site-ONLY: no lead work exists for that role.
    // TELECALLER is NOT site-only - DESIGN.md §1 makes them the first-touch lead
    // owner from NEW through VISIT_SCHEDULED, so they keep the Lead Inbox and the
    // dashboard queue (and no longer see /site - it is not their job).
    // The flag comes from `isSiteOnlyRole` (not a hand-rolled string) so the
    // nav filter and the `/inventory` route gate cannot disagree.
    const siteOnly = isSiteOnlyRole(role);
    // The engineer's inbox: assignment / reassignment notifications land here.
    if (siteOnly) return item.href === '/notifications';
    if (item.href === '/inventory') return false;
  }
  // STAFF (2026-12-10, owner): every staff role keeps this item, manager
  // included. The page used to refuse a manager outright; the owner's rule now
  // is that everybody sees the staff page and the SERVER limits what is on it -
  // admin/owner get every team linked to the project, a manager gets the teams
  // they lead, a rep gets their own team. See ProjectTeamsService.list.
  // T-WA-INBOX: the chat system is manager-and-above. This must come BEFORE
  // the catch-all `group === 'work' => true` at the end of this function,
  // which would otherwise show it to every authenticated role.
  if (item.href === '/whatsapp-chat') {
    return canUseWhatsappInbox(role);
  }
  // Messages is for everyone who WORKS a lead, not manager-and-above: a
  // telecaller owns first-touch leads and writes notes on them, and a surface
  // only a manager can read leaves those notes invisible again. What each role
  // may SEE inside is the Message RLS policy's job, not this gate.
  if (item.href === '/messages') {
    return canUseWhatsappInbox(role);
  }
  // T-FEEDBACK-WORK (2026-12-04): feedback triage is MANAGER/ADMIN/OWNER and now
  // lives in the Work group, so it needs its own arm - the catch-all below would
  // otherwise advertise it to every authenticated role, including a telecaller
  // the RLS policy would refuse row by row.
  if (item.href === '/feedback') {
    return canTriageFeedback(role);
  }
  // Remaining work items are visible to every authenticated role (and the
  // undefined-role SSR default, which matches the previous work-group
  // always-visible contract).
  if (item.group === 'work') return true;
  return false;
}

/** True when the authenticated pathname is under /{orgSlug}/admin. */
export function isAdminPathname(pathname: string): boolean {
  const segments = pathname.split('/').filter(Boolean);
  return segments[1] === 'admin';
}

// ---------------------------------------------------------------------------
// Live nav badges
// ---------------------------------------------------------------------------

/** Default count for any item with a badge when the query is loading or
 *  not yet resolved. Matches the plan: never invent a number; show `0`
 *  until the module ships. */
const FALLBACK_BADGE = 0;

/**
 * Look up a live count for a `NavItem.badgeKey`. Imported here (not
 * exported as a component) so it can be reused by both the sidebar
 * `SidebarMenuBadge` slot and the topbar's `NotificationBell` without
 * double-fetching.
 *
 * The hook delegates to the existing query layer (`hooks/queries/crm.ts`),
 * which already enforces the honest-state contract: until the backend
 * module lands, the response is 404 → `ModulePending`, so `data` stays
 * `undefined` and we render 0 (not a fake number).
 */
export function useNavBadge(key: NavBadgeKey | undefined, projectId: string | null = null): number {
  // Lazy-require to avoid a circular import in the test harness (T15 builds
  // a pure-function test that never mounts the app, so the queries module's
  // session/BFF dependencies must not be loaded at import time).
  const { useNewLeadsBadge, useNotifications, useChatConversations, useInternalConversations } =
    require('@/hooks/queries/crm') as {
      useNewLeadsBadge: (projectId: string | null) => { data: { newLeads: number } | undefined };
      useNotifications: (params: { unreadOnly?: boolean }) => {
        data: { rows: unknown[]; total: number; unread: number };
      };
      useChatConversations: (params: { limit?: number; enabled?: boolean; poll?: boolean }) => {
        data: { totalUnread: number } | undefined;
      };
      useInternalConversations: (params: {
        projectId: string | null;
        limit?: number;
        enabled?: boolean;
      }) => { data: { totalUnread: number } | undefined };
    };

  const newLeads = useNewLeadsBadge(projectId);
  const notifications = useNotifications({ unreadOnly: true });
  // Hook order must be stable across renders, so this is called
  // unconditionally and only its VALUE is used for the chat badge.
  //
  // 2026-11-08: the chat counter is the ONLY badge that 403s for a role with no
  // inbox (a site engineer). The request fired on every page the shell renders,
  // including /site, and a failed request in the console reads as a broken page.
  // Ask for it only when the page actually carries a chat badge.
  //
  // `poll: false` (2026-11-27): a badge count does not justify a 15s poll on
  // every open tab. SSE invalidation of the chat-conversations key refreshes it,
  // and the inbox page polls the list it is actually showing.
  const chats = useChatConversations({ limit: 1, enabled: key === 'unreadChats', poll: false });
  // Same guard shape as `chats`: only the Messages item asks for the internal
  // count. `projectId` is the ACTIVE project, so the badge matches the list the
  // item opens; with no active project the hook is disabled and reads 0.
  const internal = useInternalConversations({
    projectId,
    limit: 1,
    enabled: key === 'unreadInternal',
  });

  if (key === undefined) return FALLBACK_BADGE;
  if (key === 'leadCount') {
    // Project-scoped count of NEW leads (the sidebar badge). A lead leaves
    // NEW the moment anyone works it, so the badge clears as leads get
    // attention. `useNewLeadsBadge` returns `{ newLeads }`; the badge shows
    // that number (0 when the query hasn't resolved yet).
    const n = newLeads.data?.newLeads;
    return typeof n === 'number' ? n : FALLBACK_BADGE;
  }
  if (key === 'unreadNotifications') {
    // `useNotifications` returns `{ rows, total, unread }`. The badge should
    // show the server-computed `unread` count, not the rows array length.
    const unread = notifications.data?.unread;
    return typeof unread === 'number' ? unread : FALLBACK_BADGE;
  }
  if (key === 'unreadInternal') {
    // Server-computed thread count; 0 until the query resolves (never a guess).
    const unread = internal.data?.totalUnread;
    return typeof unread === 'number' ? unread : FALLBACK_BADGE;
  }
  if (key === 'unreadChats') {
    // The inbox's per-user unread count. `totalUnread` is computed across ALL
    // the actor's threads server-side, so the badge is right regardless of the
    // page size - ask for a single row. Without this branch the key fell
    // through to FALLBACK_BADGE (0) and the badge never rendered, even though
    // the backend was returning the count.
    const unread = chats.data?.totalUnread;
    return typeof unread === 'number' ? unread : FALLBACK_BADGE;
  }
  return FALLBACK_BADGE;
}

// ---------------------------------------------------------------------------
// Active-route helper
// ---------------------------------------------------------------------------

/**
 * Match `pathname` against an item's `href`. `/` is exact-only (otherwise
 * the Dashboard item lights up for every route), and everything else is a
 * prefix match so `/leads/abc` still highlights the `Leads` menu item.
 */
export function isNavItemActive(href: string, pathname: string): boolean {
  if (href === '/' || href === '/admin' || href === '/work') {
    return pathname === href;
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

// ---------------------------------------------------------------------------
// Org + project-scoped route helpers (slug-based URL scheme, 2026-09-11)
// ---------------------------------------------------------------------------
// The public URL uses SLUGS for identity:
//   `/[orgSlug]/admin/<page>`              (admin namespace)
//   `/[orgSlug]/work`                      (leave-admin landing)
//   `/[orgSlug]/projects/[projectSlug]/<surface>` (project work surfaces)
// NAV_ITEMS hrefs stay TEMPLATE paths ('/leads', '/admin/overview', ...); the
// consumers call the helpers below with the active org slug (+ project slug
// for work surfaces) to resolve the real URL. The RESOLVED tenant ids travel
// separately (lib/tenant-context) for id-keyed API hooks.

/** Nav hrefs whose pages are scoped to the active project (project work). */
export const PROJECT_SCOPED_PATHS = new Set([
  '/leads',
  '/visits',
  '/my-team',
  '/inventory',
  '/site',
  '/plots',
  '/bookings',
  '/notifications',
  '/dashboard',
  '/staff',
  '/whatsapp-chat',
  '/messages',
]);

export function isProjectScopedNavPath(href: string): boolean {
  const segments = href.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  return PROJECT_SCOPED_PATHS.has(`/${segments[0]}`);
}

/**
 * Resolve a project work-surface template path against the active org +
 * project slug. `/leads` + (`shadhil-builders`, `metro-heights`) →
 * `/shadhil-builders/projects/metro-heights/leads`; nested templates
 * (`/leads/abc`) prefix the same way. When either slug is null the template
 * is returned unchanged (caller decides whether to render a disabled state).
 */
export function projectHref(
  orgSlug: string | null,
  projectSlug: string | null,
  templateHref: string,
): string {
  if (orgSlug === null || projectSlug === null || !isProjectScopedNavPath(templateHref)) {
    return templateHref;
  }
  return `/${orgSlug}/projects/${projectSlug}${templateHref}`;
}

/**
 * Resolve an org-level page template path against the active org slug.
 * `/admin/overview` + `shadhil-builders` → `/shadhil-builders/admin/overview`.
 * `orgSlug === null` keeps the template (caller decides).
 */
export function orgHref(orgSlug: string | null, templateHref: string): string {
  if (orgSlug === null) return templateHref;
  return `/${orgSlug}${templateHref}`;
}

/**
 * Resolve a nav item against the active org (+project for work surfaces),
 * honoring its `scoped` flag. Scoped items (work surfaces) prefix the
 * project slug under `/projects`; unscoped items (admin `/admin/*`, `/work`)
 * prefix just the org slug.
 */
export function navItemHref(
  item: Pick<NavItem, 'href' | 'scoped'>,
  orgSlug: string | null,
  projectSlug: string | null,
): string {
  if (item.scoped === false) return orgHref(orgSlug, item.href);
  return projectHref(orgSlug, projectSlug, item.href);
}

/**
 * Extract the active org slug from an authenticated pathname (URL segment 1
 * after `/`). Returns null on `/`, `/login`, `/change-password`, etc.
 */
export function activeOrgSlugFromPathname(pathname: string): string | null {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  return segments[0] ?? null;
}

/**
 * Extract the active project slug from a project work-surface pathname
 * (`/shadhil-builders/projects/metro-heights/leads` → `metro-heights`).
 * Returns null when the path is NOT under `/projects/<slug>` (org-level
 * pages, `/`, `/login`).
 */
export function activeProjectSlugFromPathname(pathname: string): string | null {
  const segments = pathname.split('/').filter(Boolean);
  // Shape: [orgSlug, 'projects', projectSlug, ...surface]
  const projectSlug = segments[2];
  if (
    segments.length >= 3 &&
    segments[1] === 'projects' &&
    typeof projectSlug === 'string' &&
    projectSlug.length > 0
  ) {
    return projectSlug;
  }
  return null;
}

/**
 * True for the site capture route `/<org>/projects/<project>/site/<unitId>`
 * (exactly one segment after `site`). That screen owns its own header and
 * safe-area handling, so the shell renders it full-bleed: no AppHeader, no
 * page padding. `/site` (the unit list) keeps the normal shell.
 */
export function isFullBleedPath(pathname: string): boolean {
  const segments = pathname.split('/').filter(Boolean);
  return (
    segments.length === 5 &&
    segments[1] === 'projects' &&
    segments[3] === 'site' &&
    (segments[4] ?? '').length > 0
  );
}

/**
 * Strip the org + project prefix from an authenticated work-surface path:
 * `/shadhil-builders/projects/metro-heights/leads/abc` → `/leads/abc`. Used
 * by active-route matching against NAV_ITEMS templates.
 */
export function stripProjectSegment(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean);
  // [orgSlug, 'projects', projectSlug, ...surface] → drop first three, keep surface.
  if (segments.length >= 3 && segments[1] === 'projects') {
    return `/${segments.slice(3).join('/')}`;
  }
  // Org-level page under /[orgSlug]: [orgSlug, ...rest] → drop first.
  if (segments.length >= 1) {
    return `/${segments.slice(1).join('/')}`;
  }
  return '/';
}

// Backward-compat aliases (the previous id-based names). The URL is now
// slug-based, so these are deprecated; kept only until all call sites are
// migrated (see task plan). Prefer the activeOrgSlug/activeProjectSlug forms.
export const activeOrgIdFromPathname = activeOrgSlugFromPathname;
export const activeProjectIdFromPathname = activeProjectSlugFromPathname;

// ---------------------------------------------------------------------------
// Mobile nav sync (T37 - closes the sidebar Sheet on route change)
// ---------------------------------------------------------------------------

/**
 * The mobile `<Sheet>` lives inside `SidebarProvider`, which does NOT
 * auto-close it on `usePathname()` change (T37 finding). Closing the
 * sheet manually via `useSidebar().setOpenMobile(false)` is a one-liner,
 * but extracting it into a hook:
 *   1. Encapsulates the library-drift risk - if the library later adds its
 *      own path-change listener, the hook is the one place to remove ours.
 *   2. Lets the same hook power future nav surfaces (e.g. command-palette
 *      results) without re-implementing the close-on-route-change dance.
 *
 * Mount this hook exactly once in the app shell root.
 */
export function useNavSync(): void {
  const pathname = usePathname();
  //
  // Rules of Hooks: `useSidebar()` MUST run in the hook body (during
  // render), never inside the `useEffect` callback - calling it inside
  // the effect threw "Invalid hook call" in dev and crashed the (app)
  // layout after login.
  //
  // Module identity: imported statically (top of file), NOT via lazy
  // `require()`. A CJS require() resolves this dual-format package's
  // `dist/index.cjs`, while client components resolve `dist/index.js` -
  // two module instances = two `SidebarContext` objects, so a hook from
  // the CJS copy would never see the ESM `SidebarProvider` and would
  // throw "useSidebar must be used within a SidebarProvider" at runtime.
  // The file is `'use client'`, so a static import is always safe here.
  const { setOpenMobile } = useSidebar();

  useEffect(() => {
    // Only close on mobile: on desktop the sidebar is a persistent rail
    // and `setOpenMobile` is a no-op.
    setOpenMobile(false);
    // `setOpenMobile` is a stable useState setter from SidebarProvider;
    // listing it keeps the deps array honest without re-running the effect.
  }, [pathname, setOpenMobile]);
}
