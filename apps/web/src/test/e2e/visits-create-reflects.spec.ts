// OWNER REPORT (2026-09-30): "If we create new visits it should reflect in site
// calendar immediately without refreshing."
//
// WHAT ACTUALLY FAILED, and this is why the spec asserts on the MONTH HEADER:
// the invalidate + refetch were already correct - a created visit DID reach the
// calendar. But the calendar only renders the month it is showing, and the fetch
// is scoped to weekStart..+7d. Booking a visit dated OUTSIDE the visible month
// therefore produced a correct refetch onto an EMPTY screen: the row existed, just
// off-view. From the user's chair that is indistinguishable from a failed create.
//
// So the assertion cannot be "the event count went up" - that passes only when the
// fixture date happens to land in the visible month, which is exactly the case
// that never needed fixing. It asserts the calendar MOVED to where the visit is.
//
// RUN: npx playwright test src/test/e2e/visits-create-reflects.spec.ts --project=chromium --reporter=list
// REQS: dev servers up + seeded demo user. Needs a lead in a schedulable state
//       (VISIT_REQUESTED / VISIT_SCHEDULED / RESCHEDULED).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { gotoApp, login, monthLabel, pinVisibleMonth, visibleMonthLabel } from './helpers';

const VISITS = '/demo/projects/demo-villas/visits';

/**
 * A seeded lead the schedule picker can offer (VISIT_SCHEDULED).
 *
 * The create API refuses a second OPEN visit on the same lead (409). This
 * spec used to click the first option and then cancel "Demo Arjun", who is
 * CONTACTED and never appears in the picker — so the visit it actually
 * booked stayed open and the next test (and every re-run) died in the dialog.
 */
const FIXTURE_LEAD = 'Demo Anjali';

/**
 * A visit date that is genuinely in the FUTURE and outside the current month.
 *
 * WHY THIS IS COMPUTED (fixed 2026-11-18): this used to be the literal
 * `'2026-11-15'`, described in a comment as "a date comfortably in the FUTURE".
 * That was true in the first half of November 2026 and false from the 16th
 * onward. `CreateSiteVisitDtoSchema` enforces
 * `scheduledFor must be in the future` (packages/api-types/src/visits.ts:99),
 * so the dialog correctly refused the booking and stayed open with a
 * validation alert - which is what the test then reported, as
 * "locator('[role=\"dialog\"]') expected 0, received 1".
 *
 * The failure had nothing to do with the behaviour under test, and it appeared
 * on every branch at once the moment the calendar rolled over. A date computed
 * from `now` cannot rot that way.
 *
 * Two properties are required and both are preserved:
 *   - outside the month the calendar currently shows, so the assertion that the
 *     calendar MOVES is meaningful (that is the whole point of the spec);
 *   - far enough ahead to stay outside that month even when the calendar is
 *     showing the NEXT one - hence +45 days rather than +7.
 */
function futureVisitDate(): { date: string; time: string } {
  const target = new Date();
  target.setUTCDate(target.getUTCDate() + 45);
  // Land MID-MONTH, not on whatever +45 days happens to hit.
  //
  // The calendar picks its month from the selected date, and the page's own
  // comment records why a near-boundary date is a trap: "the week containing
  // the 1st begins in the previous month, so a week-rounded value shows the
  // wrong month (measured - it landed on October for a 15 Nov booking)".
  // The first attempt at this fix used a bare +45, which on 2026-11-18 gave
  // 2027-01-02 - the second day of January, i.e. exactly the boundary case
  // that comment warns about. Pinning to the 15th keeps the date unambiguous
  // under any week-rounding, while staying well outside the current month.
  target.setUTCDate(15);
  return {
    date: target.toISOString().slice(0, 10),
    time: '10:00',
  };
}

/**
 * The calendar's month heading for an ISO date, e.g. '2026-12-30' -> 'December
 * 2026'. Matches the `MMMM YYYY` label visibleMonth() reads.
 *
 * Exists because the assertion that the calendar MOVED used to name the month
 * literally. Once the booked date became computed, that literal could no longer
 * hold - it was November-only by coincidence.
 */
function expectedMonthLabel(isoDate: string): string {
  const [year, month] = isoDate.split('-').map(Number);
  // UTC formatting, so the label cannot drift by a day under a negative offset.
  return monthLabel(new Date(Date.UTC(year!, month! - 1, 1)));
}

