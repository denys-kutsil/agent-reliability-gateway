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
import type { CallOutcome, HttpCall, RoutePolicy, UpstreamResult } from "../types.js";

/** A FakeClock that remembers how long each `sleep` was asked to wait. */
class RecordingClock extends FakeClock {
  readonly sleeps: number[] = [];
  override sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    return super.sleep(ms);
  }
}

const RETRY = { maxAttempts: 4, baseDelayMs: 100, capDelayMs: 1000 };

function setup(policy: RoutePolicy = { retry: RETRY }, options: PipelineOptions = {}) {
  const clock = new RecordingClock(1000);
  const upstream = new FakeUpstream();
  const audit = new InMemoryAuditSink();
  const handle = createPipeline(
    {
      clock,
      routes: new InMemoryRouteTable([
        { id: "cal", match: { host: "cal.example.com", path: "/*" }, policy },
      ]),
      upstream,
      idempotency: new InMemoryIdempotencyStore(clock),
      rateLimits: new InMemoryRateLimitStore(clock),
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit,
      events: new InMemoryEventBus(),
      random: () => 0.5,
    },
    options,
  );
  /** Runs a call to the end, moving the fake clock by each wait it asks for. */
  const run = async (call: HttpCall): Promise<CallOutcome> => {
    let done = false;
    const promise = handle(call).finally(() => (done = true));
    while (!done) {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      if (!done) await clock.advance(clock.sleeps.at(-1) ?? 1);
    }
    return promise;
  };
  return { run, upstream, clock, audit };
}

const get = (): HttpCall => ({
  method: "GET",
  url: "https://cal.example.com/events",
  headers: {},
  taskId: "t1",
});
const post = (): HttpCall => ({ ...get(), method: "POST", body: '{"a":1}' });
const status = (code: number, headers: Record<string, string> = {}): UpstreamResult => ({
  kind: "response",
  status: code,
  headers,
  body: "",
});

describe("pipeline retry", () => {
  it("retries 503 with full-jitter delays and then succeeds", async () => {
    const { run, upstream, clock, audit } = setup();
    upstream.enqueue(status(503), status(503));
    const out = await run(get());
    expect(out).toMatchObject({ kind: "response", status: 200 });
    expect(upstream.requests).toHaveLength(3);
    // random = 0.5: 0.5 * min(1000, 100 * 2^0) and 0.5 * 100 * 2^1
    expect(clock.sleeps).toEqual([50, 100]);
    expect(audit.entries[0]).toMatchObject({ attempts: 3, endedAt: "complete" });
  });

  it("gives up after maxAttempts and reports failed/retryable", async () => {
    const { run, upstream, audit } = setup();
    upstream.fallback = status(503);
    const out = await run(get());
    expect(out).toMatchObject({ kind: "failed", errorClass: "retryable", status: 503 });
    expect(upstream.requests).toHaveLength(4);
    expect(audit.entries[0]).toMatchObject({ attempts: 4 });
  });

  it("honours Retry-After instead of its own delay", async () => {
    const { run, upstream, clock } = setup();
    upstream.enqueue(status(429, { "Retry-After": "2" }));
    await run(get());
    expect(clock.sleeps).toEqual([2000]);
  });

  it("does not retry validation 4xx or 401", async () => {
    for (const code of [400, 401, 404, 422]) {
      const { run, upstream, clock } = setup();
      upstream.enqueue(status(code));
      await run(get());
      expect(upstream.requests).toHaveLength(1);
      expect(clock.sleeps).toEqual([]);
    }
  });

  it("retries a read timeout", async () => {
    const { run, upstream } = setup();
    upstream.enqueue({ kind: "timeout" });
    expect(await run(get())).toMatchObject({ kind: "response", status: 200 });
    expect(upstream.requests).toHaveLength(2);
  });

  it("never retries a write timeout: it is unknown", async () => {
    const { run, upstream, clock } = setup();
    upstream.enqueue({ kind: "timeout" });
    expect(await run(post())).toMatchObject({ kind: "unknown" });
    expect(upstream.requests).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("retries a write refused with 503 (nothing was done)", async () => {
    const { run, upstream } = setup();
    upstream.enqueue(status(503));
    expect(await run(post())).toMatchObject({ kind: "response", status: 200, replayed: false });
    expect(upstream.requests).toHaveLength(2);
  });

  it("makes one attempt when the route has no retry policy", async () => {
    const { run, upstream } = setup({});
    upstream.enqueue(status(503));
    expect(await run(get())).toMatchObject({ kind: "failed" });
    expect(upstream.requests).toHaveLength(1);
  });

  it("stops retrying when the next wait would pass the deadline", async () => {
    const { run, upstream } = setup({ retry: RETRY }, { deadlineMs: 1000 });
    upstream.fallback = status(429, { "retry-after": "5" });
    expect(await run(get())).toMatchObject({ kind: "failed", status: 429 });
    expect(upstream.requests).toHaveLength(1);
  });

  it("each retry needs a rate-limit token", async () => {
    const { run, upstream } = setup({
      retry: RETRY,
      rateLimit: { capacity: 2, refillPerSecond: 0.001 },
    });
    upstream.fallback = status(503);
    await run(get());
    // token 1: first attempt, token 2: first retry; no token left for the next one
    expect(upstream.requests).toHaveLength(2);
  });
});
