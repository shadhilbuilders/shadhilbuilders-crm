// ────────────────────────────────────────────────────────────────────────────
// Shadhil Builders CRM - RLS context helper
// ────────────────────────────────────────────────────────────────────────────
// Sets the per-request session variables that drive PostgreSQL Row-Level
// Security policies. Must be called inside a transaction (uses SET LOCAL)
// so the vars are scoped to that transaction only - no cross-request bleed.
//
// Usage:
//   const result = await withRlsContext(prisma, {
//     userId: 'cuid',
//     role:   'TELECALLER',
//     organizationId: 'cuid',
//   }, async (tx) => {
//     return tx.lead.findMany();
//   });
//
// ENG REVIEW A5: requires POOL_MODE=session in PgBouncer. The bare client
// (this module's `prisma` export) is NOT subject to RLS because the DB
// role used is typically the owner/migration role.
//
// SECOND-ROUND AUDIT (AR-1b, 2026-08-31): the app now connects as the
// non-owner role `shadhil_app` on the pooled DATABASE_URL, and every policy
// table is FORCE ROW LEVEL SECURITY (policies.sql), so this transaction
// context is what actually gates visibility.
// ────────────────────────────────────────────────────────────────────────────

import type { PrismaClient } from './generated/prisma/client';

import { resolveTenantToken } from './tenant-tokens';

// OWNER is org-owner (DB enum has it) but carries no RLS powers of its
// own - withRlsContext downcasts it to ADMIN. There is EXACTLY ONE owner
// (partial unique index one_owner, migration 20260831110200); they
// bootstrap admins and are outside the business surfaces (no leads, no
// teams) by design.
//
// CRON_SERVICE is a service-account marker, NOT a real user role - it
// lives only in the Postgres `app.user_role` GUC set by withRlsContext
// so the reminder cron's claim UPDATE can satisfy the
// reminder_cron_service RLS policy. It has no Prisma enum value, no
// JWT claim (auth-client/Role excludes it), and no business-surface
// permissions. The cron uses `userId: 'cron-service'` to satisfy the
// NOT-NULL gate on audit inserts. See
// packages/database/prisma/migrations/20260907090000_reminder_cron_service_policy/
// for the policy and known-runtime-bugs.md Bug 8 for context.
//
// PUBLIC_API is the anonymous public-endpoint marker (feedback submit).
// Like CRON_SERVICE it is a GUC-only marker, not a Prisma enum / JWT
// claim. It has INSERT-only RLS power on the Feedback table
// (feedback_insert_public_api) and CANNOT read/mutate anything else.
// The public endpoint sets it via withRlsContext.
//
// INVITE_ACCEPT (2026-11-20) is the staff-invite acceptance marker. Like
// CRON_SERVICE/PUBLIC_API it is GUC-only: no Prisma enum value, no JWT
// claim, never accepted as input. Its entire authority is the token-scoped
// SET documented below:
//   - "Invite"  : SELECT + UPDATE (PENDING -> ACCEPTED) scoped to
//                 app.invite_token_hash (invite_select_token /
//                 invite_update_accept)
//   - "TeamMember": INSERT scoped to app.invite_team_id (the one team the
//                 invite names) and app.user_id (the new user itself)
//   - "AuditLog": INSERT for the invite.accept / user.create rows
// It cannot read leads, users, or any other org's data.
export type Role =
  | 'OWNER'
  | 'ADMIN'
  | 'MANAGER'
  | 'SALES_EXEC'
  | 'TELECALLER'
  | 'ENGINEER'
  | 'CUSTOMER'
  | 'MARKETING_MANAGER'
  | 'CRON_SERVICE'
  | 'PUBLIC_API'
  | 'INVITE_ACCEPT';

