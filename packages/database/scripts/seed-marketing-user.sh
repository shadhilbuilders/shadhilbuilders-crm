#!/usr/bin/env bash
# Seed the MARKETING_MANAGER demo user into the dev database.
#
# Why a wrapper: setup-marketing-user.ts must run on the bypass-RLS connection.
# Organization, Project and ProjectStaffRole are FORCE ROW LEVEL SECURITY, so
# through the app role (`DATABASE_URL`) the org read returns null and the grant
# insert is rejected. The script cannot fix that itself, because the database
# client binds DATABASE_URL when it is imported - which is why the override has
# to happen here, before node starts.
#
# Usage: pnpm db:seed-marketing   (from packages/database, or with --filter)
set -euo pipefail

cd "$(dirname "$0")/.."
ENV_FILE="${ENV_FILE:-../../.env}"

read_env() {
  local key="$1"
  # Last assignment wins, matching shell-source semantics. Tolerates an optional
  # surrounding double quote and never evaluates the value (a .env line with a
  # $ in it kills a sourced read under `set -u`).
  sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n1 | sed -e 's/^"//' -e 's/"$//'
}

SEED_URL="$(read_env SEED_DATABASE_URL)"
if [ -z "$SEED_URL" ]; then
  echo "SEED_DATABASE_URL is missing from ${ENV_FILE}." >&2
  echo "That is the bypass-RLS role the seed uses; the app role cannot write the grant." >&2
  exit 1
fi

DATABASE_URL="$SEED_URL" pnpm exec tsx --env-file="$ENV_FILE" scripts/setup-marketing-user.ts
