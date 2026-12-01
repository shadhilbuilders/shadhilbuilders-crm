// The visits calendar must open on the month of TODAY (2026-12-01).
//
// THE BUG: the page anchored the calendar on `startOfWeek(today)`. On any day
// where the Monday-start week began in the previous month, the calendar opened
// on that previous month. Tue 1 Dec 2026 is exactly that: the week starts Mon
// 30 Nov, so Visits opened on "November 2026" with 0 events while the operator's
// December visits existed and were invisible. Three e2e specs went red on the
// same morning and all three messages described the date, not the feature
// ("demo project has no CLOSED visit in the visible month", "Demo Meera" missing,
// "calendar moved from November to December").
//
// WHY A FROZEN CLOCK: the failure is a boundary-day bug, so a spec that runs on
// the real clock can only catch it on ~6 days a month - and would pass 24 days
// out of 31 while the bug is fully present. `page.clock.setFixedTime` makes the
// boundary reproducible on every run.
//
// RUN: npx playwright test src/test/e2e/visits-open-month.spec.ts --project=chromium --reporter=list
// REQS: dev servers up + seeded demo user.
import { expect, test } from '@playwright/test';

import { gotoApp, login, monthLabel, visibleMonthLabel } from './helpers';

const VISITS = '/demo/projects/demo-villas/visits';

/**
 * The 1st of the next month whose first day is NOT a Monday.
 *
 * A month that starts on a Monday has its week-start inside itself, so it is
 * not a boundary case - the bug cannot show there. Moving forward means the
 * frozen date never lands in the past, which keeps the signed-in session and
 * any expiry check on the page valid.
 */
function firstOfMonthThatStartsMidWeek(now: Date = new Date()): Date {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12, 0, 0));
  // 1 = Monday in getUTCDay().
  if (month.getUTCDay() === 1) month.setUTCMonth(month.getUTCMonth() + 1);
  return month;
}

test.describe('visits calendar opens on the current month', () => {
  test("opens on today's month even when the week began in the previous one", async ({ page }) => {
    const frozen = firstOfMonthThatStartsMidWeek();
    // Before any navigation: login() and the page's useState(() => new Date())
    // both read the browser clock.
    await page.clock.setFixedTime(frozen);

    await login(page);
    await gotoApp(page, VISITS);
    await page
      .locator('[data-qa="calendar-prev"]')
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 });

    expect(
      await visibleMonthLabel(page),
      `on ${frozen.toISOString().slice(0, 10)} (a first-of-month that is not a Monday) ` +
        'the calendar must open on that month; opening on the previous one hides ' +
        'every visit the operator just created',
    ).toBe(monthLabel(frozen));

    // The week label still reports the week, which is what it is for - the fix
    // changed the ANCHOR, not the subtitle.
    const body = await page.evaluate(
      () => ((document.querySelector('main') ?? document.body) as HTMLElement).innerText,
    );
    expect(body, 'the header should still name the week').toMatch(/Week of \d{1,2} \w{3}/);
  });
});
