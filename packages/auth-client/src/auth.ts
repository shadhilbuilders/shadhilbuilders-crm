// better-auth server instance.
// Shared between apps/web (Next.js catch-all) and apps/backend (NestJS auth).
//
// Eng review constraints baked in:
//   - A4: NO organization() plugin - Team is the single grouping concept
//   - JWT plugin (HS256, issuer: 'shadhil-crm') is the bridge to NestJS JwtStrategy
//   - admin() plugin for role gating (admin role check)
//
// T-S (2026-09-03): placeholder-password lockdown. The seed script
// (packages/database/src/seed.ts) provisions owner@/admin@/manager@/
// telecaller@/sales_exec@shadhilbuilders.in with a documented
// placeholder password per Plan §17 Input #5. If a production DB
// ever runs the seed, those credentials are live until manually
// rotated. The gate itself lives in apps/backend/src/auth/
// placeholder-gate.middleware.ts as a Nest middleware (sitting in
// front of the better-auth catch-all in BetterAuthMiddlewareModule).
// The placeholder email list is in packages/auth-client/
// placeholder-users.json - committed, lists the 5 seed emails. The
// file is empty in production deploys that don't run the seed; the
// gate is a no-op.

import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { jwt } from 'better-auth/plugins/jwt';
import { admin } from 'better-auth/plugins/admin';
// adminAc - better-auth's default admin permission statement set, reused as
// the definition for our ADMIN role key (Round 20).
import { adminAc } from 'better-auth/plugins/admin/access';

import { prisma } from '@shadhil/database';
import { createOrgForSignup } from './org-owner';
import { assertAuthEnv } from './env';

/** Normalize a free-text org name into a URL-safe slug ("Acme Co." -> "acme-co"). */
function slugifyOrgName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 96) || 'organization'
  );
}

const env = assertAuthEnv();

