import { describe, expect, it } from "vitest";
import { InMemoryBudgetStore } from "./in-memory-budget-store.js";

const limits = { maxCalls: 3, maxCostUsd: 1 };

describe("InMemoryBudgetStore", () => {
  it("stops a looping task at the limit and counts down", async () => {
    const store = new InMemoryBudgetStore();
    expect(await store.consume("t", limits)).toEqual({ allowed: true, callsLeft: 2 });
    expect(await store.consume("t", limits)).toEqual({ allowed: true, callsLeft: 1 });
    expect(await store.consume("t", limits)).toEqual({ allowed: true, callsLeft: 0 });
    expect(await store.consume("t", limits)).toEqual({
      allowed: false,
      exceeded: "calls",
      calls: 3,
      costUsd: 0,
    });
  });

  it("does not count a refused call", async () => {
    const store = new InMemoryBudgetStore();
    for (let i = 0; i < 3; i++) await store.consume("t", limits);
    await store.consume("t", limits);
    expect((await store.consume("t", { ...limits, maxCalls: 4 })).allowed).toBe(true);
  });

  it("gives every task its own budget", async () => {
    const store = new InMemoryBudgetStore();
    for (let i = 0; i < 3; i++) await store.consume("a", limits);
    expect((await store.consume("a", limits)).allowed).toBe(false);
    expect((await store.consume("b", limits)).allowed).toBe(true);
  });

  it("never lets more than the limit through in parallel", async () => {
    const store = new InMemoryBudgetStore();
    const results = await Promise.all(Array.from({ length: 50 }, () => store.consume("t", limits)));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it("refuses once the money is spent, and says how much was used", async () => {
    const store = new InMemoryBudgetStore();
    await store.consume("t", limits);
    await store.addCost("t", 0.6);
    expect((await store.consume("t", limits)).allowed).toBe(true);
    await store.addCost("t", 0.5);
    expect(await store.consume("t", limits)).toEqual({
      allowed: false,
      exceeded: "cost",
      calls: 2,
      costUsd: 1.1,
    });
  });

  it("refuses everything when the cost limit is 0", async () => {
    const store = new InMemoryBudgetStore();
    expect((await store.consume("t", { maxCalls: 3, maxCostUsd: 0 })).allowed).toBe(false);
  });

  it("rejects a negative or non-finite cost", async () => {
    const store = new InMemoryBudgetStore();
    await expect(store.addCost("t", -1)).rejects.toThrow(RangeError);
    await expect(store.addCost("t", Number.NaN)).rejects.toThrow(RangeError);
  });
});
