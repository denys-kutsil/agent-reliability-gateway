import { describe, expect, it } from "vitest";
import {
  afterRateLimited,
  afterSuccess,
  AIMD,
  lowerCeiling,
  startAdaptiveRate,
  type AdaptiveRate,
} from "./adaptive-rate.js";

const times = (n: number, state: AdaptiveRate, step: (s: AdaptiveRate) => AdaptiveRate) => {
  let current = state;
  for (let i = 0; i < n; i++) current = step(current);
  return current;
};

describe("AIMD", () => {
  it("halves the rate on every 429, down to a floor", () => {
    const start = startAdaptiveRate(8);
    expect(afterRateLimited(start).ratePerSecond).toBe(4);
    expect(afterRateLimited(afterRateLimited(start)).ratePerSecond).toBe(2);
    expect(times(20, start, afterRateLimited).ratePerSecond).toBe(AIMD.floorPerSecond);
  });

  it("climbs one small step after a run of successes, not before", () => {
    const slow = afterRateLimited(startAdaptiveRate(10)); // 5/s, ceiling 10/s
    expect(times(AIMD.successesPerStep - 1, slow, afterSuccess).ratePerSecond).toBe(5);
    expect(times(AIMD.successesPerStep, slow, afterSuccess).ratePerSecond).toBe(6);
  });

  it("never climbs above the ceiling", () => {
    const state = times(500, afterRateLimited(startAdaptiveRate(10)), afterSuccess);
    expect(state.ratePerSecond).toBe(10);
  });

  it("a 429 in the middle of a run starts the count again", () => {
    const slow = afterRateLimited(startAdaptiveRate(10)); // 5/s
    const almost = times(AIMD.successesPerStep - 1, slow, afterSuccess);
    const hit = afterRateLimited(almost); // 2.5/s
    expect(hit.successStreak).toBe(0);
    expect(afterSuccess(hit).ratePerSecond).toBe(2.5);
  });

  it("a limit named by the provider's headers lowers the ceiling and the rate with it", () => {
    const lowered = lowerCeiling(startAdaptiveRate(10), 3);
    expect(lowered).toMatchObject({ ceilingPerSecond: 3, ratePerSecond: 3 });
    // a higher limit than ours changes nothing: the configured limit is the top
    expect(lowerCeiling(lowered, 50)).toBe(lowered);
    expect(lowerCeiling(lowered, 0)).toBe(lowered);
  });

  it("the floor never exceeds the ceiling", () => {
    const tiny = startAdaptiveRate(0.1);
    expect(afterRateLimited(tiny).ratePerSecond).toBe(0.1);
  });
});
