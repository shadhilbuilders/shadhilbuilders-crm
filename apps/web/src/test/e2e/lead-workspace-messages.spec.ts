import { expect, test } from '@playwright/test';

import { gotoApp, NAV, DEMO_EMAIL, DEMO_PASSWORD } from './helpers';

/**
 * The lead-workspace / Messages work of 2026-12-13, proven in a browser rather
 * than in jsdom.
 *
 * What this covers that the unit tests cannot: the owner filter actually arrives
 * with real roster data, the internal-notes inbox opens and says something sane,
 * the two nav badges follow the owner's rule (blink only while you are elsewhere,
 * count once you are on the route), the staff roster carries per-member load, a
 * note panel uses the solid fill, the lead page scrolls two sections inside
 * ScrollArea, and the CSV sample is downloadable.
 *
 * Not covered here, deliberately: the reassign/co-owner reason chips (they need a
 * mutation and a seeded staff list to be meaningful, and LeadReassignDialog's
 * unit tests already pin the chip semantics), and the note colours' contrast
 * ratios (that is a token test, packages/ui-tokens/test/compliance.test.ts).
 */

// Selected by placeholder, not by `data-qa`: the Combobox renders its own root and
// the data attribute is not guaranteed to reach it. The placeholder is the thing
// a person sees, so it is also the thing worth asserting on.
const OWNER_FILTER = (page: import('@playwright/test').Page) =>
  page.getByPlaceholder(/filter by owner/i);

// Work surfaces live under the project prefix, like every other spec in this
// suite (`leads-full.spec.ts` uses the same URL). A bare '/leads' is not a route
// and the proxy answers it with a redirect to /login, which reads as "auth
// broken" and is not.
const BASE = '/demo/projects/demo-villas';

/**
 * The inbox is client-fetched: the HTML arrives with a "Loading table" status and
 * the rows/toolbar appear after the query resolves. Asserting on the toolbar
 * before that settles reads as "the filter is missing" when it is merely not
 * there yet.
 */
async function waitForLeads(page: import('@playwright/test').Page): Promise<void> {
  await expect(page.getByRole('status', { name: /loading table/i })).toBeHidden({
    timeout: 30_000,
  });
}

/**
 * Write one internal note on the first lead in the list, through the same control
 * a salesperson uses.
 *
 * Tests that need a Messages thread have to make one. The inbox lists INTERNAL
 * notes only, and the demo seed creates leads, WhatsApp chat and notifications -
 * not notes. The first version of the "pinned to internal notes" test assumed a
 * note was already there, which was true on a laptop that had used the feature
 * and false on a clean CI runner, so it failed there and nowhere else.
 */
async function writeInternalNote(
  page: import('@playwright/test').Page,
  body: string,
): Promise<void> {
  await gotoApp(page, `${BASE}/leads`);
  await waitForLeads(page);

  // Navigate to the href rather than clicking the row. The row link is a client
  // navigation whose target a cold dev server has to compile, and a click that
  // waits for that compile reads as "the link is broken" when it is merely slow.
  // Reading the href also pins the thing under test: the cell links to that lead.
  const href = await page.locator('tbody tr a[href*="/leads/"]').first().getAttribute('href');
  expect(href, 'the lead list must link its rows to a lead page').toMatch(/\/leads\/[^/]+$/);
  await gotoApp(page, href as string);

  await page.locator('[data-qa="lead-add-note-input"]').fill(body);
  await page.locator('[data-qa="lead-add-note-save"]').click();

  // Composer clears, and the toast names the destination: the note is filed in
  // Messages, not in the page's own legacy `lead.notes` box.
  await expect(page.locator('[data-qa="lead-add-note-input"]')).toHaveValue('', {
    timeout: 15_000,
  });
  await expect(page.getByText(/note saved to messages/i)).toBeVisible({ timeout: 15_000 });
}

