// Boot-time env validation (T-G8 / eng review A2 - 2026-09-03).
//
// Fail-fast at the very first line of main.ts:bootstrap so a
// misconfigured container exits with a clear, multi-line error listing
// every missing or malformed env var - not a half-initialized NestJS
// app failing on the first Redis call. The previous behavior was:
//
//   process.env.REDIS_URL ?? 'redis://localhost:6379'
//
// ...which silently lost pub/sub + cron locks in production when the real
// env var was missing. Same pattern for JWT_SECRET, BETTER_AUTH_URL, etc.
//
// This module owns ONE function: assertBootEnv(). Tests live next door
// (boot-env.test.ts) and exercise every required var + every branch of
// the URL/length validators. Importing it from main.ts keeps the
// runtime gate visible at the very top of bootstrap().

export interface BootEnv {
  DATABASE_URL: string;
  DIRECT_DATABASE_URL: string;
  REDIS_URL: string;
  JWT_SECRET: string;
  JWT_ISSUER: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  POOL_MODE: 'session';
  CORS_ORIGINS: string;
  API_PORT: number;
  NODE_ENV: 'development' | 'production' | 'test';

  // T-E2b Telegram alert config - all optional at boot. Empty
  // string / default values mean the alerts module will no-op with
  // a one-time warn.
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHANNEL_ID: string;
  TELEGRAM_BOT_NAME: string;
  TELEGRAM_ALERT_THRESHOLD: number;
  TELEGRAM_ALERT_COOLDOWN_MS: number;

  // Shared public API key (required). Guards BOTH anonymous public endpoints
  // - POST /api/public/feedback and POST /api/public/leads - via ApiKeyGuard
  // (constant-time header compare). One key keeps config simple; the landing
  // page holds the same value in CRM_PUBLIC_API_KEY. Fail-fast on absence
  // (T-G8): without it the public endpoints would refuse to boot rather than
  // silently accept any/no key.
  PUBLIC_API_KEY: string;

  // Organization ID for anonymous public endpoints (feedback + leads).
  // Both public writes run under a synthetic RLS context that needs an
  // organizationId. Required at boot so the app never silently writes to
  // the wrong tenant. Must be a valid ULID (26 chars) or UUID (36 chars).
  PUBLIC_ORG_ID: string;
  // Destination owner for a landing enquiry when the manager-assignment
  // engine matches no rule and the team has no default assignee. Must be a
  // real staff user id (TELECALLER/SALES_EXEC/MANAGER). NOT gated at boot -
  // it's a DB-dependent id, so the service throws a clear 400 if it's unset
  // (a missing id shouldn't take the whole API down; only the leads route).
  LEADS_FALLBACK_OWNER_ID?: string;

  // Facebook/Meta Lead Ads (2026-12-04) - all optional. A deploy that does not
  // run Facebook ads leaves them blank and the /api/webhooks/facebook path
  // no-ops (verify fails, or handler logs "not configured"). Fail-fast is wrong
  // here for the same reason as LEADS_FALLBACK_OWNER_ID: a DB-dependent token
  // should not take the whole API down.
  //   FB_PAGE_TOKEN          Page access token used to fetch the lead from Graph.
  //   FB_PAGE_ID             The Page id; if set, changes from other Pages are ignored.
  //   FB_APP_SECRET          Only needed if Lead Ads uses a DIFFERENT Meta app than
  //                          WhatsApp (the signature guard accepts either secret).
  //   FB_LEADGEN_VERIFY_TOKEN The GET-handshake token; falls back to WA_WEBHOOK_VERIFY_TOKEN.
  //   FB_LEADGEN_PROJECT_SLUG Default project for FB leads; falls back to LEADS_FALLBACK_PROJECT_ID.
  FB_PAGE_TOKEN?: string;
  FB_PAGE_ID?: string;
  FB_APP_SECRET?: string;
  FB_LEADGEN_VERIFY_TOKEN?: string;
  FB_LEADGEN_PROJECT_SLUG?: string;
}

