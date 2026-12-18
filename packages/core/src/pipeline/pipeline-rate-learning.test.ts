import { describe, expect, it } from "vitest";
import {
  FakeClock,
  FakeUpstream,
  InMemoryAuditSink,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryIdempotencyStore,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
} from "../adapters/index.js";
import { createPipeline, type PipelineOptions } from "./pipeline.js";
import type { HttpCall, RoutePolicy, UpstreamResult } from "../types.js";

const HOST_DEFAULT = { capacity: 8, refillPerSecond: 8 };

function setup(policy: RoutePolicy = {}, options: PipelineOptions = {}) {
  const clock = new FakeClock(1000);
  const upstream = new FakeUpstream();
  const events = new InMemoryEventBus();
  const rateLimits = new InMemoryRateLimitStore(clock);
  const handle = createPipeline(
    {
      clock,
      routes: new InMemoryRouteTable([
        { id: "a", match: { host: "api.example.com", path: "/a" }, policy },
        { id: "b", match: { host: "api.example.com", path: "/b" }, policy },
      ]),
      upstream,
      idempotency: new InMemoryIdempotencyStore(clock),
      rateLimits,
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit: new InMemoryAuditSink(),
      events,
      random: () => 0.5,
    },
    { budget: { maxCalls: 100_000, maxCostUsd: 1 }, ...options },
  );
  return { handle, upstream, clock, events, rateLimits };
}

const call = (path = "/a", method: HttpCall["method"] = "GET"): HttpCall => ({
  method,
  url: `https://api.example.com${path}`,
  headers: {},
  taskId: "t1",
});

describe("rate limit learning in the pipeline (ARG-61)", () => {
  it("a route with no limit shares one bucket per host, built from the default", async () => {
    const { handle, upstream } = setup(
      {},
      { defaultRateLimit: HOST_DEFAULT, rateLimitMaxWaitMs: 0 },
    );
    // 8 calls split over two routes of one host use up the one bucket of that host
    for (let i = 0; i < 4; i++) await handle(call("/a"));
    for (let i = 0; i < 4; i++) await handle(call("/b"));
    const ninth = await handle(call("/a"));
    expect(upstream.requests).toHaveLength(8);
    expect(ninth).toMatchObject({ kind: "denied", reason: "rate_limited" });
  });

  it("without a default and without a rule there is no limit, as before", async () => {
    const { handle, upstream } = setup();
    for (let i = 0; i < 50; i++) await handle(call());
    expect(upstream.requests).toHaveLength(50);
  });

  it("finds a hidden limit of 5 per second from the 429s and stays under it afterwards", async () => {
    // The provider counts requests in the last second and answers 429 beyond 5. Nothing in the
    // config says so: the gateway is told 8/s and has to find out.
    // no waiting for a token: a call that finds the bucket empty is refused and the loop moves on
    const { handle, upstream, clock } = setup(
      {},
      { defaultRateLimit: HOST_DEFAULT, rateLimitMaxWaitMs: 0 },
    );
    const arrivals: number[] = [];
    let limited = 0;
    upstream.fallback = (): UpstreamResult => {
      const now = clock.now();
      const recent = arrivals.filter((at) => now - at < 1000).length;
      arrivals.push(now);
      if (recent >= 5) {
        limited++;
        return { kind: "response", status: 429, headers: {}, body: "" };
      }
      return { kind: "response", status: 200, headers: {}, body: "{}" };
    };
    const drive = async (seconds: number): Promise<void> => {
      for (let ms = 0; ms < seconds * 1000; ms += 25) {
        await handle(call());
        await clock.advance(25);
      }
    };

    await drive(8); // learning
    expect(limited).toBeGreaterThan(0);
    limited = 0;
    await drive(20); // learned
    expect(limited).toBe(0);
  });

  it("a Retry-After on a 429 holds back the calls that come after it", async () => {
    const { handle, upstream } = setup(
      {},
      { defaultRateLimit: HOST_DEFAULT, rateLimitMaxWaitMs: 0 },
    );
    upstream.enqueue({ kind: "response", status: 429, headers: { "Retry-After": "10" }, body: "" });
    await handle(call());
    expect(await handle(call("/b"))).toMatchObject({
      kind: "denied",
      reason: "rate_limited",
      hint: "Try again in 10s.",
    });
    expect(upstream.requests).toHaveLength(1);
  });
});

describe("401 (ARG-61)", () => {
  it("is not repeated and raises one KeyInvalid alert", async () => {
    const { handle, upstream, events } = setup({
      retry: { maxAttempts: 4, baseDelayMs: 10, capDelayMs: 10 },
    });
    upstream.fallback = { kind: "response", status: 401, headers: {}, body: "" };
    const outcome = await handle(call());
    expect(upstream.requests).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: "failed", errorClass: "unauthorized", status: 401 });
    expect(events.events.filter((e) => e.type === "KeyInvalid")).toEqual([
      { type: "KeyInvalid", routeId: "a" },
    ]);
  });

  it("a write that got a 401 frees its key, so the same action can run once the key is fixed", async () => {
    const { handle, upstream } = setup();
    upstream.enqueue({ kind: "response", status: 401, headers: {}, body: "" });
    await handle(call("/a", "POST"));
    const again = await handle(call("/a", "POST"));
    expect(again).toMatchObject({ kind: "response", status: 200, replayed: false });
    expect(upstream.requests).toHaveLength(2);
  });
});
