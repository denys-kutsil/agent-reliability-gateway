import { describe, expect, it } from "vitest";
import { FakeClock } from "./fake-clock.js";

describe("FakeClock", () => {
  it("starts where you say and only moves when advanced", async () => {
    const clock = new FakeClock(1000);
    expect(clock.now()).toBe(1000);
    await clock.advance(250);
    expect(clock.now()).toBe(1250);
  });

  it("wakes a sleeper only when its time has come", async () => {
    const clock = new FakeClock();
    let woke = false;
    void clock.sleep(30_000).then(() => (woke = true));

    await clock.advance(29_999);
    expect(woke).toBe(false);
    expect(clock.pendingSleeps).toBe(1);

    await clock.advance(1);
    expect(woke).toBe(true);
    expect(clock.pendingSleeps).toBe(0);
  });

  it("wakes sleepers in time order and shows the right time to each", async () => {
    const clock = new FakeClock();
    const seen: [string, number][] = [];
    void clock.sleep(200).then(() => seen.push(["late", clock.now()]));
    void clock.sleep(100).then(() => seen.push(["early", clock.now()]));

    await clock.advance(500);
    expect(seen).toEqual([
      ["early", 100],
      ["late", 200],
    ]);
    expect(clock.now()).toBe(500);
  });
});
