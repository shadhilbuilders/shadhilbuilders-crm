import { expect, test } from '@playwright/test';

import { gotoApp, login } from './helpers';

/**
 * The queue round trip (owner, 2026-12-18): "if user go to specific lead page and
 * return to leads list page, make sure previous selected filtered value needs to
 * persist".
 *
 * Both ways home are covered, because only one of them used to work:
 *   - the browser's Back button (the URL was already in history),
 *   - the detail page's "Leads" crumb (a fresh link, which dropped the query).
 *
 * The status filter is the decisive one: it never reached the URL before this
 * change, so neither assertion below could pass.
 */
const LEADS_URL = '/demo/projects/demo-villas/leads';

async function arriveFiltered(page: import('@playwright/test').Page): Promise<void> {
  await login(page);
  await gotoApp(page, LEADS_URL);
  await expect(page.getByRole('heading', { name: /Lead Inbox/i })).toBeVisible({
    timeout: 30_000,
  });

  // `data-qa` on <Combobox> is not forwarded to the DOM (library 1.7), so the
  // stable hook is the control's accessible name.
  await page.getByRole('combobox', { name: 'Filter by status' }).click();
  await page.getByRole('option', { name: 'New' }).click();
  await page.keyboard.press('Escape');

  await expect(page).toHaveURL(/[?&]state=NEW/);
  // Clear only renders when the page believes it is filtered - the cheap proof
  // that the filter came back, independent of what the control looks like.
  await expect(page.locator('[data-qa=leads-clear-filters]')).toBeVisible();
}

/** Open the first row's lead by clicking its name, the way an operator does. */
async function openFirstLead(page: import('@playwright/test').Page): Promise<void> {
  await page.locator('[data-qa=data-table-row]').first().locator('a').first().click();
  await expect(page).toHaveURL(/\/leads\/[^/?]+\?.*state=NEW/, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Lead', exact: true })).toBeVisible({
    timeout: 30_000,
  });
}

test('the status filter survives a lead round trip through the breadcrumb', async ({ page }) => {
  await arriveFiltered(page);
  await openFirstLead(page);

  // Scope to the breadcrumb: the sidebar also has a "Leads" link (a bare one, by
  // design - a fresh nav from the shell is not a return trip).
  await page.getByLabel('breadcrumb').getByRole('link', { name: 'Leads', exact: true }).click();

  await expect(page).toHaveURL(/[?&]state=NEW/, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: /Lead Inbox/i })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('[data-qa=leads-clear-filters]')).toBeVisible();
  // And the list is actually filtered, not just labelled as such.
  await expect(page.locator('[data-qa=data-table-row]').first()).toContainText('New');
});

test('the status filter survives a lead round trip through browser Back', async ({ page }) => {
  await arriveFiltered(page);
  await openFirstLead(page);

  await page.goBack();

  await expect(page).toHaveURL(/[?&]state=NEW/, { timeout: 30_000 });
  await expect(page.locator('[data-qa=leads-clear-filters]')).toBeVisible();
});
