# Tenant identity: what RLS actually stops, and the one design worth building

Measured 2026-11-28. This page exists so the decision can be made once, in one read,
instead of being rediscovered every time someone reads `policies.sql` and assumes the
policies are a tenancy boundary against a hostile caller.

## What is true today

Every one of the 128 policies in `packages/database/prisma/rls/policies.sql` keys off a
session setting:

```sql
"organizationId" = current_setting('app.user_org_id', true)
```

Zero policies reference `current_user`. So the identity the database enforces is whatever
the caller wrote into the session, and Postgres has no way to tell an honest application
from a hostile one holding the same credential. Measured as `shadhil_app`, the
non-superuser role the API actually uses:

| Caller                                  | Leads visible |
| --------------------------------------- | ------------- |
| `shadhil_app`, no GUCs                  | 0             |
| `shadhil_app`, GUCs forged for Builders | 31            |
| `shadhil_app`, GUCs forged for Test     | 158           |
| `shadhil_app`, GUCs forged for Demo     | 66            |

That is not a hole in the policies. It is what a GUC-based design is: RLS here stops
application bugs, a forgotten `where`, a bad JOIN, a cross-tenant id in a request body.
It does not stop a leaked `DATABASE_URL`, and it never did. `packages/database/test/
tenant-forgery.test.ts` pins today's answer, so any fix has a red test waiting for it.

The owner-role work in `OWNER-ROLE-MIGRATION.md` is a different problem: it removes a
superuser that bypasses RLS on all 34 tables. It does not make a forged GUC fail.

## What the database would need to know

For a policy to refuse a forged identity, the database must derive the tenant from
something the credential holder cannot fabricate. There are only three shapes:

**A. A login per tenant.** `shadhil_org_<id>` owns nothing, policies read `current_user`
or the role carries the tenant. Unforgeable, because you cannot become a role you have no
password for.

- Buys: the strongest guarantee with the least policy change, and it composes with the
  owner-role plan.
- Costs: one credential per tenant to provision, rotate and revoke; `POOL_MODE=session`
  means each tenant login holds its own server-side pool, so connections multiply by
  tenant count; PgBouncer's `userlist.txt` grows per tenant; the API must select a
  connection per request instead of using one pool.
- Verdict: correct shape, wrong time at two organisations. Revisit when the connection
  arithmetic stops being free, or when a tenant's contract demands it.

**B. A per-tenant secret the app must present, verified inside the database.** One
`TenantKey` row per organisation holding a random token, in a table with RLS forced and
no policy at all, so the app role reads zero rows from it. A `SECURITY DEFINER` function
`app_tenant_ok(org)` compares the caller's `app.tenant_token` with the row and returns
boolean; every policy gains `AND app_tenant_ok(current_setting('app.user_org_id', true))`.

- Buys: a leaked `DATABASE_URL` alone is no longer enough. The forgery above stops
  working, which is exactly what `tenant-forgery.test.ts` asserts.
- Costs: 128 mechanical policy edits (regenerate the file, do not hand-edit), one
  function and one table, `withRlsContext` sets one more setting, and the API has to hold
  the tenant tokens somewhere. A `STABLE` function is evaluated per row, not per query,
  so there is a per-row cost; at this volume it is a primary-key lookup, and it becomes
  visible only on the largest scans.
- The honest limit: it moves the secret from the database credential to the application
  configuration. The attack changes from "leak the connection string" to "leak the app
  environment", not to "impossible". Two secrets are needed instead of one.
- Verdict: the design to build when tenancy has to be real.

**C. A database per tenant.** Strongest boundary; migrations, backups, connection
routing and monitoring all multiply by tenant. Unreasonable at this size.

## Recommendation

Build B, and not yet.

The trigger is the first second paying client, not a date. Today production holds two
organisations, both belonging to the same client family; a leaked connection string today
exposes one client's data to that client. The moment a second paying client shares this
database, the same leak becomes somebody else's data, and that is when B earns its cost.

**Built on 2026-11-28 anyway, on instruction.** The reasoning above stands as the record of
what the trigger was; what follows is what exists now and what it actually buys.

## What was built

- `TenantKey(organizationId, token, createdAt, rotatedAt)`: one secret per organisation, RLS
  enabled with zero policies, nothing granted to `shadhil_app`. It is **not** FORCEd, and that
  is deliberate: the two helpers below read and write it, and migrations run as a role that is
  not a member of the bypass role, so forcing it would leave a freshly migrated helper owned by
  a role that sees nothing. Enabling without forcing keeps the app role out and lets the
  platform's own functions in.
