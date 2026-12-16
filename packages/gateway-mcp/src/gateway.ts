import {
  createJobWorker,
  createPipeline,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryJobStore,
  InMemoryQueue,
  InMemoryIdempotencyStore,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
  systemClock,
  type AuditSink,
  type Clock,
  type Job,
  type RouteMetrics,
  type Upstream,
} from "@arg/core";
import type { GatewayConfig } from "./config.js";
import { withRouteAuth } from "./auth-upstream.js";

/** Local mode: state in memory (DynamoDB adapters plug in the same ports later). */
export function buildGateway(args: {
  config: GatewayConfig;
  upstream: Upstream;
  audit: AuditSink;
  env: Record<string, string | undefined>;
  clock?: Clock;
  /** When given, every call (early exits too) is counted per route. */
  metrics?: RouteMetrics;
}) {
  const clock = args.clock ?? systemClock;
  const audit = args.metrics ? args.metrics.sink(args.audit) : args.audit;
  const routes = new InMemoryRouteTable(args.config.routes);
  // Async routes: an in-process queue and worker stand in for SQS and the worker Lambda.
  const jobs = new InMemoryJobStore(clock);
  const queue = new InMemoryQueue({ auto: true });
  const handle = createPipeline(
    {
      clock,
      routes,
      upstream: withRouteAuth(args.upstream, routes, args.env),
      idempotency: new InMemoryIdempotencyStore(clock),
      rateLimits: new InMemoryRateLimitStore(clock),
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit,
      events: new InMemoryEventBus(),
      jobs,
      queue,
    },
    args.config.options,
  );
  queue.consume(createJobWorker({ jobs, handle, clock }));
  return {
    handle,
    /** For the `get_job_result` tool. */
    getJob: (jobId: string): Promise<Job | undefined> => jobs.get(jobId),
  };
}

/** The pipeline alone, for callers that have no async routes. */
export const buildHandler = (args: Parameters<typeof buildGateway>[0]) => buildGateway(args).handle;
