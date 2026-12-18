import type {
  Clock,
  LearnedRate,
  RateLimitDecision,
  RateLimitStore,
  RateSignal,
} from "../../ports.js";
import type { RateLimitConfig } from "../../types.js";
import {
  afterRateLimited,
  afterSuccess,
  lowerCeiling,
  startAdaptiveRate,
  type AdaptiveRate,
} from "../../pipeline/adaptive-rate.js";

interface Bucket {
  tokens: number;
  updatedAt: number;
  capacity: number;
  rate: AdaptiveRate;
  /** The provider said "wait until then" (Retry-After, or remaining 0 with a reset time). */
  blockedUntil: number;
  /** When recent calls went out, so a 429 can tell how fast we were going. */
  sentAt: number[];
  rateLimited: number;
  hint?: { observedPerSecond: number; suggestedPerSecond: number };
}

const RECENT_MS = 1000;
/** A 429 at N requests per second suggests staying a quarter under N. */
const SUGGEST_SHARE = 0.75;
const MIN_CALLS_TO_JUDGE = 3;

/**
 * Token bucket: starts full, refills continuously, never holds more than `capacity`.
 * It learns (ARG-61): a 429 halves the refill rate, a run of successes raises it again in small
 * steps up to the configured rate, and the provider's headers can lower that top.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, Bucket>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  #bucket(key: string, limit: RateLimitConfig): Bucket {
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = {
        tokens: limit.capacity,
        updatedAt: this.#clock.now(),
        capacity: limit.capacity,
        rate: startAdaptiveRate(limit.refillPerSecond),
        blockedUntil: 0,
        sentAt: [],
        rateLimited: 0,
      };
      this.#buckets.set(key, bucket);
    }
    return bucket;
  }

  /** Adds the tokens earned since the last look, at the rate that is valid now. */
  #refill(bucket: Bucket, now: number): void {
    const earned = ((now - bucket.updatedAt) / 1000) * bucket.rate.ratePerSecond;
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + earned);
    bucket.updatedAt = now;
  }

  #recent(bucket: Bucket, now: number): number {
    bucket.sentAt = bucket.sentAt.filter((at) => now - at < RECENT_MS);
    return bucket.sentAt.length;
  }

  tryConsume(routeId: string, limit: RateLimitConfig): Promise<RateLimitDecision> {
    const now = this.#clock.now();
    const bucket = this.#bucket(routeId, limit);
    this.#refill(bucket, now);

    if (now < bucket.blockedUntil) {
      return Promise.resolve({ allowed: false, retryAfterMs: bucket.blockedUntil - now });
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.#recent(bucket, now);
      bucket.sentAt.push(now);
      return Promise.resolve({ allowed: true });
    }
    const retryAfterMs = Math.ceil(((1 - bucket.tokens) / bucket.rate.ratePerSecond) * 1000);
    return Promise.resolve({ allowed: false, retryAfterMs });
  }

  observe(key: string, limit: RateLimitConfig, signal: RateSignal): Promise<void> {
    const now = this.#clock.now();
    const bucket = this.#bucket(key, limit);
    this.#refill(bucket, now);

    if (signal.kind === "rate_limited") {
      const observed = this.#recent(bucket, now);
      bucket.rate = afterRateLimited(bucket.rate);
      // The provider is out of patience: no token until it has refilled at the slower rate.
      bucket.tokens = Math.min(bucket.tokens, 0);
      if (signal.retryAfterMs !== undefined) {
        bucket.blockedUntil = Math.max(bucket.blockedUntil, now + signal.retryAfterMs);
      }
      bucket.rateLimited++;
      const suggested = Math.max(1, Math.floor(observed * SUGGEST_SHARE));
      // Climbing back must not walk into the same wall: the top becomes the suggested rate. Too
      // few calls say little about the speed (a 429 on the first call may be a quota, not a rate).
      if (observed >= MIN_CALLS_TO_JUDGE) bucket.rate = lowerCeiling(bucket.rate, suggested);
      // Keep the lowest rate at which 429s started: that is the best guess of the real limit.
      if (!bucket.hint || observed < bucket.hint.observedPerSecond) {
        bucket.hint = { observedPerSecond: observed, suggestedPerSecond: suggested };
      }
      return Promise.resolve();
    }

    if (signal.ratePerSecond !== undefined) {
      bucket.rate = lowerCeiling(bucket.rate, signal.ratePerSecond);
    }
    bucket.rate = afterSuccess(bucket.rate);
    if (signal.remaining === 0 && signal.resetMs !== undefined) {
      bucket.blockedUntil = Math.max(bucket.blockedUntil, now + signal.resetMs);
    }
    return Promise.resolve();
  }

  learned(): LearnedRate[] {
    return [...this.#buckets].map(([key, b]) => ({
      key,
      currentPerSecond: b.rate.ratePerSecond,
      ceilingPerSecond: b.rate.ceilingPerSecond,
      rateLimited: b.rateLimited,
      ...(b.hint ? { hint: b.hint } : {}),
    }));
  }
}
