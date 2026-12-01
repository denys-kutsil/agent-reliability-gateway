import type {
  AuditEntry,
  AuditSink,
  BudgetLimits,
  BudgetStore,
  CircuitStore,
  Clock,
  EventBus,
  GatewayEvent,
  IdempotencyStore,
  RateLimitStore,
  RouteTable,
  Upstream,
} from "./ports.js";
import {
  isWrite,
  type CallOutcome,
  type DenyReason,
  type ErrorClass,
  type HttpCall,
  type HttpResponse,
  type PipelineStep,
  type Route,
  type UpstreamResult,
} from "./types.js";
import { parseUrl } from "./url.js";

export interface PipelineDeps {
  clock: Clock;
  routes: RouteTable;
  upstream: Upstream;
  idempotency: IdempotencyStore;
  rateLimits: RateLimitStore;
  circuits: CircuitStore;
  budgets: BudgetStore;
  audit: AuditSink;
  events: EventBus;
}

export interface PipelineOptions {
  /** Off (default): a call with no matching route is denied. On: it passes through, audit only. */
  allowUnknownHosts?: boolean;
  budget?: BudgetLimits;
  /** How long one attempt may hold an idempotency key before another may take it over. */
  idempotencyLeaseMs?: number;
  upstreamTimeoutMs?: number;
}

const DEFAULTS = {
  allowUnknownHosts: false,
  budget: { maxCalls: 50, maxCostUsd: 1 },
  idempotencyLeaseMs: 30_000,
  upstreamTimeoutMs: 10_000,
} satisfies Required<PipelineOptions>;

/** Until the real key (sha256 of the canonical body, `keyFrom`) arrives in ARG-08. */
const idempotencyKey = (call: HttpCall): string =>
  [call.taskId, call.method, call.url, call.body ?? ""].join("\n");

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

function classify(status: number): ErrorClass {
  if (status === 401) return "unauthorized";
  if (status === 429 || status >= 500) return "retryable";
  return "permanent";
}

/**
 * Builds the gateway's call pipeline: eight steps in a fixed order (see PIPELINE_STEPS).
 * Every call ends in exactly one CallOutcome and exactly one audit entry, early exits included.
 *
 * ARG-06 scope: one attempt at the provider. Retry (ARG-09) and reconcile (ARG-10) are not here:
 * a write that timed out is reported as `unknown`, a failing read as `failed`.
 */
