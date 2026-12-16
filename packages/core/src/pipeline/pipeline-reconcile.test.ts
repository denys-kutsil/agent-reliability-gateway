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
import { createPipeline } from "./pipeline.js";
import type {
  CallOutcome,
  HttpCall,
  RoutePolicy,
  UpstreamRequest,
  UpstreamResult,
} from "../types.js";

class RecordingClock extends FakeClock {
  readonly sleeps: number[] = [];
  override sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    return super.sleep(ms);
  }
}

const RETRY = { maxAttempts: 3, baseDelayMs: 100, capDelayMs: 1000 };
const CHECK = { path: "/events?clientRef={body.clientRef}" };

function setup(policy: RoutePolicy) {
  const clock = new RecordingClock(1000);
  const upstream = new FakeUpstream();
  const audit = new InMemoryAuditSink();
  const events = new InMemoryEventBus();
  const idempotency = new InMemoryIdempotencyStore(clock);
  const handle = createPipeline({
    clock,
    routes: new InMemoryRouteTable([
      { id: "cal", match: { host: "cal.example.com", path: "/*" }, policy },
    ]),
    upstream,
    idempotency,
    rateLimits: new InMemoryRateLimitStore(clock),
    circuits: new InMemoryCircuitStore(clock),
    budgets: new InMemoryBudgetStore(),
    audit,
    events,
    random: () => 0.5,
  });
  const run = async (call: HttpCall): Promise<CallOutcome> => {
    let done = false;
    const promise = handle(call).finally(() => (done = true));
    while (!done) {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      if (!done) await clock.advance(clock.sleeps.at(-1) ?? 1);
    }
    return promise;
  };
  return { run, upstream, audit, events, idempotency };
}

const post = (): HttpCall => ({
  method: "POST",
  url: "https://cal.example.com/events",
  headers: { "content-type": "application/json", authorization: "Bearer x" },
  body: '{"title":"x","clientRef":"r1"}',
  taskId: "t1",
});
const reply = (body: unknown, status = 200): UpstreamResult => ({
  kind: "response",
  status,
  headers: {},
  body: JSON.stringify(body),
});
const created = reply({ id: "e1" }, 201);

describe("reconcile after a write timeout", () => {
  it("found: the write happened, it is the success and is not repeated", async () => {
    const { run, upstream, audit } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, reply({ items: [{ id: "e1" }] }));
    const out = await run(post());
    expect(out).toMatchObject({ kind: "response", status: 200, replayed: false });
    expect(upstream.requests.map((r) => r.method)).toEqual(["POST", "GET"]);
    expect(upstream.requests[1]?.url).toBe("https://cal.example.com/events?clientRef=r1");
    expect(audit.entries[0]).toMatchObject({ endedAt: "complete", outcome: "response" });
  });

  it("found: the audit line says the answer came from the check; a plain success does not", async () => {
    const { run, upstream, audit } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, reply({ items: [{ id: "e1" }] }), created);
    await run(post());
    await run({ ...post(), body: '{"title":"y","clientRef":"r2"}' });
    expect(audit.entries[0]?.reconciled).toBe(true);
    expect(audit.entries[1]?.reconciled).toBeUndefined();
  });

  it("found: the result is stored, so a later duplicate is replayed", async () => {
    const { run, upstream } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, reply({ items: [{ id: "e1" }] }));
    await run(post());
    const again = await run(post());
    expect(again).toMatchObject({ kind: "response", replayed: true });
    expect(upstream.requests).toHaveLength(2);
  });

  it("the check is a plain GET: no body headers, other headers kept", async () => {
    const { run, upstream } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, reply({ items: [{ id: "e1" }] }));
    await run(post());
    const check = upstream.requests[1] as UpstreamRequest;
    expect(check.headers).toEqual({ authorization: "Bearer x" });
    expect(check.body).toBeUndefined();
  });

  it("not found: nothing was done, so the write is safely repeated", async () => {
    const { run, upstream } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, reply({ items: [] }), created);
    const out = await run(post());
    expect(out).toMatchObject({ kind: "response", status: 201 });
    expect(upstream.requests.map((r) => r.method)).toEqual(["POST", "GET", "POST"]);
  });

  it("not found and no retries left: failed (certain), the key is freed", async () => {
    const { run, upstream } = setup({ reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, reply({ items: [] }));
    const out = await run(post());
    expect(out).toMatchObject({ kind: "failed", errorClass: "retryable" });
    upstream.enqueue(created);
    expect(await run(post())).toMatchObject({ kind: "response", status: 201, replayed: false });
  });

  it("the check fails too: unknown, never a blind retry, the key stays held", async () => {
    const { run, upstream, events } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" }, { kind: "timeout" });
    const out = await run(post());
    expect(out.kind).toBe("unknown");
    expect(upstream.requests.map((r) => r.method)).toEqual(["POST", "GET"]);
    expect(events.events).toContainEqual(expect.objectContaining({ type: "HttpCallFailed" }));
    expect((await run(post())).kind).toBe("in_progress");
  });

  it("the template needs a field the body does not have: unknown", async () => {
    const { run, upstream } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" });
    const call = { ...post(), body: '{"title":"x"}' };
    expect((await run(call)).kind).toBe("unknown");
    expect(upstream.requests).toHaveLength(1);
  });

  it("no template: unknown, no repeat, and the event is raised", async () => {
    const { run, upstream, events } = setup({ retry: RETRY });
    upstream.enqueue({ kind: "timeout" });
    expect((await run(post())).kind).toBe("unknown");
    expect(upstream.requests).toHaveLength(1);
    expect(events.events).toHaveLength(1);
  });

  it("a read timeout is never reconciled, only retried", async () => {
    const { run, upstream } = setup({ retry: RETRY, reconcile: CHECK });
    upstream.enqueue({ kind: "timeout" });
    await run({ ...post(), method: "GET", body: "" });
    expect(upstream.requests.map((r) => r.method)).toEqual(["GET", "GET"]);
  });
});

describe("provider-side dedupe header (e.g. Email Idempotency-Key)", () => {
  const policy: RoutePolicy = { retry: RETRY, idempotency: { header: "Idempotency-Key" } };

  it("sends the gateway's key in the header on every attempt", async () => {
    const { run, upstream } = setup(policy);
    upstream.enqueue({ kind: "timeout" });
    await run(post());
    const keys = upstream.requests.map((r) => r.headers["Idempotency-Key"]);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("a write timeout is repeated with the same key: the provider drops the duplicate", async () => {
    const { run, upstream } = setup(policy);
    upstream.enqueue({ kind: "timeout" }, created);
    expect(await run(post())).toMatchObject({ kind: "response", status: 201 });
    expect(upstream.requests).toHaveLength(2);
  });

  it("still unknown when every attempt times out", async () => {
    const { run, upstream } = setup(policy);
    upstream.fallback = { kind: "timeout" };
    expect((await run(post())).kind).toBe("unknown");
    expect(upstream.requests).toHaveLength(3);
  });

  it("without the header configured nothing is added", async () => {
    const { run, upstream } = setup({ retry: RETRY });
    await run(post());
    expect(upstream.requests[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });
});
