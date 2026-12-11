// The marketing-manager allow-list and the gate's path mapping, tested directly.
//
// The mapping tests exist because the first version of the gate compared the
// RAW pathname against '/leads' - but every work page is really at
// `/[orgSlug]/projects/[projectSlug]/leads`. That version would have redirected
// a marketing manager away from their own Leads page, and no type-check or build
// could see it: the URLs are strings and both branches compile.
//
// What a green run here does NOT prove: that the layout calls it, and that the
// database denies everything else. `packages/database/test/marketing-rls.test.ts`
// owns the database wall.
import { describe, expect, it } from 'vitest';

import {
  MARKETING_ALLOWED,
  isMarketingPathAllowed,
  mayMarketingOpen,
  toMarketingTemplatePath,
} from './marketing-access';

const map = (pathname: string) => toMarketingTemplatePath(pathname, 'acme');

describe('toMarketingTemplatePath', () => {
  it('strips the org and project segments to the template the sidebar uses', () => {
    expect(map('/acme')).toBe('/');
    expect(map('/acme/dashboard')).toBe('/dashboard');
    expect(map('/acme/projects/villa')).toBe('/dashboard');
    expect(map('/acme/projects/villa/leads')).toBe('/leads');
    expect(map('/acme/projects/villa/leads/l8mg1xq8xv')).toBe('/leads/l8mg1xq8xv');
    expect(map('/acme/projects/villa/visits/v1')).toBe('/visits/v1');
    expect(map('/acme/projects/villa/notifications')).toBe('/notifications');
  });

  it('keeps the forbidden surfaces forbidden after mapping', () => {
    expect(map('/acme/projects/villa/bookings')).toBe('/bookings');
    expect(map('/acme/projects/villa/leads/new')).toBe('/leads/new');
    expect(map('/acme/projects/villa/inventory')).toBe('/inventory');
    expect(map('/acme/admin/users')).toBe('/admin/users');
    expect(map('/acme/settings')).toBe('/settings');
    expect(map('/acme/work')).toBe('/work');
  });

  it('returns null for another tenant, so a foreign URL reads as "not ours"', () => {
    expect(map('/other/leads')).toBeNull();
    expect(map('/acmecorp/leads')).toBeNull();
    expect(map('/')).toBeNull();
  });
});

describe('isMarketingPathAllowed', () => {
  it('allows the four work surfaces and their detail pages', () => {
    for (const path of [
      '/dashboard',
      '/leads',
      '/leads/l8mg1xq8xv2xkq0n1rd5t8e8',
      '/leads/l8mg1xq8xv2xkq0n1rd5t8e8/notes',
      '/visits',
      '/visits/v123',
      '/notifications',
    ]) {
      expect(isMarketingPathAllowed(path), path).toBe(true);
    }
  });

  it('refuses every other staff surface', () => {
    for (const path of [
      '/bookings',
      '/inventory',
      '/plots',
      '/site',
      '/staff',
      '/whatsapp-chat',
      '/my-team',
      '/settings',
      '/admin',
      '/admin/users',
      '/work',
      '/feedback',
    ]) {
      expect(isMarketingPathAllowed(path), path).toBe(false);
    }
  });

  it('refuses lead creation, which is a write this role does not hold', () => {
    // The reason the exclusion is written out instead of inferred from a prefix
    // match: `/leads/new` starts with `/leads/` and would otherwise pass.
    expect(isMarketingPathAllowed('/leads/new')).toBe(false);
    expect(isMarketingPathAllowed('/leads/new/step-2')).toBe(false);
  });

  it('does not treat a shared prefix as a match', () => {
    expect(isMarketingPathAllowed('/leadsomething')).toBe(false);
    expect(isMarketingPathAllowed('/dashboard-admin')).toBe(false);
    expect(isMarketingPathAllowed('/visits-report')).toBe(false);
  });

  it('refuses the org root and /work, which only the gate exempts', () => {
    // These are routers, not surfaces. Keeping them out of the list is what stops
    // a future reader from adding "/work" to the sidebar for this role.
    expect(isMarketingPathAllowed('/')).toBe(false);
    expect(isMarketingPathAllowed('/work')).toBe(false);
    expect(MARKETING_ALLOWED).not.toContain('/work');
  });
});

describe('mayMarketingOpen', () => {
  it('lets the redirectors through, because blocking them loops', () => {
    // The org root redirects to the dashboard of the first visible project
    // (`rootRedirectTarget`), and it is the gate's own redirect target: refusing
    // it would bounce the user through the same URL forever.
    expect(mayMarketingOpen('/')).toBe(true);
    // A marketing manager with no grant yet has no project to open, and the org
    // root sends them here. It is a dead end, not a data surface.
    expect(mayMarketingOpen('/work')).toBe(true);
  });

  it('agrees with the allow-list everywhere else', () => {
    expect(mayMarketingOpen('/leads')).toBe(true);
    expect(mayMarketingOpen('/leads/new')).toBe(false);
    expect(mayMarketingOpen('/bookings')).toBe(false);
    expect(mayMarketingOpen('/admin/users')).toBe(false);
  });
});
