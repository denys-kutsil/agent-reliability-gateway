import { describe, expect, it } from "vitest";
import { FakeClock } from "../testing/fake-clock.js";
import { InMemoryRateLimitStore } from "./in-memory-rate-limit-store.js";

const limit = { capacity: 5, refillPerSecond: 2 };

describe("InMemoryRateLimitStore", () => {
  it("never allows more than the capacity at one instant", async () => {
    const store = new InMemoryRateLimitStore(new FakeClock());
    const results = await Promise.all(
      Array.from({ length: 1000 }, () => store.tryConsume("r", limit)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("says how long to wait when the bucket is empty", async () => {
    const store = new InMemoryRateLimitStore(new FakeClock());
    for (let i = 0; i < 5; i++) await store.tryConsume("r", limit);
    // one token needs 1/2 s to refill
    expect(await store.tryConsume("r", limit)).toEqual({ allowed: false, retryAfterMs: 500 });
  });

  it("refills with time but never above the capacity", async () => {
    const clock = new FakeClock();
    const store = new InMemoryRateLimitStore(clock);
    for (let i = 0; i < 5; i++) await store.tryConsume("r", limit);

    await clock.advance(1000); // 2 tokens back
    expect((await store.tryConsume("r", limit)).allowed).toBe(true);
    expect((await store.tryConsume("r", limit)).allowed).toBe(true);
    expect((await store.tryConsume("r", limit)).allowed).toBe(false);

    await clock.advance(60_000); // a long pause must not bank more than 5
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.tryConsume("r", limit)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  describe("learning (ARG-61)", () => {
    const fast = { capacity: 4, refillPerSecond: 8 };

    /** Calls as fast as the bucket allows for `seconds`; returns how many went out. */
    async function drive(
      store: InMemoryRateLimitStore,
      clock: FakeClock,
      seconds: number,
      onSent?: () => Promise<void>,
    ): Promise<number> {
      let sent = 0;
      for (let ms = 0; ms < seconds * 1000; ms += 10) {
        if ((await store.tryConsume("r", fast)).allowed) {
          sent++;
          await onSent?.();
        }
        await clock.advance(10);
      }
      return sent;
    }

    it("a 429 halves the refill rate", async () => {
      const clock = new FakeClock();
      const store = new InMemoryRateLimitStore(clock);
      await store.tryConsume("r", fast);
      await store.observe("r", fast, { kind: "rate_limited" });
      expect(store.learned()[0]).toMatchObject({ currentPerSecond: 4, ceilingPerSecond: 8 });
    });

    it("stays under a hidden limit after the first 429s, and recovers when the 429s stop", async () => {
      // The provider allows 5 requests in any 1 s window and answers 429 beyond that. The route
      // is configured at 8/s, so without learning it would hit the wall again and again.
      const clock = new FakeClock();
      const store = new InMemoryRateLimitStore(clock);
      const arrivals: number[] = [];
      let limited = 0;
      const provider = async (): Promise<void> => {
        const now = clock.now();
        const recent = arrivals.filter((at) => now - at < 1000).length;
        arrivals.push(now);
        if (recent >= 5) {
          limited++;
          await store.observe("r", fast, { kind: "rate_limited" });
        } else {
          await store.observe("r", fast, { kind: "ok" });
        }
      };

      await drive(store, clock, 5, provider); // learning
      const limitedWhileLearning = limited;
      expect(limitedWhileLearning).toBeGreaterThan(0);
      expect(store.learned()[0]?.currentPerSecond).toBeLessThan(5);

      // learned: from here on it keeps below the limit, no more 429s
      limited = 0;
      await drive(store, clock, 10, provider);
      expect(limited).toBe(0);
    });

    it("after a 429, a run of successes raises the rate again but never above the configured one", async () => {
      const clock = new FakeClock();
      const store = new InMemoryRateLimitStore(clock);
      await store.tryConsume("r", fast);
      await store.observe("r", fast, { kind: "rate_limited" });
      for (let i = 0; i < 500; i++) await store.observe("r", fast, { kind: "ok" });
      expect(store.learned()[0]?.currentPerSecond).toBe(8);
    });

    it("honours Retry-After for every caller, not only the one that got the 429", async () => {
      const clock = new FakeClock();
      const store = new InMemoryRateLimitStore(clock);
      await store.tryConsume("r", fast);
      await store.observe("r", fast, { kind: "rate_limited", retryAfterMs: 3000 });
      expect(await store.tryConsume("r", fast)).toEqual({ allowed: false, retryAfterMs: 3000 });
      await clock.advance(3000);
      expect((await store.tryConsume("r", fast)).allowed).toBe(true);
    });

    it("waits until reset when the headers say nothing is left", async () => {
      const clock = new FakeClock();
      const store = new InMemoryRateLimitStore(clock);
      await store.tryConsume("r", fast);
      await store.observe("r", fast, { kind: "ok", remaining: 0, resetMs: 2000 });
      expect(await store.tryConsume("r", fast)).toEqual({ allowed: false, retryAfterMs: 2000 });
    });

    it("a limit named by the headers lowers the top", async () => {
      const store = new InMemoryRateLimitStore(new FakeClock());
      await store.tryConsume("r", fast);
      await store.observe("r", fast, { kind: "ok", ratePerSecond: 2 });
      expect(store.learned()[0]).toMatchObject({ currentPerSecond: 2, ceilingPerSecond: 2 });
    });

    it("hints at a lower limit: 429s that started at 8 requests a second suggest 6", async () => {
      const clock = new FakeClock();
      const store = new InMemoryRateLimitStore(clock);
      const wide = { capacity: 8, refillPerSecond: 8 };
      for (let i = 0; i < 8; i++) await store.tryConsume("r", wide);
      await store.observe("r", wide, { kind: "rate_limited" });
      expect(store.learned()[0]?.hint).toEqual({ observedPerSecond: 8, suggestedPerSecond: 6 });
    });
  });

  it("keeps a separate bucket per route", async () => {
    const store = new InMemoryRateLimitStore(new FakeClock());
    for (let i = 0; i < 5; i++) await store.tryConsume("a", limit);
    expect((await store.tryConsume("a", limit)).allowed).toBe(false);
    expect((await store.tryConsume("b", limit)).allowed).toBe(true);
  });
});
