// isSiteRole (2026-11-08): which roles own the site capture surface.
//
// The rule is small and load-bearing - it gates two routes, the nav entry swap,
// and the inventory money columns - so it is pinned here rather than trusted.
import { describe, expect, it } from 'vitest';

import { canCaptureSitePhotos, canViewSiteUpdates, isSiteOnlyRole, isSiteRole } from './session';

describe('isSiteRole', () => {
  it('is true for the two site roles', () => {
    expect(isSiteRole('ENGINEER')).toBe(true);
    expect(isSiteRole('TELECALLER')).toBe(true);
  });

  it('is false for every other role, including undefined', () => {
    for (const role of ['OWNER', 'ADMIN', 'MANAGER', 'SALES_EXEC', 'CUSTOMER'] as const) {
      expect(isSiteRole(role)).toBe(false);
    }
    // The SSR default: no session yet is not a site role, so the site routes
    // redirect a not-yet-hydrated visitor rather than rendering for them.
    expect(isSiteRole(undefined)).toBe(false);
  });
});

// `isSiteOnlyRole` is the narrower question behind the `/inventory` route gate:
// which role may not open the SALES grid at all. It is separate from
// `isSiteRole` because a telecaller READS inventory as part of the lead job, and
// conflating the two would bounce them out of a grid they need.
describe('isSiteOnlyRole', () => {
  it('is true for ENGINEER only', () => {
    expect(isSiteOnlyRole('ENGINEER')).toBe(true);
  });

  it('is false for TELECALLER despite them being a site role', () => {
    // The distinction this helper exists for: TELECALLER gains /site but keeps
    // the lead inbox, the dashboard queue and read access to inventory.
    expect(isSiteRole('TELECALLER')).toBe(true);
    expect(isSiteOnlyRole('TELECALLER')).toBe(false);
  });

  it('is false for every other role, including undefined', () => {
    for (const role of ['OWNER', 'ADMIN', 'MANAGER', 'SALES_EXEC', 'CUSTOMER'] as const) {
      expect(isSiteOnlyRole(role)).toBe(false);
    }
    expect(isSiteOnlyRole(undefined)).toBe(false);
  });
});

// 2026-11-10: Site updates is visible to the engineer and the three reviewers.
// `isSiteRole` MUST stay ENGINEER|TELECALLER - the inventory page uses it to hide
// money columns, which admins and managers must keep.
describe('canViewSiteUpdates / canCaptureSitePhotos', () => {
  it('lets ENGINEER, MANAGER, ADMIN and OWNER view; nobody else', () => {
    for (const role of ['ENGINEER', 'MANAGER', 'ADMIN', 'OWNER'] as const) {
      expect(canViewSiteUpdates(role)).toBe(true);
    }
    for (const role of ['TELECALLER', 'SALES_EXEC', 'CUSTOMER'] as const) {
      expect(canViewSiteUpdates(role)).toBe(false);
    }
    expect(canViewSiteUpdates(undefined)).toBe(false);
  });

  it('lets ENGINEER and MANAGER capture; the reviewers are read-only', () => {
    expect(canCaptureSitePhotos('ENGINEER')).toBe(true);
    // 2026-11-29 role matrix: a MANAGER captures on the villas of engineers on a
    // team they lead. The reach is enforced in the service and the RLS policy,
    // not here, so this gate only has to stop saying "no" to a real uploader.
    expect(canCaptureSitePhotos('MANAGER')).toBe(true);
    for (const role of ['ADMIN', 'OWNER', 'TELECALLER', 'SALES_EXEC', 'CUSTOMER'] as const) {
      expect(canCaptureSitePhotos(role)).toBe(false);
    }
    expect(canCaptureSitePhotos(undefined)).toBe(false);
  });

  it('did not widen isSiteRole (fails_when= admins lose the inventory money columns)', () => {
    for (const role of ['MANAGER', 'ADMIN', 'OWNER'] as const) {
      expect(isSiteRole(role)).toBe(false);
    }
  });
});
