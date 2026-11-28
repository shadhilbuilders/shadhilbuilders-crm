#!/usr/bin/env bash
# Step 4 of the runbook: prove each credential over TCP, from another container.
set -uo pipefail
N=0bjahklz8gtdtr4do4r7ae6m
OWNER_PW=$(cat /root/.shadhil-owner-pw)
SEED_PW=$(cat /root/.shadhil-seed-pw)
# The PgBouncer userlist holds the app secret as `"shadhil_app" "plaintext"`.
APP_PW=$(sed -n 's/^"shadhil_app" "\([^"]*\)".*/\1/p' /data/coolify/shadhil/userlist.txt | head -1)

check() {
  local label="$1" pw="$2" host="$3" port="$4" user="$5"
  local out
  out=$(docker run --rm --network "$N" -e PGPASSWORD="$pw" postgres:16-alpine \
        psql -h "$host" -p "$port" -U "$user" -d shadhil_crm -tAc 'select current_user' 2>&1 | tail -1)
  printf '%-28s %s\n' "$label" "$out"
}

check "owner (direct 5432):"    "$OWNER_PW" shadhil-postgres  5432 shadhil_owner
check "seed  (direct 5432):"    "$SEED_PW"  shadhil-postgres  5432 shadhil_seed
check "app   (pooler 6432):"    "$APP_PW"   shadhil-pgbouncer 6432 shadhil_app
check "owner with wrong pw:"    "definitely-not-it" shadhil-postgres 5432 shadhil_owner
