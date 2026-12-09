/**
 * Sanitise a post-login `next` target to a same-origin path, defeating open
 * redirects. `startsWith('/')` alone is not enough, a protocol-relative
 * `//evil.com` (or the backslash variant `/\evil.com`) also starts with '/' and
 * the WHATWG URL parser resolves it to an external origin. Anything that is not
 * a plain internal path collapses to "/".
 */
export function safeInternalPath(next: string | null | undefined): string {
  if (!next || !next.startsWith("/")) return "/";
  if (next.startsWith("//") || next.startsWith("/\\")) return "/";
  // The parser also drops tabs and newlines, so "/\t/evil.com" is "//evil.com"
  // to it. Resolve the way the redirect will and keep only a same-origin result.
  const base = "https://center.invalid";
  let url: URL;
  try {
    url = new URL(next, base);
  } catch {
    return "/";
  }
  if (url.origin !== base || !url.pathname.startsWith("/") || url.pathname.startsWith("//")) {
    return "/";
  }
  return url.pathname + url.search + url.hash;
}
