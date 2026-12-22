import { RouteMetrics } from "@arg/core";
import { describe, expect, it } from "vitest";
import { summarize } from "./metrics.js";
import { DEFAULT_RUN, runConfig } from "./runner.js";

// Short hang so simulated timeouts do not slow the suite down.
const fast = { ...DEFAULT_RUN, tasks: 60, timeoutMs: 100, hangMs: 300 };
// The "none" profile never hangs, so a long timeout costs nothing. With 100 ms a slow CI runner
// timed out on ordinary answers, and the gateway and the agent repeated calls that had worked.
const noFaults = { ...DEFAULT_RUN, timeoutMs: 5_000, hangMs: 10_000 };

describe("runner, configs B and C (through the gateway)", () => {
  for (const config of ["B", "C"] as const) {
    it(`${config}: one record per provider, 3 provider requests per task when nothing fails`, async () => {
      const records = await runConfig(config, { ...noFaults, tasks: 20, profile: "none" });
      for (const r of records) {
        expect(r).toMatchObject({
          config,
          success: true,
          calls: 3,
          duplicates: 0,
          created: { calendar: 1, email: 1, crm: 1 },
        });
      }
    });
  }

  it("C creates no duplicate in Calendar and Email, even when answers are lost", async () => {
    const records = await runConfig("C", { ...fast, tasks: 150, profile: "high" });
    const s = summarize("high", records);
    expect(s.duplicatesByProvider.calendar).toBe(0);
    expect(s.duplicatesByProvider.email).toBe(0);
    expect(s.duplicatesByProvider.crm).toBe(0);
  }, 60_000);

  it("B (no idempotency) can still duplicate when the agent repeats a lost write", async () => {
    const records = await runConfig("B", { ...fast, tasks: 150, profile: "high" });
    expect(summarize("high", records).totalDuplicates).toBeGreaterThan(0);
  }, 60_000);

  it("counts every gateway call per route when given a RouteMetrics", async () => {
    const metrics = new RouteMetrics();
    await runConfig("C", { ...noFaults, tasks: 10, profile: "none", metrics });
    const rows = metrics.snapshot();
    expect(rows.map((r) => r.routeId).sort()).toEqual(["calendar", "crm", "email"]);
    for (const row of rows) expect(row).toMatchObject({ calls: 10, successes: 10, failures: 0 });
  });
});
