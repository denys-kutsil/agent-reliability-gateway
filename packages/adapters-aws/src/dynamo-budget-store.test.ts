import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeClock } from "@arg/core";
import { createDocumentClient } from "./dynamo-client.js";
import { DynamoBudgetStore } from "./dynamo-budget-store.js";

// Integration test against DynamoDB Local (table created by `pnpm run setup`).
// Skipped when DynamoDB Local is not reachable.
const endpoint = process.env["DYNAMODB_ENDPOINT"] ?? "http://127.0.0.1:8000";
const available = await fetch(endpoint, { signal: AbortSignal.timeout(500) }).then(
  () => true,
  () => false,
);

const limits = { maxCalls: 3, maxCostUsd: 1 };

describe.skipIf(!available)("DynamoBudgetStore (DynamoDB Local)", () => {
  const doc = createDocumentClient({ region: "us-east-1", endpoint });
  const setup = () => ({
    store: new DynamoBudgetStore(doc, "arg_budgets", new FakeClock(1_000_000)),
    task: randomUUID(),
  });

  it("stops a looping task exactly at the limit and says what was used", async () => {
    const { store, task } = setup();
    expect(await store.consume(task, limits)).toEqual({ allowed: true, callsLeft: 2 });
    expect(await store.consume(task, limits)).toEqual({ allowed: true, callsLeft: 1 });
    expect(await store.consume(task, limits)).toEqual({ allowed: true, callsLeft: 0 });
    expect(await store.consume(task, limits)).toEqual({
      allowed: false,
      exceeded: "calls",
      calls: 3,
      costUsd: 0,
    });
  });

  it("does not count a refused call", async () => {
    const { store, task } = setup();
    for (let i = 0; i < 5; i++) await store.consume(task, limits);
    expect((await store.consume(task, { ...limits, maxCalls: 4 })).allowed).toBe(true);
  });

  it("gives every task its own budget", async () => {
    const { store, task } = setup();
    for (let i = 0; i < 3; i++) await store.consume(task, limits);
    expect((await store.consume(task, limits)).allowed).toBe(false);
    expect((await store.consume(randomUUID(), limits)).allowed).toBe(true);
  });

  it("50 parallel calls: exactly maxCalls get through", async () => {
    const { store, task } = setup();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.consume(task, limits)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it("two stores on one table (two Lambdas) share the limit", async () => {
    const { task } = setup();
    const clock = new FakeClock(1_000_000);
    const a = new DynamoBudgetStore(doc, "arg_budgets", clock);
    const b = new DynamoBudgetStore(doc, "arg_budgets", clock);
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? a : b).consume(task, limits)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it("refuses once the money is spent, and says how much was used", async () => {
    const { store, task } = setup();
    await store.consume(task, limits);
    await store.addCost(task, 0.6);
    expect((await store.consume(task, limits)).allowed).toBe(true);
    await store.addCost(task, 0.5);
    expect(await store.consume(task, limits)).toEqual({
      allowed: false,
      exceeded: "cost",
      calls: 2,
      costUsd: 1.1,
    });
  });

  it("parallel LLM costs are all added", async () => {
    const { store, task } = setup();
    await Promise.all(Array.from({ length: 20 }, () => store.addCost(task, 0.01)));
    const refused = await store.consume(task, { maxCalls: 5, maxCostUsd: 0.1 });
    expect(refused).toMatchObject({ allowed: false, exceeded: "cost" });
    expect((refused as { costUsd: number }).costUsd).toBeCloseTo(0.2, 10);
  });

  it("refuses everything, even a task's first call, when a limit is 0", async () => {
    const { store, task } = setup();
    expect((await store.consume(task, { maxCalls: 0, maxCostUsd: 1 })).allowed).toBe(false);
    expect((await store.consume(task, { maxCalls: 3, maxCostUsd: 0 })).allowed).toBe(false);
    // and those refusals counted nothing
    expect(await store.consume(task, limits)).toEqual({ allowed: true, callsLeft: 2 });
  });

  it("rejects a negative or non-finite cost", async () => {
    const { store, task } = setup();
    await expect(store.addCost(task, -1)).rejects.toThrow(RangeError);
    await expect(store.addCost(task, Number.NaN)).rejects.toThrow(RangeError);
  });
});
