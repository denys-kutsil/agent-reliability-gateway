import { describe, expect, it } from "vitest";
import { FakeClock } from "../testing/fake-clock.js";
import { InMemoryIdempotencyStore } from "./in-memory-idempotency-store.js";

const response = { status: 201, headers: {}, body: '{"id":"1"}' };

describe("InMemoryIdempotencyStore", () => {
  it("lets exactly one of N parallel identical calls through", async () => {
    const store = new InMemoryIdempotencyStore(new FakeClock());
    const results = await Promise.all(Array.from({ length: 10 }, () => store.begin("k", 30_000)));
    expect(results.filter((r) => r.state === "acquired")).toHaveLength(1);
    expect(results.filter((r) => r.state === "in_progress")).toHaveLength(9);
  });

  it("replays the stored answer once the action is complete", async () => {
    const store = new InMemoryIdempotencyStore(new FakeClock());
    await store.begin("k", 30_000);
    await store.complete("k", response);
    expect(await store.begin("k", 30_000)).toEqual({ state: "completed", response });
  });

  it("frees the key on release so a retry can run", async () => {
    const store = new InMemoryIdempotencyStore(new FakeClock());
    await store.begin("k", 30_000);
    await store.release("k");
    expect(await store.begin("k", 30_000)).toEqual({ state: "acquired" });
  });

  it("never un-completes a finished key", async () => {
    const store = new InMemoryIdempotencyStore(new FakeClock());
    await store.begin("k", 30_000);
    await store.complete("k", response);
    await store.release("k");
    expect((await store.begin("k", 30_000)).state).toBe("completed");
  });

  it("lets another caller take over after the lease expires", async () => {
    const clock = new FakeClock();
    const store = new InMemoryIdempotencyStore(clock);
    await store.begin("k", 30_000);

    await clock.advance(30_000); // lease ends exactly now: still held (leaseUntil < now is false)
    expect((await store.begin("k", 30_000)).state).toBe("in_progress");

    await clock.advance(1);
    expect((await store.begin("k", 30_000)).state).toBe("acquired");
  });

  it("keeps different keys apart", async () => {
    const store = new InMemoryIdempotencyStore(new FakeClock());
    expect((await store.begin("a", 1000)).state).toBe("acquired");
    expect((await store.begin("b", 1000)).state).toBe("acquired");
  });
});
