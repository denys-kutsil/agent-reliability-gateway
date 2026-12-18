import { describe, expect, it } from "vitest";
import { costUsd } from "./pricing.js";

const prices = { "m-1": { inputPerMillion: 0.3, outputPerMillion: 2.5 } };

describe("costUsd", () => {
  it("prices input and output apart, per million tokens", () => {
    // 2000 in * 0.3/M + 500 out * 2.5/M = 0.0006 + 0.00125
    expect(costUsd(prices, "m-1", 2000, 500)).toBeCloseTo(0.00185, 10);
  });

  it("is null for a model not in the table, never zero", () => {
    expect(costUsd(prices, "other", 1000, 1000)).toBeNull();
  });

  it("does not read inherited object keys as models", () => {
    expect(costUsd(prices, "constructor", 1, 1)).toBeNull();
  });
});
