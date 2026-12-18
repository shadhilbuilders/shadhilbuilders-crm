// PageHeader - shared header block for authenticated (app) routes.
//
// Per plan §3.3, every page in the (app) route group renders the same
// header shape: breadcrumb on top, page title + optional action
// underneath, separated from page content by a border. Pages already
// have an inline `<Heading>` + `<TypographyP>` div; this component
// replaces that with a single `<PageHeader title="..." breadcrumb={...}>`
// call so the breadcrumb wiring is one place instead of five.
//
// Lives under `app/` (not `components/`) because the breadcrumb
// is a layout concern - the next page to ship in (app) just imports
// this once and the breadcrumb is automatic.
//
// CLIENT component since 2026-12-13: the "Work" crumb is now a LINK to the
// project dashboard, and the dashboard's href depends on the active org and
// project slugs, which only exist in the tenant context (a client provider).
// Every consumer is already a client component, so this costs nothing at the
// boundary. The rule is centralised here rather than repeated in twenty pages:
// any crumb literally labelled "Work" that carries no href of its own becomes
// the dashboard link, and it stays a plain label when you are already there.
'use client';

import type { ReactNode } from 'react';

import { Breadcrumb, Heading } from '@paalstack/react-ui';
import Link from 'next/link';

import { projectHref } from '@/lib/nav';
import { useOrgSlug, useProjectSlug } from '@/lib/tenant-context';

export type PageHeaderProps = {
  /** Page title (e.g. "Lead Inbox", "Site Visits"). */
  title: string;
  /**
   * Breadcrumb crumbs, ordered root → leaf. The (app) layout is the
   * implicit root so callers usually pass `[{ label: 'Work' }, { label: title }]`
   * for top-level pages, or `[{ label: 'Work' }, { label: 'Leads', href: '/leads' }, { label: title }]`
   * for sub-pages. The last entry is rendered as the current page (no
   * link), matching the shadcn `BreadcrumbPage` convention.
   */
  breadcrumb?: ReadonlyArray<{ label: string; href?: string }>;
  /**
   * Optional right-aligned action (e.g. "+ Add lead" button, "Schedule
   * visit" trigger). The header reserves space for it even when null
   * so the page title doesn't shift on hydration.
   */
  action?: ReactNode;
  /**
   * Optional subtitle rendered under the title. The original pages
   * used a `<TypographyP>` for this; preserving it here keeps T10 a
   * pure refactor.
   */
  subtitle?: ReactNode;
  /**
   * Where the action sits relative to the title on a phone (below `sm`).
   *
   * `stacked` (default) puts the action on its own line under the title. That
   * is the right shape when the action is wide - the Site Visits header holds
   * Prev + Next + Schedule visit (~302px), and sharing a line with the title
   * squeezed it to an ellipsis (T-VISITS-MOBILE, 2026-12-01).
   *
   * `inline` keeps the title and action on ONE row at every width, and is for
   * headers whose action is narrow enough to sit beside a short title - the
   * lead detail header is "Lead" plus Edit and Delete (~170px), so at 320px the
   * row still has room and stacking only pushes the record down the screen
   * (owner, 2026-12-09). Prefer `stacked` unless measured room exists.
   */
  actionLayout?: 'stacked' | 'inline';
};

