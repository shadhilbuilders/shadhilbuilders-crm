// PageHeader - the title/action row shape.
//
// The row used to be one line at every width, which broke the Site Visits
// header (three wide buttons squeezed the title to an ellipsis -
// T-VISITS-MOBILE, 2026-12-01). It now stacks below `sm` by DEFAULT, and a
// header whose action is measurably narrow opts into `actionLayout="inline"`
// to stay on a single row at every width (lead detail, 2026-12-09).
//
// jsdom has no layout engine, so these assert the CLASSES that produce the
// shape rather than a measured box. The real-browser instrument for this header
// is `leads-header-mobile-audit.spec.ts` (the inline case, measured at
// 320/360/390/768) plus `visits-mobile-audit.spec.ts` (the stacked default).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { OrganizationProvider, ProjectProvider } from '@/lib/tenant-context';

import { PageHeader } from './PageHeader';

/** The row that holds the title block and the action. */
function rowClasses(html: string): string {
  const match = html.match(/<div class="((?:mt-2 )[^"]*)"/);
  if (match === null) throw new Error(`no header row found in: ${html}`);
  return match[1]!;
}

/** The wrapper around the action, when the header has one. */
function actionWrapperClasses(html: string): string {
  const match = html.match(/<div class="((?:flex[^"]*items-center[^"]*))"[^>]*>/);
  if (match === null) throw new Error(`no action wrapper found in: ${html}`);
  return match[1]!;
}

describe('PageHeader', () => {
  it('renders the title as the page h1', () => {
    const html = renderToStaticMarkup(<PageHeader title="Lead" />);
    expect(html).toContain('<h1');
    expect(html).toContain('Lead');
  });

  it('stacks the action under the title below `sm` by default', () => {
    const html = renderToStaticMarkup(
      <PageHeader title="Site Visits" action={<button type="button">Schedule visit</button>} />,
    );
    const row = rowClasses(html);
    // Stacks on a phone: a bare `flex-row` would undo the direction, so only
    // the `sm:`-prefixed one may appear.
    expect(row.split(/\s+/)).toContain('flex-col');
    expect(row.split(/\s+/)).not.toContain('flex-row');
    // ...and returns to one line from `sm` up, unchanged from before.
    expect(row).toContain('sm:flex-row');
  });

  it('keeps the action on the title row at every width when inline', () => {
    const html = renderToStaticMarkup(
      <PageHeader
        title="Lead"
        actionLayout="inline"
        action={<button type="button">Edit</button>}
      />,
    );
    const row = rowClasses(html);
    // One row at the base width: a bare `flex-row` and no stacking class.
    expect(row.split(/\s+/)).toContain('flex-row');
    expect(row.split(/\s+/)).not.toContain('flex-col');
    expect(row).toContain('items-center');
    expect(row).toContain('justify-between');
  });

  it('does not let an inline action shrink or wrap', () => {
    const html = renderToStaticMarkup(
      <PageHeader
        title="Lead"
        actionLayout="inline"
        action={<button type="button">Edit</button>}
      />,
    );
    const action = actionWrapperClasses(html);
    // `shrink-0` at every width: a title that hogs the row must not clip the
    // buttons, and `flex-nowrap` keeps Edit and Delete side by side.
    expect(action).toContain('shrink-0');
    expect(action).toContain('flex-nowrap');
  });

  it('still lets the stacked-action header wrap a long action', () => {
    const html = renderToStaticMarkup(
      <PageHeader title="Site Visits" action={<button type="button">Schedule visit</button>} />,
    );
    const action = actionWrapperClasses(html);
    expect(action).toContain('flex-wrap');
    expect(action).not.toContain('flex-nowrap');
  });

  it('renders no action wrapper when the page has no action', () => {
    const html = renderToStaticMarkup(<PageHeader title="Feedback" />);
    expect(html).not.toContain('items-center gap-2');
    expect(html).not.toContain('data-qa="page-header-action"');
  });

  // The mobile audits locate these two boxes by `data-qa`. Renaming either hook
  // silently disarms `leads-header-mobile-audit.spec.ts` (the locator waits, the
  // wait times out, and the failure reads like a layout bug), so pin them here.
  it('exposes the row and action hooks the mobile audits measure', () => {
    const html = renderToStaticMarkup(
      <PageHeader title="Lead" action={<button type="button">Edit</button>} />,
    );
    expect(html).toContain('data-qa="page-header-row"');
    expect(html).toContain('data-qa="page-header-action"');
  });

  // OWNER, 2026-12-13: "when user click work, redirect them to the dashboard
  // page". The crumb is the way back to the project, so it has to be a link on
  // every work page - and it must stay a plain label on an org-level page, where
  // there is no project dashboard to point at.
  it('links the Work crumb to the project dashboard', () => {
    const html = renderToStaticMarkup(
      <OrganizationProvider organization={{ id: 'org-1', name: 'Org', slug: 'demo' }}>
        <ProjectProvider project={{ id: 'proj-1', name: 'Proj', slug: 'demo-villas' }}>
          <PageHeader title="Lead Inbox" />
        </ProjectProvider>
      </OrganizationProvider>,
    );
    expect(html).toContain('href="/demo/projects/demo-villas/dashboard"');
    // A keyboard user has to be able to SEE the focus. The library's
    // BreadcrumbLink ships no focus ring, so the crumb supplies its own on the
    // anchor - asserted here because the a11y audit only covers the dashboard.
    const anchor =
      html.match(/<a[^>]*href="\/demo\/projects\/demo-villas\/dashboard"[^>]*>/)?.[0] ?? '';
    expect(anchor).toContain('focus-visible:ring');
    // OWNER, 2026-12-18: "add text-link class for breadcrumb clickable item". A crumb
    // that navigates is a link, so it carries the app's link colour. The library's
    // BreadcrumbLink ships only `hover:text-foreground`, so without this the only
    // clickable thing in the trail looked like the muted current page beside it.
    expect(anchor).toContain('text-link');
  });

  it('keeps the Work crumb as a label outside a project', () => {
    const html = renderToStaticMarkup(
      <OrganizationProvider organization={{ id: 'org-1', name: 'Org', slug: 'demo' }}>
        <PageHeader title="Feedback" />
      </OrganizationProvider>,
    );
    expect(html).not.toContain('href="/dashboard"');
    expect(html).toContain('Work');
  });
});
