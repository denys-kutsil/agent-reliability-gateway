import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeClock } from "@arg/core";
import { createDocumentClient } from "./dynamo-client.js";
import { DynamoCircuitStore } from "./dynamo-circuit-store.js";

// Integration test against DynamoDB Local (table created by `pnpm run setup`).
// Skipped when DynamoDB Local is not reachable.
const endpoint = process.env["DYNAMODB_ENDPOINT"] ?? "http://127.0.0.1:8000";
const available = await fetch(endpoint, { signal: AbortSignal.timeout(500) }).then(
  () => true,
  () => false,
);

const config = { failureThreshold: 3, windowMs: 10_000, cooldownMs: 30_000 };

describe.skipIf(!available)("DynamoCircuitStore (DynamoDB Local)", () => {
  const doc = createDocumentClient({ region: "us-east-1", endpoint });
  const setup = () => {
    const clock = new FakeClock(1_000_000);
    const store = new DynamoCircuitStore(doc, "arg_circuits", clock);
    return { clock, store, key: randomUUID() };
  };
  const fail = async (store: DynamoCircuitStore, key: string, times: number) => {
    let last = { opened: false };
    for (let i = 0; i < times; i++) last = await store.recordFailure(key, config);
    return last;
  };

  it("stays closed below the threshold and opens on the Nth failure", async () => {
    const { store, key } = setup();
    expect(await fail(store, key, 2)).toEqual({ opened: false });
    expect(await store.check(key, config)).toEqual({ allowed: true, probe: false });
    expect(await store.recordFailure(key, config)).toEqual({ opened: true });
    expect(await store.check(key, config)).toEqual({ allowed: false, retryAfterMs: 30_000 });
  });

  it("forgets failures outside the window", async () => {
    const { store, clock, key } = setup();
    await fail(store, key, 2);
    await clock.advance(11_000);
    expect(await store.recordFailure(key, config)).toEqual({ opened: false });
  });

  it("fails fast during the cooldown and tells when to come back", async () => {
    const { store, clock, key } = setup();
    await fail(store, key, 3);
    await clock.advance(10_000);
    expect(await store.check(key, config)).toEqual({ allowed: false, retryAfterMs: 20_000 });
  });

  it("closed -> open -> half open -> closed", async () => {
    const { store, clock, key } = setup();
    await fail(store, key, 3);
    await clock.advance(30_000);
    expect(await store.check(key, config)).toEqual({ allowed: true, probe: true });
    // the probe is out: everyone else is refused
    expect((await store.check(key, config)).allowed).toBe(false);

    await store.recordSuccess(key);
    expect(await store.check(key, config)).toEqual({ allowed: true, probe: false });
    // the old failures are gone: it takes a full N again to open
    expect(await fail(store, key, 2)).toEqual({ opened: false });
  });

  it("half open -> open for a full new cooldown when the probe fails", async () => {
    const { store, clock, key } = setup();
    await fail(store, key, 3);
    await clock.advance(30_000);
    await store.check(key, config); // the probe
    expect(await store.recordFailure(key, config)).toEqual({ opened: true });
    await clock.advance(29_000);
    expect((await store.check(key, config)).allowed).toBe(false);
    await clock.advance(1_000);
    expect(await store.check(key, config)).toEqual({ allowed: true, probe: true });
  });

  it("allows a new probe if the first prober never reports back", async () => {
    const { store, clock, key } = setup();
    await fail(store, key, 3);
    await clock.advance(30_000);
    await store.check(key, config);
    await clock.advance(30_000);
    expect(await store.check(key, config)).toEqual({ allowed: true, probe: true });
  });

  it("20 parallel callers after the cooldown: exactly one is the probe", async () => {
    const { store, clock, key } = setup();
    await fail(store, key, 3);
    await clock.advance(30_000);

    const results = await Promise.all(Array.from({ length: 20 }, () => store.check(key, config)));
    expect(results.filter((r) => r.allowed && r.probe)).toHaveLength(1);
    expect(results.filter((r) => !r.allowed)).toHaveLength(19);
  });

  it("two stores on one table (two Lambdas) still produce one probe", async () => {
    const { clock, key } = setup();
    const a = new DynamoCircuitStore(doc, "arg_circuits", clock);
    const b = new DynamoCircuitStore(doc, "arg_circuits", clock);
    await fail(a, key, 3);
    await clock.advance(30_000);

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a : b).check(key, config)),
    );
    expect(results.filter((r) => r.allowed && r.probe)).toHaveLength(1);
  });

  it("parallel failures are all counted, so the circuit opens exactly once", async () => {
    const { store, key } = setup();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => store.recordFailure(key, config)),
    );
    expect(results.filter((r) => r.opened)).toHaveLength(1);
  });

  it("outage of 2 minutes: fast failures while down, recovery once the provider is back", async () => {
    const { store, clock, key } = setup();
    const outageEndsAt = clock.now() + 120_000;
    let callsDuringOutage = 0;
    let fastFailures = 0;
    let probes = 0;

    // one call every 5 s for 4 minutes
    for (let t = 0; t < 240_000; t += 5_000) {
      const decision = await store.check(key, config);
      if (!decision.allowed) {
        fastFailures++;
      } else {
        if (decision.probe) probes++;
        if (clock.now() < outageEndsAt) {
          callsDuringOutage++;
          await store.recordFailure(key, config);
        } else {
          await store.recordSuccess(key);
        }
      }
      await clock.advance(5_000);
    }

    // 24 calls arrive during the outage: 3 open the circuit, then one probe per 30 s cooldown
    expect(callsDuringOutage).toBeLessThanOrEqual(3 + 4);
    expect(fastFailures).toBeGreaterThanOrEqual(24 - 7);
    expect(probes).toBeGreaterThan(0);
    // after the outage the circuit is closed again and calls flow
    expect(await store.check(key, config)).toEqual({ allowed: true, probe: false });
  });
});
