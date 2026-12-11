import {
  createPipeline,
  InMemoryAuditSink,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryIdempotencyStore,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
  type CallOutcome,
  type Clock,
  type HttpMethod,
  type IdempotencyStart,
  type IdempotencyStore,
  type Route,
  type RouteMetrics,
  type Upstream,
  type UpstreamResult,
} from "@arg/core";
import type { CallResult, HttpClient } from "./http-client.js";

/** Gateway configurations of the experiment. A has no gateway at all. */
export type GatewayConfig = "B" | "C";

/** Virtual host the agent talks to; the upstream adapter maps it to the real mock server. */
export const MOCK_HOST = "mock.local";

const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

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

/**
 * Sends the gateway's requests to the mock server over HTTP. It also numbers the requests per
 * `x-request-id` (the `x-attempt` header) so that every request, whoever repeats it, draws its own
 * fault, and counts them so the runner can report real provider traffic per task.
 */
export class CountingUpstream implements Upstream {
  readonly requests = new Map<string, number>();
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl;
  }

  async send(request: {
    method: HttpMethod;
    url: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
  }): Promise<UpstreamResult> {
    const id = request.headers["x-request-id"] ?? "";
    const attempt = this.requests.get(id) ?? 0;
    this.requests.set(id, attempt + 1);

    const url = new URL(request.url);
    try {
      const res = await fetch(`${this.#baseUrl}${url.pathname}${url.search}`, {
        method: request.method,
        headers: { ...request.headers, "x-attempt": String(attempt) },
        ...(request.body === undefined ? {} : { body: request.body }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
      return {
        kind: "response",
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: await res.text(),
      };
    } catch {
      // A dropped connection and a read timeout look the same to the caller: no answer.
      return { kind: "timeout" };
    }
  }
}

const RETRY = { maxAttempts: 3, baseDelayMs: 50, capDelayMs: 200 };

/**
 * B: retries only (429 / 503 on any method, timeouts on reads); no idempotency, no reconcile.
 * C: the same retries, plus idempotency and reconcile where the provider allows it.
 * The CRM mock has no search and no idempotency header, so it gets the same rules in B and C.
 */
export function routesFor(config: GatewayConfig): Route[] {
  const c = config === "C";
  return [
    {
      id: "calendar",
      match: { host: MOCK_HOST, path: "/calendar/*" },
      policy: {
        retry: RETRY,
        ...(c && {
          idempotency: { keyFrom: ["clientRef"] },
          reconcile: { path: "/calendar/events?clientRef={body.clientRef}" },
        }),
      },
    },
    {
      id: "email",
      match: { host: MOCK_HOST, path: "/email/*" },
      policy: { retry: RETRY, ...(c && { idempotency: { header: "Idempotency-Key" } }) },
    },
    { id: "crm", match: { host: MOCK_HOST, path: "/crm/*" }, policy: { retry: RETRY } },
  ];
}

/** What a plain HTTP client would see for each gateway outcome. */
export function outcomeToResult(outcome: CallOutcome, durationMs: number): CallResult {
  switch (outcome.kind) {
    case "response":
      return { status: outcome.status, body: outcome.body, durationMs };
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
