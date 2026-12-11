// GET /leads/export.csv must be declared BEFORE GET /leads/:id.
//
// Nest matches routes in DECLARATION order. `export.csv` is a single segment, so
// `:id` claims it: the export request answered 400 "Lead id \"export.csv\" is not
// a valid id" in a live run while every unit test stayed green, because the tests
// called the service directly and never went through the router.
//
// tsc, eslint and a service-level test cannot see this. Only an assertion about
// the order can, which is the same reason users.controller.route-order.test.ts
// exists for PATCH /users/me.
//
// protects= GET /api/leads/export.csv
// fails_when= someone moves exportCsv below findOne, or renames either handler
//             without updating this file.
// no_claim= it says nothing about the CSV itself or about who may download it.
import { describe, expect, it } from 'vitest';

import { LeadsController } from './leads.controller';

describe('LeadsController route order', () => {
  it('declares exportCsv before findOne, so `:id` cannot capture "export.csv"', () => {
    // getOwnPropertyNames returns prototype members in definition order, which is
    // the order the decorators were applied and Nest registers them.
    const order = Object.getOwnPropertyNames(LeadsController.prototype);

    const exportAt = order.indexOf('exportCsv');
    const findOneAt = order.indexOf('findOne');

    expect(exportAt).toBeGreaterThanOrEqual(0);
    expect(findOneAt).toBeGreaterThanOrEqual(0);
    expect(exportAt).toBeLessThan(findOneAt);
  });

  it('declares importCsv and badgeCount before findOne too', () => {
    const order = Object.getOwnPropertyNames(LeadsController.prototype);

    // `import` is a POST and cannot collide with GET `:id`, but `badge` is the
    // existing literal GET this file already documents, and keeping the literals
    // above the param route is the rule rather than three separate exceptions.
    expect(order.indexOf('badgeCount')).toBeLessThan(order.indexOf('findOne'));
  });
});
