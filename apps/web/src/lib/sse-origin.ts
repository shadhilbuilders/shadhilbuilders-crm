// Origin gate for the SSE BFF proxy (T-SSE-ORIGIN, 2026-12-10).
//
// Lives here rather than in the route file because a Next route module may only
// export reserved names (GET, dynamic, ...) - a helper exported from
// app/api/sse/[...path]/route.ts is a build error, and a helper that is NOT
// exported cannot be tested.
//
// Why this exists at all: the SSE proxy takes a ticket and pipes bytes to the
// realtime service. Without an origin check, any page could drive a signed-in
// visitor's browser into opening streams through our own server.
//
// WHY THE HOST FALLBACK EXISTS. The allowlist defaulted to localhost and the
// production stack never set ALLOWED_SSE_ORIGINS, so every real browser in
// production got 403 "Origin not allowed" while local dev worked perfectly -
// the notification bell, the chat stream and the audit feed were all dead on
// the live site. Verified live before the fix:
//
//   GET https://crm.shadhilbuilders.in/api/sse/notifications
//   Origin: https://crm.shadhilbuilders.in   ->  403 {"message":"Origin not allowed"}
//
// Accepting the request's own origin closes that hole without a deployment
// variable to remember. It stays safe for the purpose this check serves: the
// threat is a FOREIGN page opening streams, and a foreign page cannot forge
// Host (the proxy routes on it). A same-origin request is exactly what it says
// it is.

/** Extra origins allowed beyond the deployment's own (the Expo app, an admin
 *  host, or anything behind a proxy that rewrites Host). Comma-separated. */
function configuredOrigins(): string[] {
  return (process.env.ALLOWED_SSE_ORIGINS ?? 'http://localhost:3000,http://localhost:8081')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

/** The origin this request was served under, read from its own headers. */
export function requestOrigin(headers: Headers): string | null {
  const host = headers.get('host');
  if (host === null || host.length === 0) return null;
  const proto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ?? 'https';
  return `${proto}://${host}`;
}

/** True when the request's Origin may open a stream through this deployment. */
export function isAllowedSseOrigin(headers: Headers): boolean {
  const origin = headers.get('origin');
  // Absent Origin (curl, server-to-server) is allowed: the check defends
  // against a browser page, and a non-browser caller cannot be tricked.
  if (origin === null) return true;
  if (configuredOrigins().includes(origin)) return true;
  return origin === requestOrigin(headers);
}
