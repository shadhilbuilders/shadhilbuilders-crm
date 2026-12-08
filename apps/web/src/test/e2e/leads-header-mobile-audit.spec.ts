// Real-browser mobile audit of the lead detail page header (2026-12-09).
//
// WHY THIS EXISTS: the vitest suite renders PageHeader in jsdom, which has no
// layout engine - every element reports zero size, so nothing about the row
// shape is assertable there. `PageHeader.test.tsx` can only assert the CLASSES
// it emits, and a class list that looks right can still render stacked (the
// visits audit caught exactly that: a fix that stacked the outer wrapper while
// the filter stayed a sibling inside it). This file measures the boxes.
//
// WHAT IT GUARDS: the lead detail header is "Lead" plus Edit and Delete. That
// is ~156px of buttons beside a one-word title, so the header keeps them on ONE
// row at every width (`actionLayout="inline"`) instead of spending a second row
// on a phone (`stacked`, the PageHeader default - correct for the three-wide
// Site Visits header, see `visits-mobile-audit.spec.ts`).
//
// The measured facts, at 320/360/390 and one narrow desktop width:
//   * title and action share a row - their vertical centres agree. This is the
//     assertion jsdom cannot make and the one that fails if the prop is
//     dropped or the class is reverted to `flex-col`.
//   * the row does NOT cost a second line: action height + gaps stay under the
//     title line, i.e. the header's total height does not grow relative to the
//     title alone.
//   * the title is NOT clipped - at 320px the row is tight, and clipping the
//     record's own page title to keep a button wide is the wrong trade.
//   * both buttons keep their full size and a single-line label - a compressed
//     box or a wrapped label is how `flex-1` / a missing `shrink-0` shows up.
//   * nothing overhangs the right edge.
//
// The delete assertion assumes the shared session is the demo OWNER, which is
// the only role that sees Delete here (same gate as the inbox).
//
// RUN:  npx playwright test src/test/e2e/leads-header-mobile-audit.spec.ts --project=chromium --reporter=list
// REQS: dev servers up (web :3000, backend :8080), the seeded demo user, and at
//       least one lead in the demo project's inbox.

import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { gotoApp } from './helpers';

const LEADS = '/demo/projects/demo-villas/leads';

/**
 * Device widths to measure. 320 is the narrowest in use (iPhone SE 1st gen /
 * Fold outer screen) and is the case this layout was chosen for; 768 is a
 * `sm`-and-up width, where a regression to `flex-col` would otherwise go
 * unnoticed by the phone-only cases.
 */
const VIEWPORTS: ReadonlyArray<{ w: number; h: number; label: string }> = [
  { w: 320, h: 568, label: '320x568 (SE1 / Fold outer)' },
  { w: 360, h: 640, label: '360x640 (common Android)' },
  { w: 390, h: 844, label: '390x844 (iPhone 14)' },
  { w: 768, h: 1024, label: '768x1024 (tablet)' },
];

/**
 * Open the inbox and follow the first lead, returning the URL it landed on.
 *
 * Why not a constant id: leads are upserted by the demo provisioner and every
 * run of `demo-flow.spec.ts` creates more, so an id copied from one database
 * exists only in that database. Clicking the first row is what a person does
 * and works anywhere the seed has run. Same reasoning as `openSiteUnit`.
 */
async function openFirstLead(page: Page): Promise<string> {
  await gotoApp(page, LEADS);
  const firstLead = page.locator('[data-qa=data-table-row] a[href*="/leads/"]').first();
  await firstLead.waitFor({ state: 'visible', timeout: 45_000 });
  const href = await firstLead.getAttribute('href');
  if (href === null) throw new Error('the first lead row rendered a link with no href');
  await gotoApp(page, href);
  return href;
}

/**
 * Layout facts for the lead detail header as it currently renders.
 *
 * Waits on the header's own action, never a fixed delay: Edit renders as soon
 * as the lead query resolves, and measuring before that compares the title
 * against an action row that does not exist yet.
 */
