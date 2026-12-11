// BFF fetch client (browser → /api/bff/* → NestJS).
//
// All client-side server-state goes through the BFF: the browser sends the
// better-auth session cookie; the /api/bff route handler mints the JWT and
// bridges to NestJS. Nothing in the browser ever handles a raw JWT.
//
// Role/session lookups use better-auth's useSession (react bindings).
//
// Import direction note: portal-routing.ts imports ONLY `type { Role }` from
// this file, which is erased at compile time - so importing its route
// constants here is not a runtime cycle.
import { PASSWORD_CHANGE_REQUIRED } from '@shadhil/api-types';

import { filenameFromContentDisposition } from '@/lib/lead-csv';
import { PORTAL_CHANGE_PASSWORD } from '@/lib/portal-routing';

export class ApiError extends Error {
  readonly status: number;
  /**
   * Stable machine-readable error code from the Nest envelope (T-TEAM-
   * AUTHORITATIVE, UI4: "extend web ApiError to preserve it"), e.g.
   * 'PROJECT_TEAM_HAS_LEADS', 'STALE_PREVIEW'. `null` when the backend
   * didn't emit a coded envelope (plain HttpException string bodies,
   * Zod validation-array 400s, etc.) - callers must not assume it's
   * always present.
   */
  readonly code: string | null;
  /** Arbitrary structured payload alongside `code` (e.g. affected counts). */
  readonly details: unknown;
  /**
   * The server's typed "trying again may work" flag (CodedErrorBody.retryable).
   * `null` when the envelope did not carry one: callers must not guess from the
   * status or the message text.
   */
  readonly retryable: boolean | null;

