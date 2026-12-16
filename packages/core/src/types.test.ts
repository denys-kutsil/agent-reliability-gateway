import { describe, expect, it } from "vitest";
import { isWrite, PIPELINE_STEPS } from "./types.js";

describe("isWrite", () => {
  it("treats GET, HEAD and OPTIONS as safe and everything else as a write", () => {
    expect(["GET", "HEAD", "OPTIONS"].map((m) => isWrite(m as never))).toEqual([
      false,
      false,
      false,
    ]);
    expect(["POST", "PUT", "PATCH", "DELETE"].map((m) => isWrite(m as never))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });
});

describe("PIPELINE_STEPS", () => {
  it("keeps the fixed order from the design", () => {
    expect(PIPELINE_STEPS).toEqual([
      "route",
      "budget",
      "enqueue",
      "idempotency",
      "circuit",
      "rate_limit",
      "upstream",
      "reconcile",
      "complete",
    ]);
  });
});
