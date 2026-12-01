/** Host and path of an absolute http(s) URL. The core has no `URL` type on purpose (no Node types). */
export function parseUrl(url: string): { host: string; path: string } | undefined {
  const match = /^https?:\/\/([^/?#:]+)(?::\d+)?([^?#]*)/i.exec(url);
  const host = match?.[1];
  if (host === undefined) return undefined;
  return { host: host.toLowerCase(), path: match?.[2] || "/" };
}