export interface RlsContext {
  userId: string;
  role: Role;
  /** T-ORG: the tenant the actor belongs to. Drives app.user_org_id so
   *  every org-scoped policy gates on it. */
  organizationId: string;
  /**
   * T-TENANT-TOKEN (2026-11-28): the secret that proves this caller may act as
   * `organizationId`. Optional because the normal resolution order (the API's
   * TENANT_TOKENS environment) covers every production caller without touching
   * them; pass it explicitly only when the token does not come from there.
   * No token anywhere is a throw, not an empty result.
   */
  tenantToken?: string;
  /**
   * 2026-11-20: sha256 of the RAW staff-invite token (hex). Set ONLY by the
   * accept path. Drives `app.invite_token_hash`, which is the entire fence
   * on the "Invite" table: the token arms match a row only when this equals
   * the row's stored `tokenHash`. Absent for every ordinary request, so
   * those arms evaluate NULL and match nothing (fail-closed) - the admin /
   * manager policies are what apply.
   */
  inviteTokenHash?: string;
  /**
   * 2026-11-20: the invite's `teamId`. Set ONLY by the accept path. Drives
   * `app.invite_team_id`, which scopes the TeamMember INSERT grant to
   * exactly the team the invite names - so acceptance can never add the new
   * user to a team the invite did not specify.
   *
   * Nullable because an invite can legitimately carry no team (a role that
   * needs none). A null/empty value leaves the GUC UNSET rather than set to
   * an empty string, so the TeamMember arm compares against NULL and writes
   * nothing - which is correct, since there is no membership to grant.
   */
  inviteTeamId?: string | null;
}

export type RlsTx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

/**
 * T-ORG (eng review Finding 4): single source of truth for deriving an
 * RlsContext from a JWT payload / actor. Every withRlsContext call site
 * should use this so adding an org dimension is one edit here, not ~50
 * scattered literal edits (DRY / AGENTS.md single-source-of-truth).
 *
 * Parameter is structural (not the auth-client JwtPayload type) so the
 * database package doesn't need to import from auth-client (which would
 * create a package cycle: auth-client imports @shadhil/database for prisma).
 */
export interface RlsActorLike {
  sub: string;
  role: Role;
  organizationId?: string | null;
}

export function rlsContextFrom(actor: RlsActorLike): RlsContext {
  return {
    userId: actor.sub,
    role: actor.role,
    organizationId: actor.organizationId ?? '',
  };
}

const ROLES: readonly string[] = [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'SALES_EXEC',
  'TELECALLER',
  // Issue #7 slice 1: site-staff role for progress-photo upload/read.
  // Policies: prisma/migrations/20261026160800_customer_progress_slice1.
  'ENGINEER',
  // Issue #8 slice 2: buyer role, read-only. Policies:
  // prisma/migrations/20261106160000_customer_portal_slice2.
  'CUSTOMER',
  // 2026-12-11: campaign role. Policies:
  // prisma/migrations/20261211010100_marketing_manager_rls. Missing here means
  // withRlsContext THROWS on the first query of every request, which reads as a
  // 500 on every page rather than as a role problem.
  'MARKETING_MANAGER',
  'CRON_SERVICE',
  'PUBLIC_API',
  // 2026-11-20: staff-invite acceptance. GUC-only marker (see the Role doc
  // block above) - it must be accepted here or withRlsContext throws.
  'INVITE_ACCEPT',
];

/**
 * Inline a string as a Postgres SQL literal.
 *
 * SET / SET LOCAL do NOT accept protocol bind parameters ($1) - that was the
 * latent breakage found live during AR verification (Prisma error 42601
 * "syntax error at or near $1", the very first withRlsContext call ever run
 * against a real database). Values are therefore inlined, using dollar-
 * quoting with a random nonce fence so user-influenced ids (cuids) can never
 * break out. Role additionally passed a closed-enum check below.
 */
function sqlLiteral(value: string): string {
  const nonce = Math.random().toString(36).slice(2, 8);
  const fence = `$shadhil_rls_${nonce}$`;
  return `${fence}${value}${fence}`;
}

/**
 * Run `fn` inside a transaction with PostgreSQL RLS session vars set.
 *
 * Guarantees:
 *   - Vars are scoped to THIS transaction (SET LOCAL) - no cross-request bleed.
 *   - role must be a valid Prisma Role enum value; anything else throws
 *     (fail-closed, AR-2 companion).
 *
 * T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): no longer sets
 * app.user_team_id. No RLS policy reads that GUC anymore - every
 * team-scoped policy resolves membership via `TeamMember` (ordinary staff)
 * or `Team.managerId` (managers), both queried directly against
 * app.user_id, which supports multi-team membership (a single-valued GUC
 * never could).
 */
