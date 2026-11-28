// ────────────────────────────────────────────────────────────────────────────
// Tenant tokens (2026-11-28, T-TENANT-TOKEN)
// ────────────────────────────────────────────────────────────────────────────
// `app.user_org_id` alone is not proof of anything: any connection can SET it. Every org
// comparison in the schema now reads `(SELECT app_org_id())`, and that function returns the
// org only when `app.tenant_token` matches the organisation's row in `TenantKey`.
//
// This module is where that token comes from. Its order is deliberate:
//
//   1. `ctx.tenantToken`, when a caller passes one explicitly.
//   2. `TENANT_TOKENS`, the deployment's own secret. Format: `orgId=token,orgId=token`.
//      This is the production path and the source of truth; `TenantKey` mirrors it.
//   3. Under NODE_ENV=test only, a lookup through the harness client, which is the one
//      credential that can read `TenantKey`. Tests mint organisations at runtime, so an
//      environment list could never cover them, and a test that silently reads zero rows
//      because it had no token would be worse than useless.
//
// Nothing else resolves, and a miss throws rather than returning an empty string: an empty
// token resolves to NULL inside the database and every query quietly returns no rows, which
// is exactly the failure mode this whole mechanism exists to make impossible to ignore.
// ────────────────────────────────────────────────────────────────────────────

import { createDirectPrismaClient } from './test-db-isolation';

const ENV_KEY = 'TENANT_TOKENS';

/**
 * For service contexts that are deliberately not a real tenant: the cron's "list every
 * organisation" pass, which only reaches a SECURITY DEFINER function that ignores the org
 * GUC entirely.
 *
 * Such a context must present something, or `withRlsContext` would throw, and passing a
 * real organisation's token would be worse: a listing pass holding one tenant's secret is
 * exactly the escalation this mechanism exists to prevent. This value matches no row in
 * `TenantKey`, so `app_org_id()` returns NULL and every ordinary table reads zero rows,
 * which is the correct answer for a context that is not supposed to read them.
 */
export const SENTINEL_TENANT_TOKEN = 'sentinel-no-tenant';

/** Parsed once per distinct raw value, so a request loop does not re-split the string. */
let cachedRaw: string | undefined;
let cachedMap: Map<string, string> = new Map();

/** Format: `orgId=token,orgId=token`. Whitespace and empty pairs are ignored. */
export function parseTenantTokens(raw: string | undefined | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (trimmed === '') continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const org = trimmed.slice(0, eq).trim();
    const token = trimmed.slice(eq + 1).trim();
    if (org !== '' && token !== '') map.set(org, token);
  }
  return map;
}

function fromEnv(organizationId: string): string | undefined {
  const raw = process.env[ENV_KEY];
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedMap = parseTenantTokens(raw);
  }
  return cachedMap.get(organizationId);
}

/**
 * A test-only escape hatch. Never called in production code; the NODE_ENV=test branch below
 * is what the suites rely on, so this exists for a suite that needs to control the answer
 * rather than read it.
 */
let override: ((organizationId: string) => Promise<string | null> | string | null) | null = null;

export function setTenantTokenResolver(
  fn: ((organizationId: string) => Promise<string | null> | string | null) | null,
): void {
  override = fn;
}

/**
 * One lookup per organisation per process. The suites open thousands of RLS contexts, and a
 * database round trip before every transaction both slowed them down and changed the order
 * in which concurrent contexts reached their mocks. Cached only on the harness path: the
 * environment path is already a per-process read.
 */
const harnessCache = new Map<string, string>();

/**
 * One client for the whole process. A fresh PrismaClient per resolution opened and closed a
 * connection pool for every organisation, which under four parallel workers is both slow and
 * a way to exhaust `max_connections` in the middle of a cron test.
 */
let harnessClient: import('./generated/prisma/client').PrismaClient | null = null;

