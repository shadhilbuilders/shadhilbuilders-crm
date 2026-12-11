#!/usr/bin/env bash
# T-TEST-DB-ISOLATION (2026-09-16): create + migrate + seed `shadhil_crm_test`.
#
# WHY: every DB-backed suite previously connected to the DEVELOPMENT database
# (the URLs in the repo-root `.env`). Nothing isolated them, so test fixtures wrote
# real rows there - 141 project-less `Lead` rows accumulated in three days, and dev
# data drifted away from the canonical seed.
#
# This script builds a disposable database with the FULL schema, including the RLS
# policies (they are applied by the Prisma migrations, so `migrate deploy` is
# enough - there is no separate policies step), plus the baseline seed the suites
# expect (a single OWNER row, teams, projects).
#
# Run it whenever the schema or seed changes, and after any failed test run:
#   pnpm db:test:reset
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ENV_FILE="$REPO_ROOT/.env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "error: $ENV_FILE not found - cannot resolve the postgres connection." >&2
  exit 1
fi

# Read ONLY the keys this script needs.
#
# This used to be `set -a; . "$ENV_FILE"`, which runs every value through the
# shell. Under `set -u` that dies on any `.env` line containing a literal `$`
# (a password hash): `line 96: pbkdf2: unbound variable`, which took the whole
# reset down and left the test database half-built. Reading the keys directly
# also keeps every other secret out of the shell's variable namespace.
read_env() {
  local key="$1"
  # Last assignment wins, matching shell-source semantics. Tolerates an
  # optional surrounding double quote; never evaluates the value.
  sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n1 | sed -e 's/^"//' -e 's/"$//'
}
DIRECT_DATABASE_URL="$(read_env DIRECT_DATABASE_URL)"
DATABASE_URL="$(read_env DATABASE_URL)"
SEED_DATABASE_URL="$(read_env SEED_DATABASE_URL)"
export DIRECT_DATABASE_URL DATABASE_URL SEED_DATABASE_URL

: "${DIRECT_DATABASE_URL:?DIRECT_DATABASE_URL must be set in .env}"

strip_query() { printf '%s' "${1%%\?*}"; }

DEV_URL="$(strip_query "$DIRECT_DATABASE_URL")"
DEV_DB="${DEV_URL##*/}"
TEST_DB="${DEV_DB}_test"
ADMIN_URL="${DEV_URL%/*}/postgres"
TEST_URL="${DEV_URL%/*}/${TEST_DB}"
# The SEED role (BYPASSRLS) on the test database. Two things need it: the bootstrap
# Organisation row and the seed itself. `shadhil_owner` is NOBYPASSRLS since the
# owner split, and `Organization` is FORCEd, so an insert through TEST_URL above is
# refused with 42501 ("new row violates row-level security policy").
if [[ -n "${SEED_DATABASE_URL:-}" ]]; then
  SEED_DEV_URL="$(strip_query "$SEED_DATABASE_URL")"
  SEED_TEST_URL="${SEED_DEV_URL%/*}/${TEST_DB}"
else
  SEED_TEST_URL="$TEST_URL"
fi

# Refuse to operate on anything that already looks like a test database: this
# script DROPS the target. Cheap safety, and it keeps the guard honest.
if [[ "$DEV_DB" == *_test ]]; then
  echo "error: .env already points at a test database (${DEV_DB}); refusing to drop it." >&2
  exit 1
fi

echo "== test database: ${TEST_DB} (derived from ${DEV_DB})"

PSQL_ADMIN="psql ${ADMIN_URL} -v ON_ERROR_STOP=1 -q"
# A connection URL passed to `-d` is treated as a DATABASE NAME, not a conninfo
# string - use the separate `-d <url>` form instead.
psql_test() { psql "$TEST_URL" -v ON_ERROR_STOP=1 -q "$@"; }

# --- 1. (Re)create. Dropping first guarantees a clean slate: a fixture database
#        that accumulates state stops reproducing bugs, which is the failure mode
#        that would make this whole exercise pointless.
echo "-- recreating"
# Terminate other sessions so DROP cannot hang on a stale connection.
$PSQL_ADMIN -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEST_DB}' AND pid <> pg_backend_pid();" >/dev/null
$PSQL_ADMIN -c "DROP DATABASE IF EXISTS \"${TEST_DB}\";"
# Created by the OWNER role (the migration GRANTs to the non-owner app role).
$PSQL_ADMIN -c "CREATE DATABASE \"${TEST_DB}\";"

# --- 2. Migrate. The migrations carry the RLS policies, so this produces the same
#        schema the dev database has, FORCE ROW LEVEL SECURITY included.
echo "-- applying migrations"
cd "$REPO_ROOT/packages/database"
DIRECT_DATABASE_URL="$TEST_URL" DATABASE_URL="$TEST_URL" \
  pnpm exec prisma migrate deploy