- `app_org_id()`: SECURITY DEFINER, returns `app.user_org_id` only when `app.tenant_token`
  matches that organisation's row. Missing token, wrong token and forged org all resolve to
  NULL, and `col = NULL` matches nothing.
- Every one of the 128 policies that read the org GUC now reads `(SELECT app_org_id())`.
  Written as `(SELECT ...)` rather than a bare call because an uncorrelated scalar subquery
  becomes an InitPlan: measured at 22 ms against 153 ms for the inline form on a 500k-row scan.
- `withRlsContext` sets `app.tenant_token`. Resolution order: `ctx.tenantToken`, then
  `TENANT_TOKENS`, then the harness under `NODE_ENV=test`. A miss throws, because a silent
  NULL reads as an empty page.
- `SENTINEL_TENANT_TOKEN` for the cron's list-every-organisation pass, which must not hold a
  real tenant's secret.
- `app_create_tenant(org, token, name, slug, createdBy)`: creating a tenant is not a
  tenant-scoped act. Signup used to work by asserting the new org's id in `app.user_org_id`
  before creating it, which is the hole itself. The function writes the organisation and its
  token together and refuses to touch an organisation that already exists, so a leaked
  application credential can still create a new empty tenant (as `org_insert_policy` always
  allowed) and cannot mint itself into an existing one.
- `scripts/provision-tenant-tokens.ts` keeps the table in step with the environment, and
  refuses on a conflict rather than silently picking a winner.

Measured after the change, as `shadhil_app`: forged org 0 rows, wrong token 0 rows, correct
token the tenant's rows (66 on the demo organisation). `test/tenant-forgery.test.ts` flipped
from pinning the forgery at 1 row to pinning the refusal at 0, including the positive case, so
a mechanism that refused everything would not pass.

## The limit that remains

It moves the secret from the connection string to the application environment. A leaked
`DATABASE_URL` alone no longer reads another tenant, which is the exposure path that actually
occurs: a BI tool, a laptop psql session, an ad hoc script. A leaked application environment
still forges, because it holds both halves. Two secrets instead of one, and the second one is
the one that gets copied into a dashboard.

Option A, a login per tenant, is the only shape that closes that. It stays unbuilt for the
connection arithmetic reason recorded above.

## Operating it

- New organisation: `provision-tenant-tokens.ts --generate`, paste the printed line into
  `TENANT_TOKENS`, redeploy. The table is already written by then.
- Rotating one tenant: write the new token in both places, redeploy. A mismatch fails closed
  rather than half-working, and the script reports it instead of repairing it.
- Every deployed API must carry a token for every organisation it serves, cron included.
  Without one, `app_org_id()` is NULL and that tenant's pages are empty rather than wrong,
  which is the failure mode to watch for in logs if `TENANT_TOKENS` is ever forgotten.
- Local development: `pnpm db:tenant-tokens:generate` after seeding, then paste the line into
  the root `.env`. A local API without one starts and then refuses every tenant query with
  `resolveTenantToken: no tenant token for organisation`, which is loud, and it is still a
  blank screen the first time it happens. `.env.example` documents both scripts.
- CI: the e2e job seeds three organisations with generated ids, so it mints its own line after
  the seed and exports it into `$GITHUB_ENV` before starting the servers. Hardcoding pairs
  would rot; omitting the step made the job grind through Playwright timeouts for 48 minutes
  instead of failing fast, which is why the step now exits non-zero when the reconciler prints
  no line.

## What this page does not decide

- The owner superuser. Covered by `OWNER-ROLE-MIGRATION.md`; independent of this.
- `User` has no RLS at all, so every read of a user by id is a hand-written org check.
  That class of bug was worked once in Round 61 and is not fixed by any option here.

The operating rule still stands alongside the token: `DIRECT_DATABASE_URL` is a privileged
secret, never in a BI tool, an ad hoc script or a laptop session that is not a migration, and
the app role's own credential is rotated on the same schedule as any other secret. The token
does not make a careless credential harmless; it makes the blast radius of the pooled
credential stop at the tenant boundary rather than run through the whole database.

## What the build diverged from

The plan on this page said `app_tenant_ok(org)` taking the org as an argument. The function
that shipped takes no argument and reads both GUCs, and every policy calls it as
`(SELECT app_org_id())`. The argument form measured at 153 ms per 500k-row scan because it is
evaluated per row; the subquery form is an InitPlan at 22 ms. Same semantics, one hundred and
twenty-eight policy bodies, one measurement that decided it.

The plan also said FORCE the table. It is enabled and not forced, for the migration-ownership
reason recorded above, which only showed up when a deploy-shaped rehearsal asked who owns the
function that reads it.