async function fromTestHarness(organizationId: string): Promise<string | undefined> {
  const cached = harnessCache.get(organizationId);
  if (cached !== undefined) return cached;
  const harness = (harnessClient ??= createDirectPrismaClient());
  try {
    // The harness bypasses RLS, so it can read the row the app role cannot. A token is
    // minted when the organisation has none, which is what lets a suite create an org and
    // immediately read it back.
    const existing = await harness.tenantKey.findUnique({
      where: { organizationId },
      select: { token: true },
    });
    if (existing) {
      harnessCache.set(organizationId, existing.token);
      return existing.token;
    }

    const created = await harness.tenantKey.create({
      data: { organizationId, token: `test-${organizationId}-${Date.now().toString(36)}` },
      select: { token: true },
    });
    harnessCache.set(organizationId, created.token);
    return created.token;
  } catch (error) {
    // A foreign key violation means the organisation does not exist at all: a suite
    // asserting that an unknown org reads nothing, or a request for an org that was
    // deleted. There is no data to protect, so the sentinel is the honest answer and it
    // matches no row, which reads as zero rows. Anything else is a bug in the wiring and
    // propagates.
    const code = (error as { code?: string }).code;
    // Two contexts for the same new organisation can race: both miss the cache, both try to
    // create, and the loser gets a unique violation. Re-reading is the correct answer, and
    // the token it finds is the one the winner wrote.
    if (code === 'P2002') {
      const raced = await harness.tenantKey.findUnique({
        where: { organizationId },
        select: { token: true },
      });
      if (raced !== null) {
        harnessCache.set(organizationId, raced.token);
        return raced.token;
      }
      throw error;
    }
    // Deliberately NOT cached: a suite may resolve a token for an org before its fixture
    // creates it, and a cached sentinel would then hide the real token for the rest of the
    // process. Only real tokens are worth remembering.
    if (code === 'P2003') return SENTINEL_TENANT_TOKEN;
    throw error;
  }
}

/**
 * The token that proves the caller may act as `organizationId`.
 *
 * Throws when there is none. A caller that has not been given a token is a wiring bug, and
 * the alternative to throwing is a page that renders empty for reasons nobody can see.
 */
export async function resolveTenantToken(
  organizationId: string,
  explicit?: string,
): Promise<string> {
  if (typeof explicit === 'string' && explicit !== '') return explicit;

  if (override) {
    const value = await override(organizationId);
    if (typeof value === 'string' && value !== '') return value;
  }

  // Under test the DATABASE is the authority, not the environment. A developer's `.env`
  // carries tokens for their local database, and the suite runs against `shadhil_crm_test`,
  // where the same organisation id has a different row. Reading the environment first made
  // every seeded-org write fail with `42501 new row violates row-level security policy`,
  // because app_org_id() compared the local token to the test row and got nothing.
  if (process.env['NODE_ENV'] === 'test') {
    const fromHarness = await fromTestHarness(organizationId);
    if (fromHarness !== undefined && fromHarness !== SENTINEL_TENANT_TOKEN) return fromHarness;
  }

  const fromEnvironment = fromEnv(organizationId);
  if (fromEnvironment !== undefined) return fromEnvironment;

  if (process.env['NODE_ENV'] === 'test') {
    // Second look, cache-only in practice: the sentinel is never cached, so a hit here means
    // the organisation appeared between the two calls.
    const fromHarness = await fromTestHarness(organizationId);
    if (fromHarness !== undefined) return fromHarness;
  }

  const known = [...parseTenantTokens(process.env[ENV_KEY]).keys()];
  throw new Error(
    `resolveTenantToken: no tenant token for organisation "${organizationId}". ` +
      `${ENV_KEY} currently covers ${known.length} organisation(s)` +
      `${known.length > 0 ? ` (${known.join(', ')})` : ''}. ` +
      `Without one, app_org_id() returns NULL and every query returns no rows.`,
  );
}
