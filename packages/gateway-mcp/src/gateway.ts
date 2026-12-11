import {
  createPipeline,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryIdempotencyStore,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
  type AuditSink,
  type Clock,
  type RouteMetrics,
  type Upstream,
} from "@arg/core";
import type { GatewayConfig } from "./config.js";
import { withRouteAuth } from "./auth-upstream.js";

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Local mode: state in memory (DynamoDB adapters plug in the same ports later). */
export function buildHandler(args: {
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
  return createPipeline(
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
    },
    args.config.options,
  );
}
