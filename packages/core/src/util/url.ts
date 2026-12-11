/**
 * Host (lower case, no port) and path (no query or fragment) of an absolute http(s) URL.
 * Uses the platform's URL parser, which also resolves `/a/../b` and `%2e%2e`: a route is matched
 * against the path the request will really reach, not against how it was spelled.
 */
export function parseUrl(url: string): { host: string; path: string } | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  return { host: parsed.hostname, path: parsed.pathname };
}