# --- 2a2. Hand every SECURITY DEFINER helper to `shadhil_rls` (BYPASSRLS). This is the
#         step production runs immediately after `migrate deploy`
#         (deploy-coolify.yml -> scripts/rls-post-migrate.sql) and CI runs as
#         owner-role-bootstrap.sql. Without it a helper created by a migration stays
#         owned by `shadhil_owner` and, instead of failing, silently answers with the
#         caller's own visibility - measured 2026-11-30 on site_update_buyer().
#         Needs the bootstrap superuser, so it goes through the postgres container.
echo "-- definer helper ownership"
PG_CONTAINER="${SHADHIL_PG_CONTAINER:-shadhil-postgres}"
if docker ps --format '{{.Names}}' | grep -qx "$PG_CONTAINER"; then
  docker exec -i "$PG_CONTAINER" psql -U shadhil -d "$TEST_DB" -v ON_ERROR_STOP=1 -q \
    < "$REPO_ROOT/scripts/rls-post-migrate.sql" >/dev/null
else
  echo "warn: no '$PG_CONTAINER' container - SECURITY DEFINER helpers stay owned by the" >&2
  echo "warn: migration role and will answer with the caller's visibility. Run" >&2
  echo "warn: scripts/rls-post-migrate.sql against ${TEST_DB} as a superuser." >&2
fi

# --- 2b. Grants. A freshly created database carries no privileges for the non-owner
#        roles: the seed then dies with "permission denied for table Organization",
#        because BYPASSRLS skips policies, not GRANTs. CI covers this by running
#        scripts/owner-role-bootstrap.sql; that script also ALTERs every role's
#        PASSWORD from psql variables, which this script must not do (the roles are
#        cluster-wide and already carry the secrets `.env` connects with). So the
#        grant half is applied directly, and only the grant half.
echo "-- grants"
psql_test -c "GRANT USAGE, CREATE ON SCHEMA public TO shadhil_seed, shadhil_test;
              GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO shadhil_seed, shadhil_test;
              GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO shadhil_seed, shadhil_test;"

# --- 2c. Bootstrap org. MEASURED 2026-11-30: on a freshly created database the only
#        Organization row is `org_bootstrap` with the canonical slug. Migration
#        20260911220000_t_org_bootstrap_cuid2 is supposed to repoint it to the cuid2
#        id every API DTO and suite uses, and it does not land here: it runs as
#        `shadhil_owner`, which is NOBYPASSRLS, and `Organization` is FORCEd, so its
#        INSERT ... SELECT copies nothing and its DELETE of the old row is filtered
#        out (the row survives). CI never sees this because CI migrates as the
#        `shadhil` superuser. Nothing has children yet at this point, so re-keying the
#        row is a single UPDATE; if something did have children the FK would refuse
#        loudly instead of silently orphaning them.
echo "-- bootstrap org"
psql "$SEED_TEST_URL" -v ON_ERROR_STOP=1 -q -c "
  UPDATE \"Organization\" SET id = 'ceid01lpfe1esm8jwsxid41k28' WHERE id = 'org_bootstrap';
  INSERT INTO \"Organization\" (id, name, slug, \"createdAt\", \"updatedAt\")
    VALUES ('ceid01lpfe1esm8jwsxid41k28', 'Shadhil Builders', 'shadhil-builders', now(), now())
    ON CONFLICT DO NOTHING;"

# --- 3. Seed. Idempotent upserts; needed because a couple of suites resolve the
#        single seeded OWNER row rather than creating their own.
#
# THE SEED RUNS AS THE SEED ROLE ON THE TEST DATABASE. src/seed.ts prefers
# SEED_DATABASE_URL, and this script exports the whole `.env` with `set -a` above, so
# leaving it alone pointed the seed at the DEVELOPMENT database: the reset printed
# "seeded OWNER rows: 0" while `${TEST_DB}` stayed empty (measured 2026-11-30).
echo "-- seeding"
DIRECT_DATABASE_URL="$TEST_URL" DATABASE_URL="$TEST_URL" SEED_DATABASE_URL="$SEED_TEST_URL" \
  pnpm exec tsx src/seed.ts >/dev/null

# --- 4. Verify: the guard in src/test-db-isolation.ts refuses to run without a
#        `_test` name, and the suites need RLS actually enabled.
echo "-- verifying"
psql_test -c "SELECT count(*) FROM pg_class WHERE relrowsecurity AND relforcerowsecurity;" -t | sed 's/^ */   FORCE RLS tables: /'
psql_test -c "SELECT count(*) FROM \"User\" WHERE role = 'OWNER';" -t | sed 's/^ */   seeded OWNER rows: /'

echo "== ${TEST_DB} ready. Tests connect here automatically (see src/test-db-isolation.ts)."
