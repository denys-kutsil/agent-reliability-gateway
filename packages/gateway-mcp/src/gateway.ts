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
  type LearnedRate,
  type RateLimitConfig,
  type RouteMetrics,
  type Upstream,
} from "@arg/core";
import type { GatewayConfig } from "./config.js";
import { withRouteAuth } from "./auth-upstream.js";

/**
 * A route with no limit of its own gets one bucket per host: 5 requests a second, and it learns
 * from 429s (ADR-016). Conservative on purpose; `defaultRateLimit` in reliability.yaml changes it.
 * Not done yet: the "2 at once" cap of the plan, only the rate is limited.
 */
export const DEFAULT_HOST_LIMIT: RateLimitConfig = { capacity: 5, refillPerSecond: 5 };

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
  const rateLimits = new InMemoryRateLimitStore(clock);
  // Async routes: an in-process queue and worker stand in for SQS and the worker Lambda.
  const jobs = new InMemoryJobStore(clock);
  const queue = new InMemoryQueue({ auto: true });
  const handle = createPipeline(
    {
      clock,
      routes,
      upstream: withRouteAuth(args.upstream, routes, args.env, { clock }),
      idempotency: new InMemoryIdempotencyStore(clock),
      rateLimits,
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit,
      events: new InMemoryEventBus(),
      jobs,
      queue,
    },
    { defaultRateLimit: DEFAULT_HOST_LIMIT, ...args.config.options },
  );
  queue.consume(createJobWorker({ jobs, handle, clock }));
  return {
    handle,
    /** For the `get_job_result` tool. */
    getJob: (jobId: string): Promise<Job | undefined> => jobs.get(jobId),
    /** What was learned about the providers' limits, for `gateway://status`. */
    learnedLimits: (): LearnedRate[] => rateLimits.learned(),
  };
}

/** The pipeline alone, for callers that have no async routes. */
export const buildHandler = (args: Parameters<typeof buildGateway>[0]) => buildGateway(args).handle;
