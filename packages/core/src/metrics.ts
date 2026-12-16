import type { AuditEntry, AuditSink } from "./ports.js";

/** Calls that matched no route are counted under this name. */
export const NO_ROUTE = "(no route)";

/** Counters of one route. Metrics are per route because a problem is usually in one API. */
export interface RouteStats {
  routeId: string;
  calls: number;
  /** The provider answered, or the call was a replay (see `duplicates`). */
  successes: number;
  /** A repeated write: the stored answer was returned and the provider was not called. */
  duplicates: number;
  /** Provider failures after retries, and writes whose result stayed unknown. */
  failures: number;
  inProgress: number;
  /** Async calls accepted into the queue. */
  queued: number;
  /** Stopped by the gateway, by the step that stopped the call. */
  denied: { no_route: number; budget: number; circuit: number; rate_limit: number; other: number };
  /** Attempts beyond the first, summed over calls (a measure of how much retry was needed). */
  retries: number;
  p95LatencyMs: number;
}

/** Latencies are kept per route; the sorted copy is made only when someone asks for stats. */
interface Counter extends Omit<RouteStats, "p95LatencyMs"> {
  latencies: number[];
}

/** Nearest-rank percentile of an unsorted list; 0 for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

/**
 * Per-route metrics, fed from the audit lines the pipeline already writes for every call
 * (early exits included). Wrap the real sink with `sink()` and the pipeline needs no change.
 */
export class RouteMetrics {
  readonly #routes = new Map<string, Counter>();

  /** An AuditSink that counts every entry, then passes it to `inner` (if any). */
  sink(inner?: AuditSink): AuditSink {
    return {
      record: async (entry) => {
        this.record(entry);
        if (inner) await inner.record(entry);
      },
    };
  }

  record(entry: AuditEntry): void {
    const id = entry.routeId ?? NO_ROUTE;
    let c = this.#routes.get(id);
    if (!c) {
      c = {
        routeId: id,
        calls: 0,
        successes: 0,
        duplicates: 0,
        failures: 0,
        inProgress: 0,
        queued: 0,
        denied: { no_route: 0, budget: 0, circuit: 0, rate_limit: 0, other: 0 },
        retries: 0,
        latencies: [],
      };
      this.#routes.set(id, c);
    }
    c.calls++;
    c.latencies.push(entry.latencyMs);
    if (entry.attempts > 1) c.retries += entry.attempts - 1;
    switch (entry.outcome) {
      case "response":
        // Ending at the idempotency step with an answer means the stored answer was replayed.
        if (entry.endedAt === "idempotency") c.duplicates++;
        else c.successes++;
        break;
      case "denied":
        c.denied[deniedBucket(entry.endedAt)]++;
        break;
      case "in_progress":
        c.inProgress++;
        break;
      case "queued":
        c.queued++;
        break;
      case "unknown":
      case "failed":
        c.failures++;
        break;
    }
  }

  /** One row per route, busiest first. */
  snapshot(): RouteStats[] {
    return [...this.#routes.values()]
      .map(({ latencies, ...rest }) => ({
        ...rest,
        denied: { ...rest.denied },
        p95LatencyMs: percentile(latencies, 95),
      }))
      .sort((a, b) => b.calls - a.calls || a.routeId.localeCompare(b.routeId));
  }
}

function deniedBucket(step: AuditEntry["endedAt"]): keyof RouteStats["denied"] {
  switch (step) {
    case "route":
      return "no_route";
    case "budget":
      return "budget";
    case "circuit":
      return "circuit";
    case "rate_limit":
      return "rate_limit";
    default:
      return "other";
  }
}

/** A plain-text table of the per-route numbers (for the demo output). */
export function formatMetricsTable(rows: readonly RouteStats[]): string {
  const header = ["route", "calls", "ok", "dupes", "failed", "denied", "retries", "p95 ms"];
  const body = rows.map((r) => [
    r.routeId,
    r.calls,
    r.successes,
    r.duplicates,
    r.failures,
    Object.values(r.denied).reduce((a, b) => a + b, 0),
    r.retries,
    r.p95LatencyMs,
  ]);
  const table = [header, ...body.map((row) => row.map(String))];
  const widths = header.map((_, i) => Math.max(...table.map((row) => (row[i] ?? "").length)));
  return table
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