/**
 * The month the calendar is currently showing - the shared reader in
 * helpers.ts (`visibleMonthLabel`). It lives there because
 * visits-show-past-toggle.spec.ts needs the same reading and the same
 * pinning, and two copies drifted into two different tolerances.
 */

/**
 * Close the visits THIS spec booked, so repeated runs do not accumulate OPEN rows
 * in the demo project (they clutter the calendar and shift the data other specs
 * assert against).
 *
 * WHY CANCEL AND NOT DELETE: there is NO delete endpoint for a visit. `GET`,
 * `POST`, `PATCH :id/outcome` and `POST :id/reschedule` are the whole surface
 * (visits.controller.ts), so a `fetch(..., { method: 'DELETE' })` here would be a
 * silent no-op - which is worse than no cleanup, because it looks like it works.
 *
 * Cancelling is the strongest supported operation, and it is sufficient: a
 * CANCELLED visit is CLOSED, so it leaves the default calendar view entirely. The
 * row remains as a truthful record that the visit was created and cancelled -
 * which is also why this uses the API rather than reaching for the database.
 *
 * Best-effort by design: a cleanup failure must never mask a real assertion
 * failure, so nothing here throws.
 */
async function closeVisitsBookedBy(page: Page, leadName: string): Promise<void> {
  try {
    await page.evaluate(async (name: string) => {
      const listRes = await fetch('/api/bff/visits?limit=200', { credentials: 'include' });
      if (!listRes.ok) return;
      const body = (await listRes.json()) as {
        rows?: { id: string; leadName: string; status: string }[];
      };
      const open = (body.rows ?? []).filter(
        (r) => r.leadName === name && (r.status === 'SCHEDULED' || r.status === 'RESCHEDULED'),
      );
      for (const row of open) {
        await fetch(`/api/bff/visits/${row.id}/outcome`, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ visitId: row.id, outcome: 'CANCELLED', notes: '' }),
        }).catch(() => undefined);
      }
    }, leadName);
  } catch {
    // Never fatal - see the doc comment.
  }
}

