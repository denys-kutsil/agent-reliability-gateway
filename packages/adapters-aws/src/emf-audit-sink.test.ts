import { Metrics } from "@aws-lambda-powertools/metrics";
import type { AuditEntry } from "@arg/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmfAuditSink, metricPoints } from "./emf-audit-sink.js";

const base: AuditEntry = {
  at: 1,
  taskId: "t1",
  routeId: "calendar",
  method: "POST",
  host: "cal.example.com",
  endedAt: "complete",
  outcome: "response",
  attempts: 1,
  latencyMs: 12,
};
const names = (e: Partial<AuditEntry>) => metricPoints({ ...base, ...e }).map((p) => p.name);

describe("metricPoints", () => {
  it("a plain success is a call and a latency, nothing else", () => {
    expect(names({})).toEqual(["Calls", "LatencyMs"]);
  });

  it("maps each protection to its own counter", () => {
    expect(names({ outcome: "denied", endedAt: "rate_limit", attempts: 0 })).toContain(
      "RateLimited",
    );
    expect(names({ outcome: "denied", endedAt: "circuit", attempts: 0 })).toContain("CircuitOpen");
    expect(names({ outcome: "denied", endedAt: "budget", attempts: 0 })).toContain(
      "BudgetExceeded",
    );
    expect(names({ endedAt: "idempotency", attempts: 0 })).toContain("IdempotentHit");
    expect(names({ reconciled: true })).toContain("Reconciled");
  });

  it("counts retries as attempts beyond the first", () => {
    const retry = metricPoints({ ...base, attempts: 3 }).find((p) => p.name === "Retry");
    expect(retry?.value).toBe(2);
  });

  it("counts failed and unknown as failures, a denial as neither", () => {
    expect(names({ outcome: "failed", endedAt: "upstream" })).toContain("Failures");
    expect(names({ outcome: "unknown", endedAt: "reconcile" })).toContain("Failures");
    expect(names({ outcome: "denied", endedAt: "route", attempts: 0 })).not.toContain("Failures");
  });
});

describe("EmfAuditSink", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The EMF lines the sink printed, parsed. */
  async function emit(entries: AuditEntry[]) {
    const lines: string[] = [];
    // Powertools prints EMF through its own Console onto stdout (and its dev mode turns metrics
    // off), so the lines are caught at stdout.
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk).trimEnd());
      return true;
    });
    const sink = new EmfAuditSink(new Metrics({ namespace: "Test", serviceName: "gw" }));
    for (const e of entries) await sink.record(e);
    return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it("writes one EMF line per call with routeId as the only extra dimension", async () => {
    const [line] = await emit([base]);
    expect(line).toMatchObject({ routeId: "calendar", Calls: 1, LatencyMs: 12 });
    const cw = (
      line?._aws as { CloudWatchMetrics: { Namespace: string; Dimensions: string[][] }[] }
    ).CloudWatchMetrics[0];
    expect(cw?.Namespace).toBe("Test");
    expect(cw?.Dimensions).toEqual([["service", "routeId"]]);
  });

  it("does not put taskId anywhere in the line", async () => {
    const [line] = await emit([base]);
    expect(JSON.stringify(line)).not.toContain("t1");
  });

  it("the route of one call does not leak into the next", async () => {
    const lines = await emit([base, { ...base, routeId: "crm" }, { ...base, routeId: undefined }]);
    expect(lines.map((l) => l.routeId)).toEqual(["calendar", "crm", "(no route)"]);
  });
});
