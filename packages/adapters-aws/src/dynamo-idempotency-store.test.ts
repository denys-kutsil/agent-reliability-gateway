import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createPipeline,
  FakeClock,
  FakeUpstream,
  InMemoryAuditSink,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
  type HttpResponse,
} from "@arg/core";
import { createDocumentClient } from "./dynamo-client.js";
import { DynamoIdempotencyStore } from "./dynamo-idempotency-store.js";

// Integration test against DynamoDB Local (table created by `pnpm run setup`).
// Skipped when DynamoDB Local is not reachable.
const endpoint = process.env["DYNAMODB_ENDPOINT"] ?? "http://127.0.0.1:8000";
const available = await fetch(endpoint, { signal: AbortSignal.timeout(500) }).then(
  () => true,
  () => false,
);

const response: HttpResponse = { status: 201, headers: {}, body: '{"id":"1"}' };

describe.skipIf(!available)("DynamoIdempotencyStore (DynamoDB Local)", () => {
  const doc = createDocumentClient({ region: "us-east-1", endpoint });
  const setup = () => {
    const clock = new FakeClock(1_000_000);
    return { clock, store: new DynamoIdempotencyStore(doc, "arg_idempotency", clock) };
  };

  it("10 parallel begins: exactly one acquires, the rest see in_progress", async () => {
    const { store } = setup();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => store.begin(key, 30_000)));
    expect(results.filter((r) => r.state === "acquired")).toHaveLength(1);
    expect(results.filter((r) => r.state === "in_progress")).toHaveLength(9);
  });

  it("after complete, a duplicate gets the stored answer", async () => {
    const { store } = setup();
    const key = randomUUID();
    await store.begin(key, 30_000);
    await store.complete(key, response);
    expect(await store.begin(key, 30_000)).toEqual({ state: "completed", response });
  });

  it("release frees the key so a retry can run", async () => {
    const { store } = setup();
    const key = randomUUID();
    await store.begin(key, 30_000);
    await store.release(key);
    expect(await store.begin(key, 30_000)).toEqual({ state: "acquired" });
  });

  it("a late release never forgets a finished action", async () => {
    const { store } = setup();
    const key = randomUUID();
    await store.begin(key, 30_000);
    await store.complete(key, response);
    await store.release(key);
    expect(await store.begin(key, 30_000)).toEqual({ state: "completed", response });
  });

  it("an expired lease is taken over, an active one is not", async () => {
    const { store, clock } = setup();
    const key = randomUUID();
    await store.begin(key, 30_000);
    await clock.advance(29_000);
    expect(await store.begin(key, 30_000)).toEqual({ state: "in_progress" });
    await clock.advance(2_000); // the process that held it died
    expect(await store.begin(key, 30_000)).toEqual({ state: "acquired" });
  });

  it("10 parallel identical calls through the pipeline: one execution at the provider", async () => {
    const { store, clock } = setup();
    const upstream = new FakeUpstream();
    const handle = createPipeline({
      clock,
      routes: new InMemoryRouteTable([
        { id: "cal", match: { host: "cal.example.com", path: "/*" }, policy: {} },
      ]),
      upstream,
      idempotency: store,
      rateLimits: new InMemoryRateLimitStore(clock),
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit: new InMemoryAuditSink(),
      events: new InMemoryEventBus(),
    });
    const call = {
      method: "POST" as const,
      url: "https://cal.example.com/events",
      headers: {},
      body: '{"title":"x"}',
      taskId: randomUUID(),
    };
    await Promise.all(Array.from({ length: 10 }, () => handle(call)));
    expect(upstream.requests).toHaveLength(1);
  });
});
