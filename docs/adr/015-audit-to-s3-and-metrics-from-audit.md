# ADR-015: Audit to S3 in batches; metrics and logs come from the audit entry

Status: accepted.

## Context

Every call already ends in one `AuditEntry` (early exits included). In AWS we also need that audit
trail stored, per-route metrics on a dashboard, and structured logs. Audit, logs and metrics have
different jobs: audit says who did what, logs help debugging, metrics are aggregates for dashboards
and alarms. A second place that decides "what counts as a rate-limited call" would drift from the
first.

## Decision

- One source: all three are `AuditSink` adapters fed by the entry the pipeline writes. The metric
  rules (`metricPoints`) follow the same reading of an entry as `RouteMetrics`, so the dashboard and
  `gateway://status` agree. `fanOutAuditSink` sends an entry to several sinks; one failing sink is
  logged to stderr and does not stop the others or the call.
- `S3AuditSink`: entries are buffered and written as JSONL objects under `audit/date=YYYY-MM-DD/`
  (UTC day of the call). One PUT per call would cost money and requests; a batch is one PUT.
  `record` never throws and never waits for S3, because the call has already happened. A Lambda must
  `await flush()` before it returns. A failed flush puts the entries back in order; past
  `maxBuffered` (10 000) the oldest are dropped and counted in `dropped`.
- `EmfAuditSink` (Powertools Metrics, EMF): one log line per call, dimension `routeId` only.
  `taskId` is never a dimension (every task would create a new metric series); it is in the logs.
  Metrics: `Calls`, `LatencyMs`, `Failures`, `IdempotentHit`, `RateLimited`, `CircuitOpen`,
  `BudgetExceeded`, `Retry`, `Reconciled`.
- `LoggingAuditSink` (Powertools Logger): one structured line per call with `taskId`; `requestId`
  comes from the Lambda context.
- `AuditEntry` gets `reconciled?: true`, set when the reconcile check found a timed-out write. It is
  the only way to count `Reconciled` without a second channel.
- CDK (`Observability`): private S3 bucket, TLS only, S3-managed encryption (no custom KMS key),
  objects expire after 30 days, emptied on `cdk destroy`; a dashboard whose widgets use `SEARCH`
  over `{ArgGateway,routeId}`, because routes come from config, not from the stack. The namespace is
  defined only in `observability.ts` and reaches the Lambda as `POWERTOOLS_METRICS_NAMESPACE`.

## Consequences

- Dev mode of Powertools (`POWERTOOLS_DEV`) turns metrics off, so tests catch the EMF line at
  stdout.
- Nothing in AWS runs the gateway yet (the Streamable HTTP Lambda is ARG-21). The sinks are not
  wired into any handler, so "metrics visible in CloudWatch" is checked by EMF format tests and
  `cdk synth` only, not by a live run. Wire the sinks and run the demo in AWS when ARG-21 lands.
- Lost on a hard Lambda crash: entries still in the buffer. Acceptable for audit at this stage;
  flushing at the end of every invocation keeps the window small.