  constructor(
    message: string,
    status: number,
    code: string | null = null,
    details?: unknown,
    retryable: boolean | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

export type Role =
  | 'OWNER'
  | 'ADMIN'
  | 'MANAGER'
  | 'SALES_EXEC'
  | 'TELECALLER'
  | 'ENGINEER'
  | 'CUSTOMER'
  | 'MARKETING_MANAGER';

export const STAFF_ROLES: readonly Role[] = [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'SALES_EXEC',
  'TELECALLER',
  'ENGINEER', // issue #7 slice 1: site-staff, upload progress photos
  // Issue #8 slice 2: NOT staff, but it must be a KNOWN role: normalizeRole
  // throws on anything else, so a buyer's session would 500 without it.
  // Staff surfaces gate on nav/RLS, never on this list.
  'CUSTOMER',
  // 2026-12-11: same reason as CUSTOMER - not a staff lane, but a session
  // carrying this role must normalize or every page 500s at login.
  'MARKETING_MANAGER',
];

const ROLE_VALUES: readonly string[] = STAFF_ROLES;

function normalizeRole(raw: unknown): Role {
  const value = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (ROLE_VALUES.includes(value)) return value as Role;
  // Issue #7: fail-closed — an unrecognized role string must never masquerade
  // as a known role (the TELECALLER default pre-dates ENGINEER and could
  // silently grant an engineer the telecaller surface).
  throw new ApiError(`Unknown role in session payload: ${String(raw)}`, 500);
}

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  role: Role;
  organizationId: string | null;
  /**
   * First-login rotation still pending (issue #8 slice 2, spec D3). True only
   * while the account holds a staff-issued temporary password - the portal
   * refuses to render its record until it is false.
   *
   * A COURTESY snapshot from the session (@shadhil/auth additionalFields), not
   * the wall: JwtAuthGuard answers 403 PASSWORD_CHANGE_REQUIRED for every
   * business request until the flag clears, and `api()` routes that 403 to the
   * rotation screen. Defaults to false when the session omits the field, so a
   * stale session degrades to the 403 backstop instead of locking a buyer out
   * of a portal they are entitled to.
   */
  mustChangePassword: boolean;
};

/**
 * Pull the current session user out of a better-auth session payload.
 * `role` rides as an additional field on the user object
 * (@shadhil/auth user.additionalFields). Team membership is a TeamMember
 * row, not a session scalar.
 */
export function sessionUserFromSession(session: unknown): SessionUser | null {
  if (session === null || typeof session !== 'object') return null;
  const top = session as Record<string, unknown>;
  const user = (top.user ?? null) as Record<string, unknown> | null;
  if (user === null) return null;
  const id = typeof user.id === 'string' ? user.id : null;
  if (id === null) return null;
  const nestedOrg = (user.organizationId ?? top.organizationId ?? null) as unknown;
  return {
    id,
    name: typeof user.name === 'string' ? user.name : '',
    email: typeof user.email === 'string' ? user.email : '',
    role: normalizeRole(user.role),
    organizationId: typeof nestedOrg === 'string' ? nestedOrg : null,
    // Strict `=== true`: anything other than a real boolean true (missing
    // field, null from an older session row, a string) reads as "rotated".
    // Failing OPEN here is deliberate - see the type comment above.
    mustChangePassword: user.mustChangePassword === true,
  };
}

/**
 * Authenticated fetch through the BFF. Throws ApiError on non-2xx so
 * TanStack Query surfaces a typed error.
 *
 * T29 (PR3): accepts an optional `signal` (AbortSignal) and forwards
 * it to the underlying `fetch`. This makes TanStack Query's
 * internal `signal` (passed by `queryFn({ signal })`) actually
 * cancel the request when the query is unmounted, retried, or GC'd
 * after a 30s timeout. Without this, the network request would run
 * to completion even after the React tree dropped the consumer.
 */
export async function api<T>(
  path: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<T> {
  const response = await send(path, init);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/**
 * Authenticated file download through the BFF (2026-12-11: the leads CSV
 * export).
 *
 * Same base URL, session cookie and error envelope as `api()`, but a
 * successful body is written to disk instead of parsed as JSON: the export
 * answers `text/csv`, which `response.json()` rejects. The filename comes from
 * the server's `Content-Disposition` when it is relayed, so the file the
 * browser saves is the one the API named.
 */
export async function apiDownload(path: string, fallbackFilename: string): Promise<void> {
  const response = await send(path);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filenameFromContentDisposition(
      response.headers.get('content-disposition'),
      fallbackFilename,
    );
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // The anchor has already handed the URL to the browser; revoking on the
    // next tick keeps the click from racing the revoke.
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 0);
  }
}

/**
 * One request, one set of transport rules: the BFF prefix, the credentials,
 * the 401 bounce, the password-rotation 403 and the Nest error envelope. Both
 * `api()` (JSON) and `apiDownload()` (bytes) build on it so a fix to any of
 * those rules reaches both.
 */
async function send(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const { json, signal, headers, ...rest } = init;

  const response = await fetch(`/api/bff${path}`, {
    ...rest,
    // Forward AbortSignal from the caller (TanStack Query passes one
    // via queryFn context). If the signal aborts, fetch throws
    // AbortError, which TanStack surfaces as a normal error.
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    credentials: 'same-origin',
  });

  if (response.status === 401) {
    // Let the proxy middleware bounce to /login on next navigation.
    window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`;
    throw new ApiError('Not authenticated', 401);
  }
  if (response.status === 403) {
    // T-S hardening (Week 5, 2026-09-04): the JwtAuthGuard returns
    // 403 + PASSWORD_CHANGE_REQUIRED when the session is valid but
    // the user's mustChangePassword flag is still true. Bounce to
    // /change-password so the seed users (owner/admin/manager/
    // telecaller/sales_exec) can rotate their placeholder password
    // on first sign-in. The demo user is exempted in the migration
    // so this redirect never fires for demo@shadhilbuilders.in.
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      /* not JSON - fall through to the generic 403 handler below */
    }
    if (
      body !== null &&
      typeof body === 'object' &&
      'code' in body &&
      (body as { code?: unknown }).code === PASSWORD_CHANGE_REQUIRED
    ) {
      // Audience-specific destination (2026-11-10). A CUSTOMER must rotate
      // inside the portal shell (masthead + Sign out, no Cancel), while staff
      // use the guest page. The backend cannot decide this for us - it does not
      // know which shell the request came from - so the path we are on is the
      // signal: a portal request can only belong to a buyer.
      const target = window.location.pathname.startsWith('/portal')
        ? PORTAL_CHANGE_PASSWORD
        : '/change-password';
      window.location.href = target;
      throw new ApiError('Password change required', 403);
    }
  }
  if (!response.ok) {
    // autoplan 2026-09-07 (DX Pass 3): unwrap the Nest exception envelope
    // {"message": "..."} so toasts show the human message ("This lead is
    // WON - it cannot be deleted..."), not `API 409: {"message": ...}`.
    // Falls back to the previous raw form for non-JSON bodies (keeps the
    // Zod 400 arrays readable as before for existing call sites).
    const detail = await response.text().catch(() => '');
    let human: string | null = null;
    let code: string | null = null;
    let details: unknown;
    let retryable: boolean | null = null;
    if (detail.length > 0) {
      try {
        const parsed = JSON.parse(detail) as {
          message?: unknown;
          code?: unknown;
          details?: unknown;
          retryable?: unknown;
        };
        if (typeof parsed.message === 'string') human = parsed.message;
        else if (Array.isArray(parsed.message)) human = parsed.message.join('; ');
        // CodedException envelope (T-TEAM-AUTHORITATIVE, UI4): a stable
        // machine-readable `code` alongside the human message.
        if (typeof parsed.code === 'string') code = parsed.code;
        if ('details' in parsed) details = parsed.details;
        if (typeof parsed.retryable === 'boolean') retryable = parsed.retryable;
      } catch {
        /* not JSON - keep raw detail */
      }
    }
    throw new ApiError(
      human ??
        (detail.length > 0
          ? `API ${response.status}: ${detail.slice(0, 300)}`
          : `API ${response.status} ${response.statusText}`),
      response.status,
      code,
      details,
      retryable,
    );
  }
  return response;
}

/** Append optional list filters to a query string (skips null/undefined/''). */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}