export function PageHeader({
  title,
  breadcrumb,
  action,
  subtitle,
  actionLayout = 'stacked',
}: PageHeaderProps) {
  const orgSlug = useOrgSlug();
  const projectSlug = useProjectSlug();

  // "Work" is the way back to the project's dashboard, the way a breadcrumb root
  // is supposed to work (owner, 2026-12-13: "when user click work, redirect them
  // to the dashboard page"). A page that already passed a href on its own Work
  // crumb keeps it.
  //
  // On the dashboard itself this links to the page you are on. That is what a
  // breadcrumb root does everywhere else on the web, and it avoids pulling
  // `usePathname` into a component twenty pages render - which would mean twenty
  // test files growing a mock for a no-op.
  // Only inside a project: an org-level page (feedback, admin) has no dashboard
  // to point at, and a crumb that 404s is worse than a crumb that does nothing.
  const workHref =
    orgSlug !== null && projectSlug !== null
      ? projectHref(orgSlug, projectSlug, '/dashboard')
      : undefined;
  const crumbs = (breadcrumb ?? [{ label: 'Work' }, { label: title }]).map((crumb) =>
    crumb.label === 'Work' && crumb.href === undefined && workHref !== undefined
      ? { ...crumb, href: workHref }
      : crumb,
  );
  const isInline = actionLayout === 'inline';
  // The row is: title block, then action. Only the action is optional, so the
  // title keeps the full width when there is none.
  const rowClassName = isInline
    ? 'mt-2 flex flex-row items-center justify-between gap-3 pb-2'
    : 'mt-2 flex flex-col gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3';
  const actionClassName = isInline
    ? // `shrink-0` at every width: the action is what the reader came for, and
      // letting the title's `min-w-0` box eat into it would clip a button.
      // `flex-nowrap` keeps Edit and Delete side by side, the way they read.
      'flex shrink-0 flex-nowrap items-center gap-2'
    : 'flex flex-wrap items-center gap-2 sm:shrink-0';
  return (
    <div className="border-border border-b">
      <Breadcrumb
        items={crumbs.map((crumb) => ({
          label: crumb.label,
          ...(crumb.href !== undefined
            ? {
                href: crumb.href,
                // KEYBOARD FOCUS (caught by dashboard/page.a11y.test.tsx,
                // 2026-12-13): the library's BreadcrumbLink ships only
                // `transition-colors hover:text-foreground`, with no focus ring,
                // so the moment the Work crumb became a real link a keyboard user
                // could tab to it and see nothing. The `render` hook is the
                // library's own way to supply the element, and mergeProps folds
                // this className onto the anchor - so the ring lands on the link
                // itself rather than on a wrapper the audit would miss.
                render: (
                  <Link
                    href={crumb.href}
                    // `text-link` (2026-12-18, owner): a crumb that GOES somewhere must
                    // look like the app's other links, not like the muted trail it sits
                    // in. `--link` is the blue token; `--primary` is the navy one, and
                    // BreadcrumbLink ships no colour of its own, so this is the only
                    // colour on the anchor.
                    className="text-link focus-visible:ring-ring rounded-sm focus-visible:ring-2 focus-visible:outline-none"
                  />
                ),
              }
            : {}),
        }))}
      />
      {/*
        T-VISITS-MOBILE (2026-12-01): the title and the action row were forced
        into one line at every width. With three buttons in the action (Site
        Visits: Prev / Next / Schedule visit) that collapsed the title to a few
        pixels at 390px - measured `h1` width 0-14px, i.e. "Site Visits" and
        "Week of ..." both rendered as "S..." and "W...". Stacking below `sm`
        is the standard phone pattern and costs nothing on desktop, where the
        row stays exactly as it was.

        That stays the DEFAULT (`actionLayout="stacked"`), because it is the
        safe shape for any action width. Headers with a measurably narrow
        action opt into `actionLayout="inline"` instead - see the prop's note -
        and keep this one row on a phone (lead detail, owner 2026-12-09).
      */}
      {/* `mt-2`/`pb-2` and the row shape come from `rowClassName` above.
          `data-qa` on the row and the action wrapper is what the mobile audits
          measure (`leads-header-mobile-audit.spec.ts`): they compare the two
          boxes directly instead of inferring the layout from the class list,
          which is the mistake that let a "fixed" class list render stacked. */}
      <div className={rowClassName} data-qa="page-header-row">
        <div className="min-w-0">
          <Heading as="h1" className="truncate">
            {title}
          </Heading>
          {/*
 T-DASH-MOBILE (2026-09-16): clamped to two lines on touch widths.
 The dashboard's manager subtitle ("Your team's queue and anything
 awaiting approval, Demo Owner.") runs to two full lines at 320px,
 and every line up here pushes the first actionable queue row further
 below the fold - measured at 564px of a 568px viewport, i.e. the
 queue was effectively invisible on a small phone on first paint.
 `line-clamp-2` keeps the sentence readable where there is room and
 stops it dominating where there is not.
 */}
          {subtitle !== undefined && subtitle !== null ? (
            <p className="text-muted-foreground mt-0.5 line-clamp-2 text-sm">{subtitle}</p>
          ) : null}
        </div>
        {action !== undefined && action !== null ? (
          <div className={actionClassName} data-qa="page-header-action">
            {action}
          </div>
        ) : null}
      </div>
    </div>
  );
}