test.describe('creating a visit reflects in the calendar without a refresh', () => {
  test.beforeEach(async ({ page }) => {
    test.setTimeout(180_000);
    await login(page);
    await gotoApp(page, VISITS);
    // Wait on the control, never networkidle: an open SSE stream means the
    // network never goes idle on this page.
    await page
      .locator('[data-qa="visits-show-past"]')
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 });
    // The toggle is server-rendered (visible pre-hydration); the calendar header
    // mounts only after hydration + the visits query, so wait for it before
    // interacting.
    await page
      .locator('[data-qa="calendar-prev"]')
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 });
    // Clear any OPEN visit left by a previous run before this test books one.
    await closeVisitsBookedBy(page, FIXTURE_LEAD);
  });

  // Undo the booking each test makes. The spec must be re-runnable and must not
  // leave open visits behind for the other test in this file.
  test.afterEach(async ({ page }) => {
    await closeVisitsBookedBy(page, FIXTURE_LEAD);
  });

  test('a visit dated in a LATER month moves the calendar to it', async ({ page }) => {
    // Start from the month of TODAY, explicitly. "The calendar moved" only
    // means something as a jump away from the month the operator starts on;
    // on a boundary day the page could otherwise open on the previous month
    // and the assertion would pass without the feature working.
    await pinVisibleMonth(page, monthLabel(new Date()));
    const monthBefore = await visibleMonthLabel(page);
    expect(monthBefore, 'fixture: calendar should show a month').not.toBe('(unknown)');

    await page.locator('[data-qa="schedule-visit-button"]').click();
    const dialog = page.locator('[role="dialog"]').first();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(600);

    await dialog.getByRole('combobox', { name: /search a lead/i }).click();
    await page.waitForTimeout(700);
    const option = page.getByRole('option', { name: new RegExp(FIXTURE_LEAD, 'i') });
    await expect(option).toBeVisible({ timeout: 10_000 });
    await option.click();
    await page.waitForTimeout(400);

    // A date comfortably in the FUTURE (the dialog forbids a past slot) and
    // outside the month the calendar is currently showing. Computed, not
    // hardcoded - see futureVisitDate().
    const slot = futureVisitDate();
    await dialog.getByRole('textbox', { name: /date/i }).fill(slot.date);
    await dialog.getByRole('textbox', { name: /time/i }).fill(slot.time);
    await dialog
      .getByRole('button', { name: /^schedule$/i })
      .last()
      .click();

    // Dialog closes on success - a validation failure leaves it open with an alert.
    await expect(page.locator('[role="dialog"]')).toHaveCount(0, { timeout: 20_000 });
    await page.waitForTimeout(3500);

    // THE ASSERTION: the calendar followed the booking. Count-only assertions
    // cannot catch this - they pass when the date happens to be in view.
    //
    // The expected month is DERIVED from the same date that was booked. It used
    // to be the literal 'November 2026', which only worked while the hardcoded
    // booking date happened to land in November - the same rot as the date
    // itself, one layer down (first seen 2026-11-18: the booking date had been
    // moved to a computed one, but this assertion still demanded November and
    // could never pass again).
    const monthAfter = await visibleMonthLabel(page);
    const expectedMonth = expectedMonthLabel(slot.date);
    expect(
      monthAfter,
      `booked ${slot.date} (expected "${expectedMonth}"); calendar went ` +
        `${monthBefore} -> ${monthAfter}, so the new visit renders off-view, ` +
        'which reads as a failed create',
    ).toBe(expectedMonth);

    // And the visit is genuinely there, not just the header moved.
    const body = await page.evaluate(
      () => ((document.querySelector('main') ?? document.body) as HTMLElement).innerText,
    );
    expect(body).toMatch(/10:00|10 AM/i);
  });

  test('a visit dated in the SAME month appears without moving the view', async ({ page }) => {
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const pad = (n: number) => String(n).padStart(2, '0');
    const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    // Dialog rejects past slots. Stay in the visible month so the agenda
    // does not jump. Tomorrow works except on the last day of the month;
    // then book later today if there is still evening left.
    const slot =
      tomorrow.getMonth() === now.getMonth()
        ? { date: ymd(tomorrow), time: '23:30' }
        : now.getHours() < 22
          ? { date: ymd(now), time: '23:30' }
          : null;
    test.skip(slot === null, 'no future slot remains in the current month');
    // Narrowed for TS after the skip above (test.skip does not narrow).
    const booked = slot as { date: string; time: string };

    // The property under test is "a booking that is already in view does not
    // move the view". That only holds if the slot's month is the visible one,
    // which is NOT guaranteed at a month boundary (Tue 1 Dec 2026: the page
    // used to open on November while `tomorrow` was December, and the spec
    // failed on a calendar that had correctly followed the booking).
    // Pinning removes the coincidence without weakening the assertion.
    await pinVisibleMonth(page, expectedMonthLabel(booked.date));

    const monthBefore = await visibleMonthLabel(page);
    expect(monthBefore).toBe(expectedMonthLabel(booked.date));

    await page.locator('[data-qa="schedule-visit-button"]').click();
    const dialog = page.locator('[role="dialog"]').first();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(600);

    await dialog.getByRole('combobox', { name: /search a lead/i }).click();
    await page.waitForTimeout(700);
    const option = page.getByRole('option', { name: new RegExp(FIXTURE_LEAD, 'i') });
    await expect(option).toBeVisible({ timeout: 10_000 });
    await option.click();
    await page.waitForTimeout(400);

    await dialog.getByRole('textbox', { name: /date/i }).fill(slot!.date);
    await dialog.getByRole('textbox', { name: /time/i }).fill(slot!.time);
    await dialog
      .getByRole('button', { name: /^schedule$/i })
      .last()
      .click();

    // Dialog closes on success - a validation failure leaves it open with an alert.
    await expect(page.locator('[role="dialog"]')).toHaveCount(0, { timeout: 20_000 });
    await page.waitForTimeout(3500);

    // Same month = the view stays put. No gratuitous jump for the common case.
    expect(await visibleMonthLabel(page)).toBe(monthBefore);

    const body = await page.evaluate(
      () => ((document.querySelector('main') ?? document.body) as HTMLElement).innerText,
    );
    expect(body).toMatch(/11:30 PM|23:30/);
  });
});
