// AR-1 (2026-08-31): FORCE ROW LEVEL SECURITY on every table that carries RLS.
//
// The header of src/rls.ts states this as an invariant. On 2026-11-28 it was not
// true: seven tables had RLS enabled and FORCE off, and nothing failed, because
// the claim lived in a comment and in a hand-maintained array in policies.sql.
// A catalogue that lists table names rots the moment a table is added; this test
// asks Postgres instead, so the invariant is checked rather than asserted.
//
// The test is deliberately schema-wide: it does not name any table, so a new
// table with ENABLE and no FORCE fails here without anyone remembering to add it.
//
// What this does NOT prove: the FORCEd state constrains the table owner only when
// that role is not a superuser. Production has been cut over since this was written
// (2026-11-30), so the owner there is `shadhil_owner`, which is neither superuser nor
// BYPASSRLS: FORCE now genuinely constrains the migration credential. `shadhil` is still
// the cluster's bootstrap superuser, and initdb will not let anyone demote it, but nothing
// in the request path connects as it. On a local database that has not been cut over the
// old caveat still applies in full.
import { describe, expect, it } from 'vitest';

import { prisma } from '../src/index';

const HAS_DB = Boolean(process.env.DATABASE_URL);

/**
 * T-TENANT-TOKEN (2026-11-28). Tables that carry RLS but deliberately do not force it,
 * because forcing it would break the very functions that read them.
 *
 * `TenantKey` holds one secret per organisation, and the two SECURITY DEFINER helpers
 * (`app_org_id`, `app_create_tenant`) read and write it. Migrations run as `shadhil_owner`,
 * which is not a member of the bypass role, so a FORCEd table would leave those helpers
 * owning a table they cannot see: `app_org_id()` returns NULL and every page renders empty
 * until someone runs the post-migrate script out of band. The owner can already read the
 * entire database, so exempting it grants nothing new. `shadhil_app` is not the owner, so
 * policies still apply to it and, with no policy on the table, it reads nothing.
 *
 * Anything added here needs the same shape of argument: a table whose reader is the platform
 * itself. A table that holds tenant data never belongs on this list.
 */
const OWNER_EXEMPT = new Map<string, string>([
  ['TenantKey', 'read and written by the two tenant-token SECURITY DEFINER helpers'],
]);

describe.skipIf(!HAS_DB)('RLS invariants', () => {
  it('forces RLS on every table that enables it, apart from the named exemptions', async () => {
    const rows = await prisma.$queryRawUnsafe<Array<{ relname: string }>>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relrowsecurity
          AND NOT c.relforcerowsecurity
        ORDER BY 1`,
    );

    expect(rows.map((r) => r.relname).filter((name) => !OWNER_EXEMPT.has(name))).toEqual([]);
  });

  it('keeps the exemption list honest, so it cannot rot into a hiding place', async () => {
    const unforced = await prisma.$queryRawUnsafe<Array<{ relname: string }>>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relrowsecurity
          AND NOT c.relforcerowsecurity`,
    );
    const actual = new Set(unforced.map((r) => r.relname));

    // Every exemption must still describe reality: a table that has since been FORCEd, or
    // dropped, must be removed from the list rather than left as a permanent allowance.
    expect([...OWNER_EXEMPT.keys()].filter((name) => !actual.has(name))).toEqual([]);
    expect(OWNER_EXEMPT.size).toBeLessThanOrEqual(2);
  });
});
