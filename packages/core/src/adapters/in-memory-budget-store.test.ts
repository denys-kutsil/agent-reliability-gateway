import { describe, expect, it } from "vitest";
import { InMemoryBudgetStore } from "./in-memory-budget-store.js";

const limits = { maxCalls: 3, maxCostUsd: 1 };

describe("InMemoryBudgetStore", () => {
  it("stops a looping task at the limit and counts down", async () => {
    const store = new InMemoryBudgetStore();
    expect(await store.consume("t", limits)).toEqual({ allowed: true, callsLeft: 2 });
    expect(await store.consume("t", limits)).toEqual({ allowed: true, callsLeft: 1 });
    expect(await store.consume("t", limits)).toEqual({ allowed: true, callsLeft: 0 });
    expect(await store.consume("t", limits)).toEqual({ allowed: false, exceeded: "calls" });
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
});
