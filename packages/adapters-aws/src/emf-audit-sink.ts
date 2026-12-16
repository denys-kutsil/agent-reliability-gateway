import { Metrics, MetricUnit } from "@aws-lambda-powertools/metrics";
import { NO_ROUTE, type AuditEntry, type AuditSink } from "@arg/core";

/** One data point to publish for a call. */
export interface MetricPoint {
  name: string;
  unit: (typeof MetricUnit)[keyof typeof MetricUnit];
  value: number;
}

/**
 * The metrics of one call, derived from its audit entry (the same source `RouteMetrics` uses, so
 * the dashboard and `gateway://status` cannot disagree). Counters that did not happen are left
 * out: a missing point costs nothing, a zero is still a datapoint.
 */
export function metricPoints(entry: AuditEntry): MetricPoint[] {
  const count = (name: string, value = 1): MetricPoint => ({
    name,
    unit: MetricUnit.Count,
    value,
  });
  const points: MetricPoint[] = [
    count("Calls"),
    { name: "LatencyMs", unit: MetricUnit.Milliseconds, value: entry.latencyMs },
  ];
  if (entry.outcome === "failed" || entry.outcome === "unknown") points.push(count("Failures"));
  // Ending at the idempotency step with an answer means the stored answer was replayed.
  if (entry.outcome === "response" && entry.endedAt === "idempotency") {
    points.push(count("IdempotentHit"));
  }
  if (entry.outcome === "denied") {
    if (entry.endedAt === "rate_limit") points.push(count("RateLimited"));
    if (entry.endedAt === "circuit") points.push(count("CircuitOpen"));
    if (entry.endedAt === "budget") points.push(count("BudgetExceeded"));
  }
  if (entry.attempts > 1) points.push(count("Retry", entry.attempts - 1));
  if (entry.reconciled) points.push(count("Reconciled"));
  return points;
}

/**
 * Turns every audit entry into one CloudWatch EMF log line (Embedded Metric Format: the metrics
 * are written as a structured log line and CloudWatch reads them from the log, so there is no
 * PutMetricData call to pay for or wait on). Dimension: `routeId` only. `taskId` is never a
 * dimension: every task would make a new metric series, which is slow and costs money; it goes to
 * the logs instead.
 */
export class EmfAuditSink implements AuditSink {
  readonly #metrics: Metrics;

  constructor(metrics: Metrics) {
    this.#metrics = metrics;
  }

  record(entry: AuditEntry): Promise<void> {
    this.#metrics.addDimension("routeId", entry.routeId ?? NO_ROUTE);
    for (const point of metricPoints(entry)) {
      this.#metrics.addMetric(point.name, point.unit, point.value);
    }
    // One line per call. Publishing also clears the dimension, so routes do not leak into each other.
    this.#metrics.publishStoredMetrics();
    return Promise.resolve();
  }
}
