import type { RateSignal } from "../ports.js";
import { parseRetryAfterMs } from "./retry.js";

/** What the headers of one answer say about the provider's limit. All parts are optional. */
export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  /** Time until the window resets, in milliseconds from now. */
  resetMs?: number;
  /** `limit` spread over the window, when the provider says how long the window is. */
  ratePerSecond?: number;
}

const lowerCased = (headers: Record<string, string>): Map<string, string> =>
  new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value.trim()]));

/** A non-negative number, or undefined. Garbage in a header must never become a limit. */
function toNumber(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+(\.\d+)?$/.test(text)) return undefined;
  return Number(text);
}

/** `limit=100, remaining=50, reset=30` (IETF draft): the value of a "key=number" list. */
function field(list: string | undefined, name: string): number | undefined {
  const match = list?.match(new RegExp(`(?:^|[,;\\s])${name}\\s*=\\s*"?(\\d+(?:\\.\\d+)?)"?`, "i"));
  return toNumber(match?.[1]);
}

/**
 * `X-RateLimit-Reset` is a Unix time in some APIs and seconds from now in others. Nobody sends
 * a wait of 30 years, so a number that big is a date.
 */
function resetToMs(value: number, nowMs: number): number {
  const EPOCH_SECONDS_FROM = 1_000_000_000;
  return value >= EPOCH_SECONDS_FROM ? Math.max(0, value * 1000 - nowMs) : value * 1000;
}

/**
 * Reads the three families of rate-limit headers:
 * - `RateLimit: limit=100, remaining=50, reset=30` with `RateLimit-Policy: 100;w=60` (IETF draft)
 * - `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (older drafts)
 * - `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (GitHub, Twitter and others)
 * The first family found wins for each value.
 */
export function parseRateLimitHeaders(
  headers: Record<string, string>,
  nowMs: number,
): RateLimitInfo {
  const h = lowerCased(headers);
  const draft = h.get("ratelimit");
  const pick = (name: string): number | undefined =>
    field(draft, name) ??
    toNumber(h.get(`ratelimit-${name}`)) ??
    toNumber(h.get(`x-ratelimit-${name}`));

  const limit = pick("limit");
  const remaining = pick("remaining");
  const reset = pick("reset");
  const windowSeconds = field(h.get("ratelimit-policy")?.replace(/;/g, ","), "w");

  const info: RateLimitInfo = {};
  if (limit !== undefined) info.limit = limit;
  if (remaining !== undefined) info.remaining = remaining;
  if (reset !== undefined) info.resetMs = resetToMs(reset, nowMs);
  if (limit !== undefined && windowSeconds !== undefined && windowSeconds > 0) {
    info.ratePerSecond = limit / windowSeconds;
  }
  return info;
}

/**
 * What one answer teaches the rate limiter. A 429 is the strongest lesson; the provider's own
 * `Retry-After` is the best hint for how long, then its reset header.
 */
export function rateSignalOf(
  response: { status: number; headers: Record<string, string> },
  nowMs: number,
): RateSignal {
  const info = parseRateLimitHeaders(response.headers, nowMs);
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfterMs(response.headers, nowMs) ?? info.resetMs;
    return { kind: "rate_limited", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }
  return {
    kind: "ok",
    ...(info.remaining === undefined ? {} : { remaining: info.remaining }),
    ...(info.resetMs === undefined ? {} : { resetMs: info.resetMs }),
    ...(info.ratePerSecond === undefined ? {} : { ratePerSecond: info.ratePerSecond }),
  };
}
