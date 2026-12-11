import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeClock } from "@arg/core";
import { createDocumentClient } from "./dynamo-client.js";
import { DynamoRateLimitStore } from "./dynamo-rate-limit-store.js";

// Integration test against DynamoDB Local (table created by `pnpm run setup`).
// Skipped when DynamoDB Local is not reachable.
const endpoint = process.env["DYNAMODB_ENDPOINT"] ?? "http://127.0.0.1:8000";
const available = await fetch(endpoint, { signal: AbortSignal.timeout(500) }).then(
  () => true,
  () => false,
);

const limit = { capacity: 5, refillPerSecond: 2 };

describe.skipIf(!available)("DynamoRateLimitStore (DynamoDB Local)", () => {
  const doc = createDocumentClient({ region: "us-east-1", endpoint });
  const setup = () => {
    const clock = new FakeClock(1_000_000);
    return { clock, store: new DynamoRateLimitStore(doc, "arg_rate_limits", clock) };
  };

  it("a new bucket starts full and says how long to wait when empty", async () => {
    const { store } = setup();
    const route = randomUUID();
    for (let i = 0; i < 5; i++)
      expect(await store.tryConsume(route, limit)).toEqual({ allowed: true });
    // one token needs 1/2 s to refill
    expect(await store.tryConsume(route, limit)).toEqual({ allowed: false, retryAfterMs: 500 });
  });

  it("refills with time but never above the capacity", async () => {
    const { store, clock } = setup();
    const route = randomUUID();
    for (let i = 0; i < 5; i++) await store.tryConsume(route, limit);

    await clock.advance(1000); // 2 tokens back
    expect((await store.tryConsume(route, limit)).allowed).toBe(true);
    expect((await store.tryConsume(route, limit)).allowed).toBe(true);
    expect((await store.tryConsume(route, limit)).allowed).toBe(false);

    await clock.advance(60_000); // a long pause must not bank more than 5
    const results = [];
    for (let i = 0; i < 8; i++) results.push(await store.tryConsume(route, limit));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("50 parallel calls at one instant: no more than the capacity get through", async () => {
    const { store } = setup();
    const route = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.tryConsume(route, limit)),
    );
    expect(results.filter((r) => r.allowed).length).toBeLessThanOrEqual(limit.capacity);
    expect(results.filter((r) => r.allowed).length).toBeGreaterThan(0);
  });

  it("parallel load over time never beats capacity + refill", async () => {
    const { store, clock } = setup();
    const route = randomUUID();
    let allowed = 0;
    // 3 seconds in 100 ms steps, 20 parallel callers per step
    for (let step = 0; step < 30; step++) {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => store.tryConsume(route, limit)),
      );
      allowed += results.filter((r) => r.allowed).length;
      await clock.advance(100);
    }
    // the most the bucket can ever have handed out: the full bucket plus what refilled in 2.9 s
    expect(allowed).toBeLessThanOrEqual(limit.capacity + Math.floor(2.9 * limit.refillPerSecond));
  });

  it("keeps a separate bucket per route", async () => {
    const { store } = setup();
    const a = randomUUID();
    const b = randomUUID();
    for (let i = 0; i < 5; i++) await store.tryConsume(a, limit);
    expect((await store.tryConsume(a, limit)).allowed).toBe(false);
    expect((await store.tryConsume(b, limit)).allowed).toBe(true);
  });
});
