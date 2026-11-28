/**
 * The `[projectSlug]` segment of a pathname, or null when the path is not a
 * project route.
 *
 * Why this exists at all: `notFound()` inside the project layout cannot set the
 * response status. By the time that layout renders, `/[orgSlug]/loading.tsx` has
 * already streamed the shell, so the headers say 200 and the not-found page
 * arrives as a 200 body. The lookup therefore has to happen one level up, in the
 * org layout, which resolves before that boundary flushes. It needs to know the
 * project slug, and a layout only receives its own segment, so proxy.ts copies
 * the pathname onto a request header and this parses it back. 2026-11-28.
 */
export function projectSlugFromPath(pathname: string): string | null {
  const match = /^\/[^/]+\/projects\/([^/]+)(?:\/|$)/.exec(pathname);
  if (match === null) return null;

  const raw = match[1];
  if (raw === undefined) return null;

  // `/projects/%2E%2E` and friends would resolve to a different path than the
  // one that was matched; refuse rather than hand a decoding surprise to the API.
  let slug: string;
  try {
    slug = decodeURIComponent(raw);
  } catch {
    return null;
  }

  if (slug.length === 0 || slug.includes('/') || slug === '.' || slug === '..') return null;
  return slug;
}