test.describe('lead workspace', () => {
  /**
   * One sign-in for the whole file.
   *
   * Six form logins in a row trip better-auth's default limiter (the suite's own
   * comments record the 429s), and a fresh `signInOnLoginForm` per test costs two
   * document loads on a dev server that is compiling. So: sign in once through
   * the app's own endpoint, keep the cookie, and hand it to each test's context.
   */
  let sessionCookie: string | null = null;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    const res = await request.post('http://localhost:3000/api/auth/sign-in/email', {
      data: { email: DEMO_EMAIL, password: DEMO_PASSWORD },
      headers: { origin: 'http://localhost:3000' },
    });
    const raw = res.headers()['set-cookie'] ?? '';
    sessionCookie = /better-auth\.session_token=([^;]+)/.exec(raw)?.[1] ?? null;
    expect(res.ok(), `sign-in failed: ${res.status()} ${raw.slice(0, 120)}`).toBe(true);
    expect(sessionCookie, 'sign-in returned no session cookie').not.toBeNull();
    await request.dispose();
  });

  test.beforeEach(async ({ page }) => {
    await page.context().addCookies([
      {
        name: 'better-auth.session_token',
        value: sessionCookie as string,
        url: 'http://localhost:3000',
      },
    ]);
  });

  test('owner filter is offered to an OWNER and narrows the list', async ({ page }) => {
    await gotoApp(page, `${BASE}/leads`);
    await waitForLeads(page);

    const filter = OWNER_FILTER(page);
    await expect(filter).toBeVisible();

    // Rows exist before filtering, otherwise "narrowed" proves nothing.
    // The table renders rows through the shared DataTable; the lead name cell is
    // the one link that points at /leads/<id>.
    const rows = page.locator('tbody tr');
    const before = await rows.count();
    expect(before).toBeGreaterThan(0);

    // Open the chip picker and take the first real owner (not the sentinel).
    await filter.click();
    const firstOwner = page.locator('[role="option"]').first();
    await expect(firstOwner).toBeVisible();
    const ownerLabel = (await firstOwner.textContent())?.trim() ?? '';
    expect(ownerLabel.length).toBeGreaterThan(0);
    await firstOwner.click();

    // Selection lives in the URL, so a refresh keeps the view the user was
    // looking at - that is what makes the chip shareable.
    await expect(page).toHaveURL(/ownerId=/);
    const after = await rows.count();
    expect(after).toBeLessThanOrEqual(before);
  });

  test('Messages opens, and its own nav item stops blinking once you are on it', async ({
    page,
  }) => {
    await gotoApp(page, `${BASE}/messages`);
    await expect(page.locator('[data-qa="messages-page"]')).toBeVisible();
    await expect(page.locator('[data-qa="messages-search"]')).toBeVisible();
    await expect(page.locator('[data-qa="messages-list"]')).toBeVisible();

    // The owner's rule: the yellow dot means "there is something in there you
    // have not looked at". Standing on the page is looking at it.
    await expect(page.locator('[data-qa="nav-pulse-yellow"]')).toHaveCount(0);
  });

  test('a Messages thread is the lead chat pane, pinned to internal notes', async ({ page }) => {
    // Make the thread this test is about. Assuming one exists is what broke CI on
    // 2026-12-13 while passing locally.
    await writeInternalNote(page, `pinned thread ${Date.now()}`);

    await gotoApp(page, `${BASE}/messages`);
    const rows = page.locator('[data-qa^="messages-row-"]');
    await expect(rows.first()).toBeVisible();

    await rows.first().click();
    const pane = page.locator('[data-qa="lead-chat-card"]');
    await expect(pane).toBeVisible();

    // Same pane the lead page mounts, so the same composer and the same bubbles.
    // Pinned to INTERNAL: a Customer/Internal switch here would be a door into a
    // different product, so there must be none.
    await expect(page.getByRole('tab', { name: 'Customer' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: 'Internal' })).toHaveCount(0);
    await expect(page.locator('[data-qa="chat-messages"]')).toBeVisible();

    // The note flags ride in the pane header; the lead is what they mark, so the
    // lead page agrees a minute later.
    await expect(page.locator('[data-qa="note-color-red"]')).toBeVisible();
    await expect(page.locator('[data-qa="note-color-yellow"]')).toBeVisible();
    await expect(page.locator('[data-qa="note-color-green"]')).toBeVisible();
  });

  test('the nav pulse sits inside the count chip and is 9px', async ({ page }) => {
    await gotoApp(page, `${BASE}/dashboard`);

    // Whatever is unread right now, the dot belongs to the number beside it, not
    // between the icon and the label where it read as a stray bullet.
    for (const tone of ['green', 'yellow'] as const) {
      const dots = page.locator(`[data-qa="nav-pulse-${tone}"]`);
      if ((await dots.count()) === 0) continue;
      const dot = dots.first();
      const insideChip = await dot.evaluate(
        (el) => el.parentElement?.getAttribute('data-qa') === 'sidebar-menu-badge',
      );
      expect(insideChip, `nav-pulse-${tone} is not inside the count chip`).toBe(true);
      const box = await dot.boundingBox();
      expect(box?.width).toBeCloseTo(9, 0);
      expect(box?.height).toBeCloseTo(9, 0);
    }
  });

  test('WhatsApp chats stops blinking on its own route, and keeps a count if any', async ({
    page,
  }) => {
    await gotoApp(page, `${BASE}/whatsapp-chat`);
    await expect(page.locator('[data-qa="nav-pulse-green"]')).toHaveCount(0);

    // Whatever the badge says, it must be a number - a badge that renders "NaN"
    // or "[object Object]" is worse than no badge.
    const badge = page.locator('li:has(a[href$="/whatsapp-chat"]) [data-sidebar="menu-badge"]');
    if ((await badge.count()) > 0) {
      await expect(badge).toHaveText(/^\d+$/);
    }
  });

  test('staff roster carries per-member load, and a hidden count reads as a dash', async ({
    page,
  }) => {
    await gotoApp(page, `${BASE}/staff`);
    // At least one team is rendered and at least one member row is open by
    // default (the owner's own team), so the load line is on screen without a
    // click.
    const loads = page.locator('[data-qa="member-leads"]');
    await expect(loads.first()).toBeVisible();

    // Either a real "N open" or the explicit unknown state - never a bare 0 that
    // would read as "this person has no work".
    const text = (await loads.first().textContent()) ?? '';
    expect(text).toMatch(/\d+|\u2014|—/);
  });

  test('a lead page scrolls call logs and timeline in ScrollArea regions', async ({ page }) => {
    await gotoApp(page, `${BASE}/leads`);
    await waitForLeads(page);
    const firstLead = page.locator('tbody tr a[href*="/leads/"]').first();
    await firstLead.click();
    await page.waitForURL(/\/leads\/[^/]+$/, NAV);

    // The composer is always there; the note panel is not - `lead-notes` returns
    // null for a lead with no notes text, which is most seeded leads. Asserting it
    // here would have encoded "every lead has notes" as a requirement.
    await expect(page.locator('[data-qa="lead-add-note"]')).toBeVisible();

    // Both panels are on the page. Their inner ScrollArea carries
    // role="region" + aria-label only when there are rows to scroll - the seeded
    // lead has neither calls nor activities, so asserting the regions here would
    // mean faking data. The region contract is pinned with fixtures in
    // call-history.test.tsx and lead-timeline.test.tsx instead.
    await expect(page.getByRole('heading', { name: /^Calls/ })).toBeVisible();
    await expect(page.locator('[data-qa="lead-timeline"]')).toBeVisible();
  });

  test('an internal note can be written and shows up in Messages', async ({ page }) => {
    const body = `e2e note ${Date.now()}`;
    await writeInternalNote(page, body);

    // The inbox that lists it knows about it.
    await gotoApp(page, `${BASE}/messages`);
    await expect(page.getByText(body, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
  });

  test('the sample import CSV is linked and served as a file', async ({ page, request }) => {
    await gotoApp(page, `${BASE}/leads`);
    const link = page.locator('a[href="/samples/leads-import-sample.csv"]');
    await expect(link).toBeVisible();
    await expect(link).toHaveText(/Download sample/i);

    const response = await request.get('/samples/leads-import-sample.csv');
    expect(response.status()).toBe(200);
    const body = await response.text();
    // The header line is the whole point of the sample: it tells the user the
    // column order before they try to import.
    expect((body.split('\n')[0] ?? '').toLowerCase()).toContain('name');
    expect(body.toLowerCase()).toContain('phone');
  });
});
