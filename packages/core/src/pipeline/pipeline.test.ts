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
import type { HttpCall, Route, RoutePolicy } from "../types.js";

function setup(policy: RoutePolicy = {}, options: PipelineOptions = {}, routes?: Route[]) {
  const clock = new FakeClock(1000);
  const upstream = new FakeUpstream();
  const audit = new InMemoryAuditSink();
  const events = new InMemoryEventBus();
  const handle = createPipeline(
    {
      clock,
      routes: new InMemoryRouteTable(
        routes ?? [{ id: "cal", match: { host: "cal.example.com", path: "/*" }, policy }],
      ),
      upstream,
      idempotency: new InMemoryIdempotencyStore(clock),
      rateLimits: new InMemoryRateLimitStore(clock),
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit,
      events,
    },
    options,
  );
  return { handle, upstream, audit, events, clock };
}

const post = (body = '{"title":"x"}', taskId = "t1"): HttpCall => ({
  method: "POST",
  url: "https://cal.example.com/events",
  headers: {},
  body,
  taskId,
});
const get = (): HttpCall => ({
  method: "GET",
  url: "https://cal.example.com/events",
  headers: {},
  taskId: "t1",
});

describe("pipeline: the happy path", () => {
  it("sends a write once, returns the answer and audits it", async () => {
    const { handle, upstream, audit } = setup();
    const out = await handle(post());
    expect(out).toMatchObject({ kind: "response", status: 200, replayed: false });
    expect(upstream.requests).toHaveLength(1);
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({
      endedAt: "complete",
      outcome: "response",
      attempts: 1,
    });
  });

  it("does not call the provider for a repeated write (replayed)", async () => {
    const { handle, upstream } = setup();
    await handle(post());
    const second = await handle(post());
    expect(second).toMatchObject({ kind: "response", replayed: true });
    expect(upstream.requests).toHaveLength(1);
  });

  it("treats the same write in another task as a different action", async () => {
    const { handle, upstream } = setup();
    await handle(post("{}", "t1"));
    await handle(post("{}", "t2"));
    expect(upstream.requests).toHaveLength(2);
  });

  it("never applies idempotency to reads", async () => {
    const { handle, upstream } = setup();
    await handle(get());
    await handle(get());
    expect(upstream.requests).toHaveLength(2);
  });

  it("parallel identical writes reach the provider once", async () => {
    const { handle, upstream } = setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => handle(post())));
    expect(upstream.requests).toHaveLength(1);
    expect(results.filter((r) => r.kind === "in_progress" || r.kind === "response")).toHaveLength(
      10,
    );
  });
});

