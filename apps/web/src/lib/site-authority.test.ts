// Pins the web gates to the shipped role lists (2026-11-29 role matrix).
//
// Before this, the capture rule lived twice: `canCaptureSitePhotos` said
// "ENGINEER only" while the NestJS service accepted ENGINEER, MANAGER,
// SALES_EXEC and TELECALLER. The two had already drifted, and only the UI kept
// the extra roles out. These cases fail the moment session.ts stops delegating
// to @shadhil/api-types, or the lists change without the RLS migration.
import { describe, expect, it } from 'vitest';
import {
  CAPTURE_ROLES,
  SITE_PAGE_ROLES,
  canCaptureMedia,
  hasSitePage,
  type Role,
} from '@shadhil/api-types';

import { canCaptureSitePhotos, canViewSiteUpdates } from './session';

const ALL_ROLES: readonly Role[] = [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'SALES_EXEC',
  'TELECALLER',
  'ENGINEER',
  'CUSTOMER',
];

describe('web site gates follow the shipped role lists', () => {
  it('canCaptureSitePhotos matches canCaptureMedia for every role', () => {
    for (const role of ALL_ROLES) {
      expect(canCaptureSitePhotos(role), role).toBe(canCaptureMedia(role));
    }
    expect(canCaptureSitePhotos(undefined)).toBe(false);
  });

  it('canViewSiteUpdates matches hasSitePage for every role', () => {
    for (const role of ALL_ROLES) {
      expect(canViewSiteUpdates(role), role).toBe(hasSitePage(role));
    }
    expect(canViewSiteUpdates(undefined)).toBe(false);
  });

  it('states the matrix the API and RLS enforce', () => {
    expect([...CAPTURE_ROLES]).toEqual(['ENGINEER', 'MANAGER']);
    expect([...SITE_PAGE_ROLES]).toEqual(['ENGINEER', 'MANAGER', 'ADMIN', 'OWNER']);
    // The two roles that lost capture are the point of the change.
    expect(canCaptureMedia('TELECALLER')).toBe(false);
    expect(canCaptureMedia('SALES_EXEC')).toBe(false);
    // ...and they never had a page to begin with.
    expect(hasSitePage('TELECALLER')).toBe(false);
    expect(hasSitePage('SALES_EXEC')).toBe(false);
  });
});
