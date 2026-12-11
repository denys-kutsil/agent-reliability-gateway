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

  it("keeps a separate bucket per route", async () => {
    const store = new InMemoryRateLimitStore(new FakeClock());
    for (let i = 0; i < 5; i++) await store.tryConsume("a", limit);
    expect((await store.tryConsume("a", limit)).allowed).toBe(false);
    expect((await store.tryConsume("b", limit)).allowed).toBe(true);
  });
});