export function createPipeline(deps: PipelineDeps, options: PipelineOptions = {}) {
  const settings = { ...DEFAULTS, ...options };

  return async function handle(call: HttpCall): Promise<CallOutcome> {
    const startedAt = deps.clock.now();
    const host = parseUrl(call.url)?.host ?? "";
    const ctx: { route?: Route } = {};

    const emit = async (event: GatewayEvent): Promise<void> => {
      try {
        await deps.events.publish(event);
      } catch {
        // an event must never break the call
      }
    };

    // Step 8 for every exit: one audit line, then the outcome goes back to the agent.
    const finish = async (
      endedAt: PipelineStep,
      outcome: CallOutcome,
      attempts: number,
    ): Promise<CallOutcome> => {
      const entry: AuditEntry = {
        at: startedAt,
        taskId: call.taskId,
        method: call.method,
        host,
        endedAt,
        outcome: outcome.kind,
        attempts,
        latencyMs: deps.clock.now() - startedAt,
      };
      if (ctx.route) entry.routeId = ctx.route.id;
      if (outcome.kind === "response") entry.status = outcome.status;
      if (outcome.kind === "failed" && outcome.status !== undefined) entry.status = outcome.status;
      await deps.audit.record(entry);
      return outcome;
    };

    const deny = (endedAt: PipelineStep, reason: DenyReason, message: string, hint?: string) =>
      finish(
        endedAt,
        { kind: "denied", reason, message, ...(hint === undefined ? {} : { hint }) },
        0,
      );

    // 1. route
    const parsed = parseUrl(call.url);
    if (!parsed) {
      return deny("route", "invalid_arguments", `Not a valid absolute URL: ${call.url}`);
    }
    const route = await deps.routes.find(call);
    if (route) ctx.route = route;
    else {
      if (!settings.allowUnknownHosts) {
        return deny(
          "route",
          "no_route",
          `No route rule matches ${call.method} ${parsed.host}${parsed.path}`,
          "Add a route rule for this host, or ask the operator to allow it.",
        );
      }
      // Pass-through: no policy applies, the call is only audited.
      const result = await deps.upstream.send({
        method: call.method,
        url: call.url,
        headers: call.headers,
        ...(call.body === undefined ? {} : { body: call.body }),
        timeoutMs: settings.upstreamTimeoutMs,
      });
      if (result.kind === "response") {
        const response = toResponse(result);
        return finish("complete", { kind: "response", replayed: false, ...response }, 1);
      }
      return finish(
        "upstream",
        { kind: "failed", errorClass: "retryable", message: describeFailure(result) },
        1,
      );
    }

    // 2. budget (a replayed duplicate still costs one call)
    const budget = await deps.budgets.consume(call.taskId, settings.budget);
    if (!budget.allowed) {
      await emit({ type: "BudgetExceeded", taskId: call.taskId });
      return deny("budget", "budget_exceeded", `Task budget used up (${budget.exceeded}).`);
    }

    // 3. idempotency (writes only)
    const key = isWrite(call.method) ? idempotencyKey(call) : undefined;
    if (key !== undefined) {
      const start = await deps.idempotency.begin(key, settings.idempotencyLeaseMs);
      if (start.state === "in_progress") return finish("idempotency", { kind: "in_progress" }, 0);
      if (start.state === "completed") {
        return finish("idempotency", { kind: "response", replayed: true, ...start.response }, 0);
      }
    }
    const release = async (): Promise<void> => {
      if (key !== undefined) await deps.idempotency.release(key);
    };

    // 4. circuit breaker (per host)
    const breaker = route.policy.circuitBreaker;
    if (breaker) {
      const decision = await deps.circuits.check(host, breaker);
      if (!decision.allowed) {
        await release();
        return deny(
          "circuit",
          "circuit_open",
          `${host} is failing; calls are paused.`,
          `Try again in ${String(Math.ceil(decision.retryAfterMs / 1000))}s.`,
        );
      }
    }

    // 5. rate limit (per route)
    const limit = route.policy.rateLimit;
    if (limit) {
      const decision = await deps.rateLimits.tryConsume(route.id, limit);
      if (!decision.allowed) {
        await release();
        return deny(
          "rate_limit",
          "rate_limited",
          `Rate limit of route ${route.id} reached.`,
          `Try again in ${String(Math.ceil(decision.retryAfterMs / 1000))}s.`,
        );
      }
    }

    // 6. the call (one attempt for now)
    const result = await deps.upstream.send({
      method: call.method,
      url: call.url,
      headers: call.headers,
      ...(call.body === undefined ? {} : { body: call.body }),
      timeoutMs: settings.upstreamTimeoutMs,
    });

    if (result.kind === "response" && !isFailureStatus(result.status)) {
      if (breaker) await deps.circuits.recordSuccess(host);
      const response = toResponse(result);
      return completeWith(response);
    }

    // The provider is unhealthy: count it for the circuit breaker.
    const countsAsFailure = result.kind !== "response" || result.status >= 500;
    if (breaker && countsAsFailure) {
      const { opened } = await deps.circuits.recordFailure(host, breaker);
      if (opened) await emit({ type: "CircuitOpened", key: host });
    }

    // 7. reconcile: a write that may have happened. ARG-10 will check; until then "unknown".
    // The idempotency key stays held on purpose: releasing it would invite a duplicate.
    if (isWrite(call.method) && result.kind !== "response") {
      await emit({
        type: "HttpCallFailed",
        taskId: call.taskId,
        routeId: route.id,
        message: "unknown",
      });
      return finish(
        "reconcile",
        {
          kind: "unknown",
          message: `The write may or may not have happened (${describeFailure(result)}).`,
        },
        1,
      );
    }

    // A clear failure: nothing was done, so free the key and tell the agent.
    await release();
    const errorClass: ErrorClass =
      result.kind === "response" ? classify(result.status) : "retryable";
    const message = describeFailure(result);
    await emit({ type: "HttpCallFailed", taskId: call.taskId, routeId: route.id, message });
    return finish(
      "upstream",
      {
        kind: "failed",
        errorClass,
        ...(result.kind === "response" ? { status: result.status } : {}),
        message,
      },
      1,
    );

    // 8. complete: remember the answer for duplicates, audit, return.
    async function completeWith(response: HttpResponse): Promise<CallOutcome> {
      if (key !== undefined) await deps.idempotency.complete(key, response);
      return finish("complete", { kind: "response", replayed: false, ...response }, 1);
    }
  };
}

/** Only 2xx counts as done. Redirects and 4xx are not stored as a finished action. */
function isFailureStatus(status: number): boolean {
  return !isSuccess(status);
}

function describeFailure(result: UpstreamResult): string {
  if (result.kind === "response") return `provider answered ${String(result.status)}`;
  if (result.kind === "timeout") return "the provider did not answer in time";
  return `network error: ${result.message}`;
}

function toResponse(result: {
  status: number;
  headers: Record<string, string>;
  body: string;
}): HttpResponse {
  return { status: result.status, headers: result.headers, body: result.body };
}