export class BootEnvError extends Error {
  constructor(public readonly issues: readonly string[]) {
    super(
      `[boot-env] ${issues.length} required env var(s) invalid:\n${issues.join('\n')}\n` +
        `Refusing to start. Fix .env (or the deploy platform env vars) and retry.`,
    );
    this.name = 'BootEnvError';
  }
}

/**
 * Validate every required env var. Throws BootEnvError with the full
 * list of issues if anything is missing or malformed. Otherwise returns
 * the parsed env (typed) so callers don't need to re-read process.env.
 */
export function assertBootEnv(env: NodeJS.ProcessEnv = process.env): BootEnv {
  const issues: string[] = [];

  const required = (name: string, minLength?: number): string | null => {
    const value = env[name];
    if (value === undefined || value === '') {
      issues.push(`  - ${name}: missing (required)`);
      return null;
    }
    if (minLength !== undefined && value.length < minLength) {
      issues.push(`  - ${name}: must be at least ${minLength} chars (got ${value.length})`);
      return null;
    }
    return value;
  };

  const DATABASE_URL = required('DATABASE_URL') ?? '';
  const DIRECT_DATABASE_URL = required('DIRECT_DATABASE_URL') ?? '';
  const REDIS_URL = required('REDIS_URL') ?? '';
  const JWT_SECRET = required('JWT_SECRET', 32) ?? '';
  const JWT_ISSUER = required('JWT_ISSUER') ?? '';
  const BETTER_AUTH_SECRET = required('BETTER_AUTH_SECRET', 32) ?? '';
  const BETTER_AUTH_URL = env['BETTER_AUTH_URL'] ?? '';
  if (BETTER_AUTH_URL === '') {
    issues.push('  - BETTER_AUTH_URL: missing (required)');
  } else {
    try {
      new URL(BETTER_AUTH_URL);
    } catch {
      issues.push(`  - BETTER_AUTH_URL: not a valid URL (got "${BETTER_AUTH_URL}")`);
    }
  }

  const POOL_MODE = env['POOL_MODE'] ?? '';
  if (POOL_MODE !== 'session') {
    issues.push(`  - POOL_MODE: must be 'session' for RLS (got "${POOL_MODE || '<unset>'}")`);
  }

  const CORS_ORIGINS = env['CORS_ORIGINS'] ?? 'http://localhost:3000,http://localhost:8081';

  // T-E2b Telegram alert env vars - ALL OPTIONAL. The alerts module
  // no-ops if any of these are missing (with a one-time warn at boot).
  // The dev experience is "Telegram disabled" rather than "boot fails".
  const TELEGRAM_BOT_TOKEN = env['TELEGRAM_BOT_TOKEN'];
  const TELEGRAM_CHANNEL_ID = env['TELEGRAM_CHANNEL_ID'];
  const TELEGRAM_BOT_NAME = env['TELEGRAM_BOT_NAME'];
  const rawAlertThreshold = env['TELEGRAM_ALERT_THRESHOLD'];
  const TELEGRAM_ALERT_THRESHOLD =
    rawAlertThreshold === undefined || rawAlertThreshold === ''
      ? 3
      : Number.parseInt(rawAlertThreshold, 10);
  if (!Number.isFinite(TELEGRAM_ALERT_THRESHOLD) || TELEGRAM_ALERT_THRESHOLD < 1) {
    issues.push(
      `  - TELEGRAM_ALERT_THRESHOLD: must be a positive integer (got "${rawAlertThreshold}")`,
    );
  }
  const rawCooldown = env['TELEGRAM_ALERT_COOLDOWN_MS'];
  const TELEGRAM_ALERT_COOLDOWN_MS =
    rawCooldown === undefined || rawCooldown === '' ? 900_000 : Number.parseInt(rawCooldown, 10);
  if (!Number.isFinite(TELEGRAM_ALERT_COOLDOWN_MS) || TELEGRAM_ALERT_COOLDOWN_MS < 0) {
    issues.push(
      `  - TELEGRAM_ALERT_COOLDOWN_MS: must be a non-negative integer (got "${rawCooldown}")`,
    );
  }

  const PUBLIC_API_KEY = required('PUBLIC_API_KEY', 16) ?? '';

  // PUBLIC_ORG_ID: required; must be a valid ULID (26 chars) or UUID (36
  // chars). Fail-fast so a wrong/absent tenant id is caught at boot, not by
  // the first public write silently landing in the wrong org.
  const rawOrgId = env['PUBLIC_ORG_ID'];
  const PUBLIC_ORG_ID = rawOrgId ?? '';
  if (PUBLIC_ORG_ID === '') {
    issues.push('  - PUBLIC_ORG_ID: missing (required)');
  } else if (PUBLIC_ORG_ID.length !== 26 && PUBLIC_ORG_ID.length !== 36) {
    issues.push(
      `  - PUBLIC_ORG_ID: must be a 26-char ULID or 36-char UUID (got ${PUBLIC_ORG_ID.length} chars)`,
    );
  }

  const LEADS_FALLBACK_OWNER_ID_raw = env['LEADS_FALLBACK_OWNER_ID'];
  const LEADS_FALLBACK_OWNER_ID =
    LEADS_FALLBACK_OWNER_ID_raw !== undefined && LEADS_FALLBACK_OWNER_ID_raw !== ''
      ? LEADS_FALLBACK_OWNER_ID_raw
      : undefined;

  const rawApiPort = env['API_PORT'];
  const API_PORT = rawApiPort === undefined ? 8080 : Number.parseInt(rawApiPort, 10);
  if (!Number.isFinite(API_PORT) || API_PORT <= 0) {
    issues.push(`  - API_PORT: not a positive integer (got "${rawApiPort}")`);
  }

  const NODE_ENV = (env['NODE_ENV'] ?? 'development') as BootEnv['NODE_ENV'];

  if (issues.length > 0) {
    throw new BootEnvError(issues);
  }

  return {
    DATABASE_URL,
    DIRECT_DATABASE_URL,
    REDIS_URL,
    JWT_SECRET,
    JWT_ISSUER,
    BETTER_AUTH_SECRET,
    BETTER_AUTH_URL,
    POOL_MODE: 'session',
    CORS_ORIGINS,
    API_PORT,
    NODE_ENV,
    // T-E2b Telegram alert config - optional. Surface on BootEnv so
    // consumers can read without re-parsing process.env. The
    // AlertsService receives these via the module factory, not
    // directly from BootEnv, but exposing them here makes "what
    // does the running process have configured?" easy to inspect.
    TELEGRAM_BOT_TOKEN: TELEGRAM_BOT_TOKEN ?? '',
    TELEGRAM_CHANNEL_ID: TELEGRAM_CHANNEL_ID ?? '',
    TELEGRAM_BOT_NAME:
      TELEGRAM_BOT_NAME !== undefined && TELEGRAM_BOT_NAME.length > 0
        ? TELEGRAM_BOT_NAME
        : 'ShadhilCRMAlertsBot',
    TELEGRAM_ALERT_THRESHOLD,
    TELEGRAM_ALERT_COOLDOWN_MS,
    PUBLIC_API_KEY,
    PUBLIC_ORG_ID,
    LEADS_FALLBACK_OWNER_ID,
    FB_PAGE_TOKEN: env['FB_PAGE_TOKEN'],
    FB_PAGE_ID: env['FB_PAGE_ID'],
    FB_APP_SECRET: env['FB_APP_SECRET'],
    FB_LEADGEN_VERIFY_TOKEN: env['FB_LEADGEN_VERIFY_TOKEN'],
    FB_LEADGEN_PROJECT_SLUG: env['FB_LEADGEN_PROJECT_SLUG'],
  };
}
