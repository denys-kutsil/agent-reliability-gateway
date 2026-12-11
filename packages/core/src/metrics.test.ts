import { describe, expect, it } from "vitest";
import { InMemoryAuditSink } from "./adapters/index.js";
import { formatMetricsTable, NO_ROUTE, percentile, RouteMetrics } from "./metrics.js";
import type { AuditEntry } from "./ports.js";

const entry = (over: Partial<AuditEntry>): AuditEntry => ({
  at: 0,
  taskId: "t",
  routeId: "calendar",
  method: "POST",
  host: "h",
  endedAt: "complete",
  outcome: "response",
  attempts: 1,
  latencyMs: 10,
  ...over,
});

describe("percentile", () => {
  it("uses nearest rank", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([], 95)).toBe(0);
  });
});

describe("RouteMetrics", () => {
  it("counts per route, and tells a duplicate from a success", () => {
    const m = new RouteMetrics();
    m.record(entry({}));
    m.record(entry({ endedAt: "idempotency" }));
    m.record(entry({ attempts: 3, outcome: "failed", endedAt: "upstream" }));
    m.record(entry({ outcome: "unknown", endedAt: "reconcile" }));
    m.record(entry({ outcome: "in_progress", endedAt: "idempotency" }));
    m.record(entry({ routeId: "email" }));
    const calendar = m.snapshot().find((r) => r.routeId === "calendar");
    expect(calendar).toMatchObject({
      calls: 5,
      successes: 1,
      duplicates: 1,
      failures: 2,
      inProgress: 1,
      retries: 2,
    });
    expect(m.snapshot().find((r) => r.routeId === "email")?.successes).toBe(1);
  });

  it("counts early exits by the step that stopped them", () => {
    const m = new RouteMetrics();
    m.record(entry({ routeId: undefined, outcome: "denied", endedAt: "route", attempts: 0 }));
    m.record(entry({ outcome: "denied", endedAt: "budget", attempts: 0 }));
    m.record(entry({ outcome: "denied", endedAt: "circuit", attempts: 0 }));
    m.record(entry({ outcome: "denied", endedAt: "rate_limit", attempts: 0 }));
    const rows = m.snapshot();
    expect(rows.find((r) => r.routeId === NO_ROUTE)?.denied.no_route).toBe(1);
    expect(rows.find((r) => r.routeId === "calendar")?.denied).toEqual({
      no_route: 0,
      budget: 1,
      circuit: 1,
      rate_limit: 1,
      other: 0,
    });
  });

  it("computes p95 per route and passes entries on to the inner sink", async () => {
    const m = new RouteMetrics();
    const inner = new InMemoryAuditSink();
    const sink = m.sink(inner);
    for (let i = 1; i <= 20; i++) await sink.record(entry({ latencyMs: i * 10 }));
    expect(inner.entries).toHaveLength(20);
    expect(m.snapshot()[0]?.p95LatencyMs).toBe(190);
  });

  it("prints a table", () => {
    const m = new RouteMetrics();
    m.record(entry({}));
    const text = formatMetricsTable(m.snapshot());
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("calendar");
  });
});