describe("pipeline: early exits are denied, audited and never reach the provider", () => {
  it("step 1: no route", async () => {
    const { handle, upstream, audit } = setup({}, {}, []);
    const out = await handle(get());
    expect(out).toMatchObject({ kind: "denied", reason: "no_route" });
    expect(upstream.requests).toHaveLength(0);
    expect(audit.entries[0]).toMatchObject({ endedAt: "route", outcome: "denied", attempts: 0 });
  });

  it("step 1: invalid URL", async () => {
    const { handle, audit } = setup();
    const out = await handle({ ...get(), url: "not a url" });
    expect(out).toMatchObject({ kind: "denied", reason: "invalid_arguments" });
    expect(audit.entries).toHaveLength(1);
  });

  it("step 1: unknown host passes through (audit only) when allowed", async () => {
    const { handle, upstream, audit } = setup({}, { allowUnknownHosts: true }, []);
    const out = await handle(get());
    expect(out).toMatchObject({ kind: "response", status: 200 });
    expect(upstream.requests).toHaveLength(1);
    expect(audit.entries).toHaveLength(1);
  });

  it("step 1: a pass-through write that times out is unknown, never 'retry'", async () => {
    const { handle, upstream } = setup({}, { allowUnknownHosts: true }, []);
    upstream.enqueue({ kind: "timeout" });
    expect((await handle(post())).kind).toBe("unknown");
    upstream.enqueue({ kind: "timeout" });
    expect(await handle(get())).toMatchObject({ kind: "failed", errorClass: "retryable" });
  });

  it("step 2: budget exceeded, with an event", async () => {
    const { handle, upstream, audit, events } = setup(
      {},
      { budget: { maxCalls: 1, maxCostUsd: 1 } },
    );
    await handle(get());
    const out = await handle(get());
    expect(out).toMatchObject({ kind: "denied", reason: "budget_exceeded" });
    expect(upstream.requests).toHaveLength(1);
    expect(audit.entries[1]).toMatchObject({ endedAt: "budget", outcome: "denied" });
    expect(events.events).toContainEqual({ type: "BudgetExceeded", taskId: "t1" });
  });

  it("step 2: the budget error tells the agent what was used and to stop", async () => {
    const { handle } = setup({}, { budget: { maxCalls: 1, maxCostUsd: 1 } });
    await handle(get());
    const out = await handle(get());
    expect(out).toMatchObject({
      kind: "denied",
      message:
        "Task budget used up: 1 calls, $0.00 (limit 1 calls). Stop and explain this to the user.",
    });
  });

  it("step 2: a looping agent that repeats the same write stops exactly at the limit", async () => {
    const { handle, upstream } = setup({}, { budget: { maxCalls: 5, maxCostUsd: 1 } });
    const outcomes = [];
    for (let i = 0; i < 20; i++) outcomes.push(await handle(post()));
    // the first call reached the provider; the 4 replays were answered from the idempotency
    // store but still cost a call each; call 6 onward is stopped before anything else runs
    expect(upstream.requests).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === "denied")).toHaveLength(15);
  });

  it("step 3: a parallel duplicate gets in_progress", async () => {
    const { handle, audit } = setup();
    const [a, b] = await Promise.all([handle(post()), handle(post())]);
    const kinds = [a.kind, b.kind].sort();
    expect(kinds).toEqual(["in_progress", "response"]);
    expect(audit.entries.map((e) => e.endedAt).sort()).toEqual(["complete", "idempotency"]);
  });

  it("step 3: a replay is audited at idempotency", async () => {
    const { handle, audit } = setup();
    await handle(post());
    await handle(post());
    expect(audit.entries[1]).toMatchObject({ endedAt: "idempotency", attempts: 0 });
  });

  it("step 4: open circuit denies and frees the idempotency key", async () => {
    const breaker = { failureThreshold: 1, windowMs: 60_000, cooldownMs: 30_000 };
    const { handle, upstream, audit, events, clock } = setup({ circuitBreaker: breaker });
    upstream.enqueue({ kind: "response", status: 503, headers: {}, body: "" });
    await handle(get()); // 503 opens the circuit
    expect(events.events).toContainEqual({ type: "CircuitOpened", key: "cal.example.com" });
    const out = await handle(post());
    expect(out).toMatchObject({ kind: "denied", reason: "circuit_open" });
    expect(upstream.requests).toHaveLength(1);
    expect(audit.entries[1]).toMatchObject({ endedAt: "circuit", attempts: 0 });
    // the key was released: after the cooldown the same write runs (as the probe)
    await clock.advance(30_000);
    expect(await handle(post())).toMatchObject({ kind: "response", replayed: false });
  });

  it("step 4: a probe that gets a 4xx proves the provider is alive and closes the circuit", async () => {
    const breaker = { failureThreshold: 1, windowMs: 60_000, cooldownMs: 30_000 };
    const { handle, upstream, clock } = setup({ circuitBreaker: breaker });
    upstream.enqueue({ kind: "response", status: 503, headers: {}, body: "" });
    await handle(get()); // opens the circuit
    await clock.advance(30_000);
    upstream.enqueue({ kind: "response", status: 404, headers: {}, body: "" });
    expect(await handle(get())).toMatchObject({ kind: "failed", errorClass: "permanent" }); // the probe
    // closed again: the next call is not refused as "probe already out"
    expect(await handle(get())).toMatchObject({ kind: "response", status: 200 });
  });

  it("step 5: rate limit denies and the key is freed for later", async () => {
    const { handle, upstream, audit, clock } = setup(
      { rateLimit: { capacity: 1, refillPerSecond: 1 } },
      { rateLimitMaxWaitMs: 0 },
    );
    await handle(get());
    const denied = await handle(post());
    expect(denied).toMatchObject({ kind: "denied", reason: "rate_limited" });
    expect(audit.entries[1]).toMatchObject({ endedAt: "rate_limit", attempts: 0 });
    expect(upstream.requests).toHaveLength(1);
    await clock.advance(1000); // one token is back, and the denied write's key was freed
    expect(await handle(post())).toMatchObject({ kind: "response", replayed: false });
  });

  it("step 5: waits for the next token when it is close, then makes the call", async () => {
    const { handle, upstream, audit, clock } = setup({
      rateLimit: { capacity: 1, refillPerSecond: 1 },
    });
    await handle(get());
    const waiting = handle(post());
    await clock.advance(0);
    expect(clock.pendingSleeps).toBe(1);
    expect(upstream.requests).toHaveLength(1);
    await clock.advance(1000); // the token is back
    expect(await waiting).toMatchObject({ kind: "response", replayed: false });
    expect(upstream.requests).toHaveLength(2);
    expect(audit.entries[1]).toMatchObject({ endedAt: "complete", latencyMs: 1000 });
  });

  it("step 5: does not wait longer than the limit, and says when to come back", async () => {
    const { handle, upstream, clock } = setup(
      { rateLimit: { capacity: 1, refillPerSecond: 0.1 } }, // next token in 10 s
      { rateLimitMaxWaitMs: 5000 },
    );
    await handle(get());
    const denied = await handle(post());
    expect(denied).toMatchObject({
      kind: "denied",
      reason: "rate_limited",
      hint: "Try again in 10s.",
    });
    expect(clock.pendingSleeps).toBe(0);
    expect(upstream.requests).toHaveLength(1);
  });

  it("step 5: never waits past the call's deadline", async () => {
    const { handle, clock } = setup(
      { rateLimit: { capacity: 1, refillPerSecond: 1 } },
      { deadlineMs: 500 },
    );
    await handle(get());
    expect(await handle(post())).toMatchObject({ kind: "denied", reason: "rate_limited" });
    expect(clock.pendingSleeps).toBe(0);
  });
});

