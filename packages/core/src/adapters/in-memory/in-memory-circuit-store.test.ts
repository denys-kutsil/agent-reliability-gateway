import { describe, expect, it } from "vitest";
import { FakeClock } from "../testing/fake-clock.js";
import { InMemoryCircuitStore } from "./in-memory-circuit-store.js";

const config = { failureThreshold: 3, windowMs: 10_000, cooldownMs: 30_000 };

async function openCircuit(store: InMemoryCircuitStore) {
  for (let i = 0; i < 3; i++) await store.recordFailure("api", config);
}

describe("InMemoryCircuitStore", () => {
  it("stays closed below the failure threshold", async () => {
    const store = new InMemoryCircuitStore(new FakeClock());
    await store.recordFailure("api", config);
    await store.recordFailure("api", config);
    expect(await store.check("api", config)).toEqual({ allowed: true, probe: false });
  });

  it("opens after N failures and reports that it just opened", async () => {
    const store = new InMemoryCircuitStore(new FakeClock());
    expect(await store.recordFailure("api", config)).toEqual({ opened: false });
    expect(await store.recordFailure("api", config)).toEqual({ opened: false });
    expect(await store.recordFailure("api", config)).toEqual({ opened: true });
    expect(await store.check("api", config)).toEqual({ allowed: false, retryAfterMs: 30_000 });
  });

  it("forgets failures that fall outside the window", async () => {
    const clock = new FakeClock();
    const store = new InMemoryCircuitStore(clock);
    await store.recordFailure("api", config);
    await store.recordFailure("api", config);
    await clock.advance(10_001);
    await store.recordFailure("api", config); // only this one is inside the window
    expect((await store.check("api", config)).allowed).toBe(true);
  });

  it("fails fast during the cooldown and tells when to come back", async () => {
    const clock = new FakeClock();
    const store = new InMemoryCircuitStore(clock);
    await openCircuit(store);
    await clock.advance(10_000);
    expect(await store.check("api", config)).toEqual({ allowed: false, retryAfterMs: 20_000 });
  });

  it("lets exactly one of N parallel callers probe after the cooldown", async () => {
    const clock = new FakeClock();
    const store = new InMemoryCircuitStore(clock);
    await openCircuit(store);
    await clock.advance(30_000);

    const results = await Promise.all(Array.from({ length: 10 }, () => store.check("api", config)));
    expect(results.filter((r) => r.allowed && r.probe)).toHaveLength(1);
    expect(results.filter((r) => !r.allowed)).toHaveLength(9);
  });

  it("closes again when the probe succeeds", async () => {
    const clock = new FakeClock();
    const store = new InMemoryCircuitStore(clock);
    await openCircuit(store);
    await clock.advance(30_000);
    await store.check("api", config); // the probe
    await store.recordSuccess("api");
    expect(await store.check("api", config)).toEqual({ allowed: true, probe: false });
  });

  it("re-opens for a full cooldown when the probe fails", async () => {
    const clock = new FakeClock();
    const store = new InMemoryCircuitStore(clock);
    await openCircuit(store);
    await clock.advance(30_000);
    await store.check("api", config);
    expect(await store.recordFailure("api", config)).toEqual({ opened: true });
    expect(await store.check("api", config)).toEqual({ allowed: false, retryAfterMs: 30_000 });
  });

  it("allows a new probe if the first prober never reports back", async () => {
    const clock = new FakeClock();
    const store = new InMemoryCircuitStore(clock);
    await openCircuit(store);
    await clock.advance(30_000);
    await store.check("api", config); // probe, then the caller dies
    await clock.advance(30_000);
    expect(await store.check("api", config)).toEqual({ allowed: true, probe: true });
  });

  it("tracks each key on its own", async () => {
    const store = new InMemoryCircuitStore(new FakeClock());
    await openCircuit(store);
    expect((await store.check("other", config)).allowed).toBe(true);
  });
});
