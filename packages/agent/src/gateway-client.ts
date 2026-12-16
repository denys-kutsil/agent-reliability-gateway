import {
  createPipeline,
  InMemoryAuditSink,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryIdempotencyStore,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
  systemClock,
  type CallOutcome,
  type HttpMethod,
  type IdempotencyStart,
  type IdempotencyStore,
  type RouteMetrics,
} from "@arg/core";
import { CountingUpstream } from "./counting-upstream.js";
import { MOCK_HOST, routesFor, type GatewayConfig } from "./gateway-routes.js";
import type { CallResult, HttpClient } from "./http-client.js";

export { CountingUpstream, MOCK_HOST, routesFor, type GatewayConfig };

/** Config B has no idempotency: every call is "the first time". */
class NoIdempotency implements IdempotencyStore {
  begin(): Promise<IdempotencyStart> {
    return Promise.resolve({ state: "acquired" });
  }
  complete(): Promise<void> {
    return Promise.resolve();
  }
  release(): Promise<void> {
    return Promise.resolve();
  }
}

/** What a plain HTTP client would see for each gateway outcome. */
export function outcomeToResult(outcome: CallOutcome, durationMs: number): CallResult {
  switch (outcome.kind) {
    case "response":
      return { status: outcome.status, body: outcome.body, durationMs };
    case "queued":
      // The experiments use no async routes; a plain client would see "accepted".
      return { status: 202, body: outcome.jobId, durationMs };
    case "in_progress":
      return { status: 409, body: "in_progress", durationMs };
    case "unknown":
      return { status: 504, body: outcome.message, durationMs };
    case "denied":
      return { status: 403, body: outcome.message, durationMs };
    case "failed":
      return { status: outcome.status ?? 502, body: outcome.message, durationMs };
  }
}

export interface GatewayClient {
  client: HttpClient;
  upstream: CountingUpstream;
}

/**
 * The agent's HTTP client for configs B and C: every request goes through the gateway pipeline
 * (real clock, real HTTP to the mock server) instead of straight to the provider.
 */
export function createGatewayClient(
  config: GatewayConfig,
  baseUrl: string,
  timeoutMs: number,
  metrics?: RouteMetrics,
): GatewayClient {
  const upstream = new CountingUpstream(baseUrl);
  const handle = createPipeline(
    {
      clock: systemClock,
      routes: new InMemoryRouteTable(routesFor(config)),
      upstream,
      idempotency: config === "C" ? new InMemoryIdempotencyStore(systemClock) : new NoIdempotency(),
      rateLimits: new InMemoryRateLimitStore(systemClock),
      circuits: new InMemoryCircuitStore(systemClock),
      budgets: new InMemoryBudgetStore(),
      audit: metrics ? metrics.sink(new InMemoryAuditSink()) : new InMemoryAuditSink(),
      events: new InMemoryEventBus(),
    },
    { upstreamTimeoutMs: timeoutMs, budget: { maxCalls: 1000, maxCostUsd: 1000 } },
  );

  const client: HttpClient = {
    async request({ method, path, headers, body }) {
      const started = performance.now();
      const taskId = (headers["x-request-id"] ?? "").replace(/-(calendar|email|crm)$/, "");
      const outcome = await handle({
        method: method as HttpMethod,
        url: `http://${MOCK_HOST}${path}`,
        headers,
        body,
        taskId,
      });
      return outcomeToResult(outcome, performance.now() - started);
    },
  };
  return { client, upstream };
}
