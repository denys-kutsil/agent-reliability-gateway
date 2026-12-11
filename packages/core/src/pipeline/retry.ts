import { isWrite, type HttpMethod, type UpstreamResult } from "../types.js";

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  capDelayMs: number;
}

/**
 * Is it safe to send this request again?
 * - 429 and 503: the provider refused before doing anything, safe for any method.
 * - a timeout or network error on a read: reading twice changes nothing.
 * - a timeout or network error on a write: the action may have happened, so never repeat it
 *   blindly (reconcile decides, ARG-10).
 * - everything else (4xx, 401, other 5xx): repeating gives the same answer or is unsafe.
 */
export function isRetryable(method: HttpMethod, result: UpstreamResult): boolean {
  if (result.kind === "response") return result.status === 429 || result.status === 503;
  return !isWrite(method);
}

/**
 * Full jitter: a random wait between 0 and min(cap, base * 2^attempt).
 * `attempt` is 0 for the first retry. `random` returns a number in [0, 1).
 */
export function fullJitterDelayMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number,
): number {
  const ceiling = Math.min(policy.capDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

/** Reads `Retry-After` (seconds, or an HTTP date) as milliseconds from now. */
export function parseRetryAfterMs(
  headers: Record<string, string>,
  nowMs: number,
): number | undefined {
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after");
  if (!entry) return undefined;
  const value = entry[1].trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

/** The provider's `Retry-After` wins over our own jitter; without it, full jitter. */
export function retryDelayMs(
  attempt: number,
  policy: RetryPolicy,
  result: UpstreamResult,
  nowMs: number,
  random: () => number,
): number {
  if (result.kind === "response") {
    const asked = parseRetryAfterMs(result.headers, nowMs);
    if (asked !== undefined) return asked;
  }
  return fullJitterDelayMs(attempt, policy, random);
}