export async function withRlsContext<T>(
  prisma: PrismaClient,
  ctx: RlsContext,
  fn: (tx: RlsTx) => Promise<T>,
): Promise<T> {
  // OWNER has no policies of its own - it travels as ADMIN at the RLS
  // layer (superset semantics: policies already treat 'ADMIN' as
  // unrestricted). Business surfaces key off the JWT's real role, so the
  // distinction is preserved above Postgres.
  //
  // CRON_SERVICE is a service-account marker - it must travel AS-IS so
  // the reminder_cron_service policy can match its GUC. Downcasting
  // would defeat the bypass.
  const rlsRole = ctx.role === 'OWNER' ? 'ADMIN' : ctx.role;
  // T-ORG: the org value always travels as-is (never downcast). An actor
  // without an org is a fail-closed state; the policies use
  // current_setting('app.user_org_id', true) which yields NULL here and
  // matches nothing.
  const orgValue = ctx.organizationId;

  if (!ROLES.includes(ctx.role)) {
    throw new Error(`withRlsContext: role "${ctx.role}" is not a valid Role enum value`);
  }
  if (typeof ctx.organizationId !== 'string' || ctx.organizationId.length === 0) {
    throw new Error(`withRlsContext: organizationId is required (got "${ctx.organizationId}")`);
  }

  // Resolved BEFORE the transaction opens, so a missing token fails as a clear error rather
  // than as a transaction that sets nothing and matches no rows.
  const tenantToken = await resolveTenantToken(orgValue, ctx.tenantToken);

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL app.user_id = ${sqlLiteral(ctx.userId)}`);
      // T-TENANT-TOKEN: the org GUC is only worth something next to this one. Every org
      // comparison reads (SELECT app_org_id()), which returns the org only when this token
      // matches that organisation's row in `TenantKey`.
      await tx.$executeRawUnsafe(`SET LOCAL app.tenant_token = ${sqlLiteral(tenantToken)}`);
      await tx.$executeRawUnsafe(`SET LOCAL app.user_role = ${sqlLiteral(rlsRole)}`);
      await tx.$executeRawUnsafe(`SET LOCAL app.user_org_id = ${sqlLiteral(orgValue)}`);

      // 2026-11-20: staff-invite fence. Both are set ONLY when present, so a
      // normal request leaves them unset and every invite policy arm that
      // reads them evaluates NULL -> matches nothing (fail-closed). The role
      // is NOT downcast for INVITE_ACCEPT: the ternary above only rewrites
      // OWNER, and these policies match the marker verbatim.
      if (ctx.inviteTokenHash !== undefined && ctx.inviteTokenHash.length > 0) {
        await tx.$executeRawUnsafe(
          `SET LOCAL app.invite_token_hash = ${sqlLiteral(ctx.inviteTokenHash)}`,
        );
      }
      // Emptiness matters: an invite with no team must leave the GUC UNSET.
      // Setting it to '' would make the TeamMember WITH CHECK compare
      // '' = '' against a text column that is never empty, which reads as
      // "no membership granted" only by accident. Unset is the honest state.
      if (typeof ctx.inviteTeamId === 'string' && ctx.inviteTeamId.length > 0) {
        await tx.$executeRawUnsafe(
          `SET LOCAL app.invite_team_id = ${sqlLiteral(ctx.inviteTeamId)}`,
        );
      }

      return fn(tx as unknown as RlsTx);
    },
    // Session pooling (pgbouncer, POOL_MODE=session) can make a pooled
    // connection checkout stall well past Prisma's tight defaults
    // (maxWait 2s / timeout 5s) when the server pool is busy under cron
    // load. The result was a noisy "expired transaction ... 5000 ms, however
    // ~19s passed" prisma:error + ERROR[Scheduler] pair from the outbound /
    // reminders crons - a pool stall, not slow SQL (the query itself is
    // sub-ms on an empty/idle table). Raise both so a legitimate checkout
    // wait doesn't kill the transaction; the query bound (100s floor) is far
    // beyond any realistic stall. This is the single gate every business
    // query flows through, so one bump covers all call sites.
    { maxWait: 10_000, timeout: 30_000 },
  );
}
