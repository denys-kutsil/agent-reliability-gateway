import type { Clock, RateLimitDecision, RateLimitStore } from "../../ports.js";
import type { RateLimitConfig } from "../../types.js";

/** Token bucket: starts full, refills continuously, never holds more than `capacity`. */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, { tokens: number; updatedAt: number }>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  tryConsume(routeId: string, limit: RateLimitConfig): Promise<RateLimitDecision> {
    const now = this.#clock.now();
    const bucket = this.#buckets.get(routeId) ?? { tokens: limit.capacity, updatedAt: now };
    const refilled = ((now - bucket.updatedAt) / 1000) * limit.refillPerSecond;
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + refilled);
    bucket.updatedAt = now;
    this.#buckets.set(routeId, bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return Promise.resolve({ allowed: true });
    }
    const retryAfterMs = Math.ceil(((1 - bucket.tokens) / limit.refillPerSecond) * 1000);
    return Promise.resolve({ allowed: false, retryAfterMs });
  }
}