describe("pipeline: failures at the provider", () => {
  it("a write timeout is unknown, not retried, and the key stays held", async () => {
    const { handle, upstream, audit } = setup();
    upstream.enqueue({ kind: "timeout" });
    const out = await handle(post());
    expect(out.kind).toBe("unknown");
    expect(audit.entries[0]).toMatchObject({ endedAt: "reconcile", outcome: "unknown" });
    // a repeat must not reach the provider while the first may still have happened
    const again = await handle(post());
    expect(again.kind).toBe("in_progress");
    expect(upstream.requests).toHaveLength(1);
  });

  it("a failing read is failed/retryable and audited", async () => {
    const { handle, upstream, audit } = setup();
    upstream.enqueue({ kind: "timeout" });
    const out = await handle(get());
    expect(out).toMatchObject({ kind: "failed", errorClass: "retryable" });
    expect(audit.entries[0]).toMatchObject({ endedAt: "upstream", outcome: "failed" });
  });

  it("a write answered 503 frees the key so the agent can try again", async () => {
    const { handle, upstream } = setup();
    upstream.enqueue({ kind: "response", status: 503, headers: {}, body: "" });
    const first = await handle(post());
    expect(first).toMatchObject({ kind: "failed", errorClass: "retryable", status: 503 });
    const second = await handle(post());
    expect(second).toMatchObject({ kind: "response", replayed: false });
    expect(upstream.requests).toHaveLength(2);
  });

  it("classifies 401 and 400", async () => {
    const { handle, upstream } = setup();
    upstream.enqueue(
      { kind: "response", status: 401, headers: {}, body: "" },
      { kind: "response", status: 400, headers: {}, body: "" },
    );
    expect(await handle(get())).toMatchObject({ errorClass: "unauthorized" });
    expect(await handle(get())).toMatchObject({ errorClass: "permanent" });
  });
});

describe("host allowlist", () => {
  const get = (url: string): HttpCall => ({ method: "GET", url, headers: {}, taskId: "t1" });

  it("denies a host that is not listed, even when a route matches it, and never calls it", async () => {
    const { handle, upstream, audit } = setup({}, { allowedHosts: ["other.example.com"] });
    const out = await handle(get("https://cal.example.com/events"));
    expect(out).toMatchObject({ kind: "denied", reason: "host_not_allowed" });
    expect(upstream.requests).toHaveLength(0);
    expect(audit.entries).toHaveLength(1);
  });

  it("lets a listed host through (the check ignores case)", async () => {
    const { handle } = setup({}, { allowedHosts: ["CAL.example.com"] });
    const out = await handle(get("https://cal.example.com/events"));
    expect(out.kind).not.toBe("denied");
  });
});