async function audit(page: Page) {
  await page.locator('[data-qa="lead-edit-button"]').first().waitFor({ timeout: 45_000 });

  return page.evaluate(() => {
    const vw = window.innerWidth;
    // Two helpers, on purpose: `rect` is total (a rendered element always has a
    // box), `box` is nullable. Spreading a nullable helper into an object literal
    // makes every field optional in TS, which is how the first version of this
    // audit produced `centreY: number | undefined` and a type error at the
    // comparisons below.
    const rect = (el: Element) => {
      const r = el.getBoundingClientRect();
      return {
        left: Math.round(r.left),
        top: Math.round(r.top),
        right: Math.round(r.right),
        bottom: Math.round(r.bottom),
        width: Math.round(r.width),
        height: Math.round(r.height),
        centreY: Math.round(r.top + r.height / 2),
      };
    };
    const box = (el: Element | null) => (el ? rect(el) : null);

    const overflowing: string[] = [];
    for (const el of Array.from(document.querySelectorAll('main *'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // The off-canvas sidebar sits left of 0 by design and is outside `main`;
      // a right overhang is the sideways-scroll defect.
      if (r.right > vw + 1) {
        overflowing.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-qa') ?? ''}]`);
      }
    }

    const h1 = document.querySelector('main h1');
    const action = document.querySelector('[data-qa="page-header-action"]');
    const row = document.querySelector('[data-qa="page-header-row"]');
    const edit = document.querySelector('[data-qa="lead-edit-button"]');
    const del = document.querySelector('[data-qa="lead-delete-button"]');
    // A squeezed button clips its own label before it changes height, so the
    // clip flag is the direct signal; height and width are the corroboration.
    const clippedBox = (el: Element | null) =>
      el ? { ...rect(el), clipped: el.scrollWidth > el.clientWidth + 1 } : null;

    return {
      vw,
      scrollWidth: document.documentElement.scrollWidth,
      overflowing,
      title: h1
        ? {
            text: (h1 as HTMLElement).innerText.trim(),
            ...rect(h1),
            // A truncating title reports scrollWidth > clientWidth; that is the
            // clip, and it is what `truncate` is there to do when it must.
            clipped: h1.scrollWidth > h1.clientWidth + 1,
          }
        : null,
      row: box(row),
      action: box(action),
      edit: clippedBox(edit),
      delete: clippedBox(del),
    };
  });
}

for (const phone of VIEWPORTS) {
  test.describe(`lead detail header - ${phone.label}`, () => {
    test.use({ viewport: { width: phone.w, height: phone.h }, hasTouch: true });

    // The shared storageState already carries the demo OWNER's session, so no
    // `login()` here - a per-test sign-in is the flakiest thing in a suite that
    // runs against one `next dev` (see auth.setup.ts).
    test.beforeEach(async ({ page }) => {
      await openFirstLead(page);
    });

    test('keeps Edit and Delete on the title row, not stacked below it', async ({ page }) => {
      const m = await audit(page);
      expect(m.title, 'the lead page must render an h1').not.toBeNull();
      expect(m.title?.text).toBe('Lead');
      expect(m.action, 'the header must render an action row').not.toBeNull();
      expect(m.edit, 'the Edit action must render').not.toBeNull();
      expect(m.delete, 'the Delete action must render for the demo OWNER').not.toBeNull();

      // ONE ROW. Same vertical centre within rounding is the assertion that the
      // action did not wrap onto its own line - which is exactly what the
      // `stacked` default does below `sm`.
      expect(
        Math.abs(m.action!.centreY - m.title!.centreY),
        `the action sits at y=${m.action!.centreY}, the title at y=${m.title!.centreY} - they are on separate lines`,
      ).toBeLessThanOrEqual(6);

      // ...and side by side, action to the right of the title.
      expect(m.action!.left).toBeGreaterThan(m.title!.left);

      // Both buttons share a line too, so a wrapped action does not sneak past
      // the row check by centring two stacked buttons on the title.
      expect(Math.abs(m.edit!.centreY - m.delete!.centreY)).toBeLessThanOrEqual(1);
    });

    test('does not spend a second row on the header', async ({ page }) => {
      const m = await audit(page);
      expect(m.row, 'the header row must render').not.toBeNull();

      // The row is one line tall when the action shares it. `stacked` makes it
      // at least title + gap + button tall, so compare the row against the
      // title's own line box with room for padding, not a guessed pixel value.
      const oneLine = Math.max(m.title!.height, m.action!.height) + 8;
      expect(
        m.row!.height,
        `the header row is ${m.row!.height}px tall, more than one line (${oneLine}px) - the action wrapped`,
      ).toBeLessThanOrEqual(oneLine);
    });

    test('renders the page title in full, not clipped by the buttons', async ({ page }) => {
      const m = await audit(page);
      // "Lead" is four characters. If the action squeezes the title box below
      // its content width the header is a lie about which page you are on.
      expect(m.title?.clipped, 'the page title is being truncated').toBe(false);
      expect(m.title?.width ?? 0).toBeGreaterThan(0);
    });

    test('fits the viewport with nothing pushed sideways', async ({ page }) => {
      const m = await audit(page);
      expect(m.overflowing, 'elements overhanging the right edge').toEqual([]);
      expect(m.scrollWidth).toBeLessThanOrEqual(m.vw + 1);
      expect(m.action!.right).toBeLessThanOrEqual(m.vw + 1);
      expect(m.action!.left).toBeGreaterThanOrEqual(-1);
    });

    test('keeps both actions at their full button size, not squeezed', async ({ page }) => {
      const m = await audit(page);
      // The assertion is that sharing a row with the title did NOT compress
      // them: a `flex-1` or a missing `shrink-0` shrinks the button, and the
      // first thing to give is the label - it clips (scrollWidth past
      // clientWidth) or wraps, which changes the height. So this checks the
      // clip flag, the intrinsic height, and equal heights between the pair.
      //
      // The height is 28px because these are `size="sm"` buttons and `sm` is
      // `h-7` in @paalstack/react-ui 1.7.2 - measured, not assumed: CI reported
      // 28 against an earlier version of this test that guessed 32. A 44px
      // touch target is a separate concern, and a real gap in the design
      // system, not something this header chooses to fix.
      for (const [name, box] of [
        ['Edit', m.edit],
        ['Delete', m.delete],
      ] as const) {
        expect(box, `${name} must render`).not.toBeNull();
        expect(box!.clipped, `${name} is clipping its own label`).toBe(false);
        expect(box!.height, `${name} is ${box!.height}px tall`).toBeGreaterThanOrEqual(28);
        // WCAG 2.2 AA (2.5.8) target size is 24x24 CSS px; under that the header
        // is a phone-only usability bug rather than a style preference.
        expect(box!.width, `${name} is ${box!.width}px wide`).toBeGreaterThanOrEqual(24);
      }
      // Equal heights: a button that wrapped its label would grow taller than
      // its neighbour and break the single-line row.
      expect(Math.abs(m.edit!.height - m.delete!.height)).toBeLessThanOrEqual(1);
    });
  });
}

// The navigation itself must not be what fails the audit: if the inbox has no
// rows to follow, say so once, clearly, instead of timing out inside a layout
// assertion that then reads like a header bug.
test('the inbox offers a lead to open', async ({ page }) => {
  const href = await openFirstLead(page);
  expect(href).toMatch(/\/leads\/[a-z0-9]+$/);
  expect(href).not.toMatch(/\/leads\/new$/);
  await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible({
    timeout: 45_000,
  });
});
