// Call-back round trip (2026-12-18): prove the owner's two asks in a real browser
// against a real backend and a real database.
//
//   1. a rep can move a lead to Call back WITH a date, and the promise appears on
//      the dashboard under the follow-up lists;
//   2. when the promised moment passes, the reminder cron pages the people
//      responsible (in-app row plus the web push that rides the same emit), exactly
//      once.
//
// The appointment is deliberately set a few minutes in the PAST: that is the only way
// to make the cron fire without waiting for a future clock in a test. The UI allows it
// because a rep recording "the customer asked for 4pm" at 4:10pm is a real case.
//
// AUTH comes from the project's `storageState` (`src/test/e2e/.auth/demo.json`, written
// by auth.setup.ts), so this spec runs WITH the setup project. Signing in again inside
// the test was both slower and the reason a later POST hung: the extra login round trip
// re-rendered the app shell while the request context was mid-flight.
import { expect, test } from '@playwright/test';

import { NAV } from './helpers';

// A cold Turbopack compile of the lead page takes ~120s on the dev box, well past the
// 45s navigationTimeout the shared config sets. Raised HERE rather than globally, and
// through the supported knob: `page.goto` must keep passing NAV (the repo's convention
// test enforces it, because a goto that waits for `load` hangs on an authenticated page).
test.use({ navigationTimeout: 180_000 });

const PROJECT = '/demo/projects/demo-villas';
/** Project.id for the demo org's only project (scripts/setup-demo-user.ts). */
const PROJECT_ID = 'tnvhme2fxh92kxrrjmrvokip';

/** `datetime-local` wants `YYYY-MM-DDTHH:mm` in the browser's zone. */
function localDatetime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

test('a call back lands on the dashboard and its reminder reaches them once', async ({
  page,
  request,
}) => {
  // Dev-mode route compiles on this box run into the default 60s cap; the work itself is
  // two navigations, a transition, and one cron tick plus a duplicate check.
  test.setTimeout(300_000);
  const leadName = `E2E Callback ${Date.now()}`;

  // ---- 0. The stored session must be live ----------------------------------------
  // A stale storageState would otherwise surface as a hanging POST three steps later.
  const session = await request.get(`/api/bff/leads?limit=1&projectId=${PROJECT_ID}`, {
    timeout: 60_000,
  });
  expect(session.status(), 'the demo session in src/test/e2e/.auth/demo.json is stale').toBe(200);

  // ---- 1. Create a lead through the API so the row is real server state ----------
  const created = await request.post('/api/bff/leads', {
    data: {
      name: leadName,
      phone: `9${String(Date.now()).slice(-9)}`,
      source: 'WEBSITE',
      projectId: PROJECT_ID,
    },
    timeout: 60_000,
  });
  expect(created.status(), await created.text()).toBe(201);
  const lead = (await created.json()) as { id: string };

  // ---- 2. Move it to Call back with a date, in the UI ----------------------------
  await page.goto(`${PROJECT}/leads/${lead.id}`, NAV);
  // The lead page must render before the panel's drawer is clickable.
  await expect(page.locator('[data-qa="lead-action-panel"]')).toBeVisible({ timeout: 120_000 });

  // The panel opens the Call back drawer; then the appointment field is the whole
  // content of that state, so it must be there before anything is submitted.
  await page.locator('[data-qa="transition-to-CALL_BACK"]').click();
  const when = page.locator('[data-qa="transition-follow-up"]');
  await expect(when).toBeVisible({ timeout: 30_000 });

  // Five minutes ago: proves the reminder path without waiting for a clock.
  const dueAt = new Date(Date.now() - 5 * 60 * 1000);
  await when.fill(localDatetime(dueAt));

  // Wait on the REQUEST, not on a word that also appears on the button that opened the
  // drawer. Asserting /Call back/ matched the panel's own label and passed while the
  // transition had not been sent at all - an assertion has to be able to fail.
  const [transition] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().includes(`/leads/${lead.id}/transition`) && r.request().method() === 'POST',
      { timeout: 60_000 },
    ),
    page.locator('[data-qa="transition-confirm"]').click(),
  ]);
  expect(transition.status()).toBe(201);

  // And the row really moved: read the payload rather than the screen.
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/bff/leads/${lead.id}`, { timeout: 30_000 });
        if (!res.ok()) return `HTTP ${res.status()}`;
        const body = (await res.json()) as { status?: string; followUpAt?: string | null };
        return `${body.status}|${body.followUpAt === null ? '' : 'has-date'}`;
      },
      { timeout: 60_000, intervals: [2_000] },
    )
    .toBe('CALL_BACK|has-date');

  // ---- 3. The dashboard lists the promise ----------------------------------------
  await page.goto(`${PROJECT}/dashboard`, NAV);
  // All: everything outstanding, which is where a manager looks.
  await expect(page.locator('[data-qa="follow-ups-all-row"]', { hasText: leadName })).toHaveCount(
    1,
    { timeout: 120_000 },
  );
  // Today: the same promise, because it is due inside the operator's day. A promise that
  // has come due is the most urgent row, not a yesterday problem.
  await expect(page.locator('[data-qa="follow-ups-today-row"]', { hasText: leadName })).toHaveCount(
    1,
    { timeout: 60_000 },
  );

  // ---- 4. The cron pages the people responsible, once ----------------------------
  // The audience is the lead owner plus the team manager, DE-DUPLICATED: in the demo
  // data one person holds both seats, so the honest expectation here is exactly ONE
  // row. The two-different-people case is pinned in
  // apps/backend/src/follow-up-reminders/follow-up-reminders.service.test.ts.
  //
  // Once, not twice: the settle time below gives a duplicate reminder on the following
  // tick the chance to appear.
  const followUpRows = async (): Promise<Array<{ leadId?: string; title?: string }>> => {
    const res = await request.get(
      `/api/bff/notifications?projectId=${PROJECT_ID}&typePrefix=lead.follow_up&limit=50`,
      { timeout: 30_000 },
    );
    if (!res.ok()) throw new Error(`notifications HTTP ${res.status()}`);
    const body = (await res.json()) as { rows?: Array<{ leadId?: string; title?: string }> };
    return (body.rows ?? []).filter((n) => n.leadId === lead.id);
  };

  await expect
    .poll(async () => (await followUpRows()).length, { timeout: 150_000, intervals: [5_000] })
    .toBe(1);

  const [reminder] = await followUpRows();
  // "Call back E2E Callback 123 on 19 Dec at 06:30 pm" - the day is always named,
  // because a reminder can arrive for tomorrow's appointment, and the time is IST
  // because that is where the person reading it is standing.
  expect(reminder?.title ?? '').toMatch(/^Call back .+ on \d{2} \w{3} at \d{2}:\d{2} (am|pm)$/);

  // A second tick must not page again. 70s covers one more cron tick.
  await page.waitForTimeout(70_000);
  expect((await followUpRows()).length).toBe(1);
});