// `Auth` from better-auth has a deeply-parameterized inferred type that
// reaches into zod/better-auth internal paths. Treat as opaque from the
// consumer side; the runtime contract is what matters.
export const auth: any = betterAuth({
  database: prismaAdapter(prisma, { provider: 'postgresql' }),

  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
  },

  // E2E (2026-10-01): the e2e suite must not be able to rate-limit ITSELF.
  //
  // better-auth applies a production-default rate limit (measured: 429 with
  // `x-retry-after: 10`). The suite has ~28 specs and most call `login()`, so a
  // full run exhausts the window - and the symptom is not a clean failure: specs
  // time out in `waitForURL` after sign-in, several pass on retry once the window
  // rolls over, and `dashboard-audit` fails outright because it asserts
  // `expect(pageErrors).toEqual([])` and catches the 429 as a console error.
  //
  // Gated on `E2E_DISABLE_RATE_LIMIT` and NOT on NODE_ENV, deliberately: the CI
  // e2e job runs `next start` with NODE_ENV=production, because a production
  // build is the only way this app behaves like deployment (it is also the only
  // way several prod-only bugs surface - see the push-prompt and post-login
  // redirect fixes). So NODE_ENV cannot distinguish "staging the e2e harness"
  // from "a real deployment". A dedicated flag is explicit and fail-safe: unless
  // someone sets it, production behaviour is unchanged.
  //
  // The CI e2e job sets it (see .github/workflows/ci.yml). Nothing else does, so
  // a real deployment keeps the limiter even if it somehow shares an env with CI.
  ...(process.env['E2E_DISABLE_RATE_LIMIT'] === 'true' ? { rateLimit: { enabled: false } } : {}),

  // SECOND-ROUND AUDIT B4a (2026-08-31): the Prisma `User.role` column is a
  // NOT NULL Role enum with no default - better-auth's signUpEmail inserts a
  // bare user and Prisma rejects it ("Invalid value for argument `role`").
  // Declare role as an additional field with a server-side default so every
  // better-auth-created user lands with a valid enum role (team membership
  // is filled in by an admin afterward, via TeamMember - see below).
  user: {
    additionalFields: {
      role: {
        type: 'string',
        required: false,
        defaultValue: 'TELECALLER',
        input: false, // AR-8: roles are set by admins/seed only, never via signup input
      },
      // T-TEAM-AUTHORITATIVE (2026-09-13 clean cutover): `teamId` is not
      // an additionalField. Team membership is a TeamMember row, which
      // supports a user belonging to multiple teams - a single scalar
      // additionalField could never have modeled that. JWTs carry
      // sub/role/organizationId/email only.
      //
      // T-ORG (2026-09-11, eng review A4): Organization is the tenant axis.
      // It is a NOT NULL column with no DB default, so like `role` (B4a), a
      // bare better-auth signup insert would be rejected by Prisma. Declare
      // it as an additionalField with a server-side default so every
      // better-auth-created user lands in the bootstrap org. The jwt()
      // plugin embeds additionalFields into the token's `user` claim, which
      // is what `verifyJwt` (packages/auth-client/src/jwt.ts) reads and now
      // REQUIRES fail-closed. Signup-to-org routing is no longer deferred: the
      // organizationName field below creates a new org in user.create.after.
      // This default only covers a signup that names no organisation.
      organizationId: {
        type: 'string',
        required: false,
        defaultValue: 'ceid01lpfe1esm8jwsxid41k28',
        input: false,
      },
      // T-ORG-OWNER (2026-09-17): self-signup. When a sign-up supplies an
      // organization name, the user.create.after hook creates a NEW org
      // (createdBy = this user), sets the user's role=OWNER and reassigns
      // organizationId to it. input:true so the register form can send it.
      // Admin-created users / the existing seed path omit it (no new org).
      organizationName: {
        type: 'string',
        required: false,
        input: true,
      },
      // First-login password rotation (issue #8 slice 2, spec D3). The Prisma
      // column already drives the server gate (JwtAuthGuard returns 403
      // PASSWORD_CHANGE_REQUIRED while it is true), but the browser could not
      // see it - so the portal painted its masthead and ran a query before the
      // 403 bounced the buyer. Exposing it on the session lets the portal gate
      // BEFORE rendering, which is what the spec promises ("we always show the
      // change-password page").
      //
      // input:false is load-bearing: only UsersService.create (CUSTOMER), the
      // seed and changePassword() may write it. A signup payload must never be
      // able to claim it is already rotated.
      //
      // Not a security boundary - it is a snapshot read from the session. A
      // flag armed by an admin mid-session still lands on the 403 backstop.
      mustChangePassword: {
        type: 'boolean',
        required: false,
        defaultValue: false,
        input: false,
      },
    },
  },

  // Per better-auth-best-practices skill: jwt + admin only.
  // NO organization() - Team model is the single grouping.
  plugins: [
    jwt({
      jwt: {
        issuer: 'shadhil-crm',
        audience: 'shadhil-crm',
        expiresIn: '7d',
      },
    }),
    // AR-2/B4a: admin() plugin injects role: options.defaultRole ??
    // "user" on user.create. "user" is not a Prisma Role enum value ->
    // signUpEmail always failed. Set it.
    //
    // Role model (Round 20/21, 2026-08-31 → 2026-09-03): one OWNER
    // (seed + partial unique index only - the API can never create one)
    // bootstraps ADMINs; ADMIN creates MANAGER users; each MANAGER
    // creates TELECALLER/SALES_EXEC under their team.
    // roles: our Prisma Role keys mapped to better-auth statement sets -
    // ADMIN reuses the stock adminAc; OWNER (org owner, exactly one per
    // DB constraint) also gets adminAc. adminRoles then gates better-auth
    // admin endpoints to OWNER + ADMIN (case-insensitive match).
    admin({
      defaultRole: 'TELECALLER',
      roles: {
        ADMIN: adminAc,
        OWNER: adminAc,
      },
      adminRoles: ['OWNER', 'ADMIN'],
    }),
  ],

  trustedOrigins: [
    'http://localhost:3000', // Next.js web (dev)
    'http://localhost:8081', // Expo dev server
    // Testing the app from a phone before deploying: the web dev server binds
    // 0.0.0.0, so the phone reaches it on this host. The browser only ever
    // talks to :3000 (BFF and SSE are proxied server-side), so one entry is
    // enough. Without it better-auth rejects sign-in with 403 INVALID_ORIGIN.
    'http://100.81.0.50:3000', // WSL tailnet IP (mobile testing)
    // Same dev server behind `tailscale serve`, which is the only way a phone
    // gets a secure context without a tunnel: the camera needs HTTPS, and a
    // tailnet IP over plain http is not one. The hostname only resolves inside
    // this tailnet, so it is no more reachable than the line above.
    'https://laptop-3pl765iv-2.taild43b86.ts.net',
    // The LAN route: a self-signed HTTPS proxy on the Windows host forwards to
    // this app. It exists because the phone could not reach the tailnet at all,
    // while the plain LAN hop worked. Same reason as the entries above: without
    // it better-auth answers every sign-in with 403 INVALID_ORIGIN.
    'https://192.168.0.107:8443', // Windows LAN address, HTTPS proxy to :3000
    'https://crm.shadhilbuilders.in', // user-facing app
    'https://api.crm.shadhilbuilders.in', // backend API
  ],

  // T-PERF-2 #1: cookie scope (plan Decision Audit #37).
  //
  // The default better-auth cookie scope is host-only - which is
  // exactly what we want. We must NOT enable `crossSubDomainCookies`
  // because that would set Domain: '.crm.shadhilbuilders.in' and
  // auto-send the session cookie to BOTH crm.shadhilbuilders.in
  // (the app) AND api.crm.shadhilbuilders.in (the API) per RFC 6265.
  //
  // If a future feature legitimately needs cross-subdomain cookies
  // (e.g., sharing session with admin.crm.shadhilbuilders.in), set
  // an EXPLICIT whitelist via `additionalCookies` so only the named
  // cookies cross, not the session token.
  //
  // Production deploys that need to override the default (e.g., to
  // share cookies with a *.shadhilbuilders.in marketing site) should
  // set BETTER_AUTH_ALLOW_CROSS_SUBDOMAIN_COOKIES=true, but the
  // default (and the recommendation for this deployment) is off.

  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,

  // T-SOFT-DELETE (2026-09-09): block sign-in for soft-deleted users.
  // A deleted user has User.deletedAt set; better-auth's email/password
  // sign-in would otherwise create a session for them. The canonical
  // better-auth pattern for "banned/deleted users can't sign in" is a
  // `databaseHooks.session.create.before` hook that returns false to
  // reject the session (the core types even cite it for banned users).
  databaseHooks: {
    user: {
      create: {
        after: async (user) => {
          // T-ORG-OWNER (2026-09-17): a self-signup that sent an
          // organizationName creates a brand-new org (createdBy = this
          // user), then promotes the user to OWNER and binds them to it.
          // Runs on the bare prisma client (auth-table + org INSERT path).
          // A throw here rejects the signup atomically - the org + role
          // write and the session issuance do not partially persist.
          await createOrgForSignup({ prisma, user, slugify: slugifyOrgName });
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          const user = await prisma.user.findUnique({
            where: { id: session.userId },
            select: { deletedAt: true },
          });
          // Soft-deleted user → do not issue a session (reject sign-in).
          if (user?.deletedAt) return false;
          return void 0;
        },
      },
    },
  },

  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // refresh once per day
  },
});

export type Auth = typeof auth;
