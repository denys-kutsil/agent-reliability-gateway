import { randomUUID } from "node:crypto";
import type {
  AuditEntry,
  AuditSink,
  BudgetLimits,
  BudgetStore,
  JobStore,
  Queue,
  CircuitStore,
  Clock,
  EventBus,
  GatewayEvent,
  IdempotencyStore,
  RateLimitStore,
  RouteTable,
  Upstream,
} from "../ports.js";
import {
  isWrite,
  type CallOutcome,
  type DenyReason,
  type ErrorClass,
  type HttpCall,
  type HttpResponse,
  type PipelineStep,
  type RateLimitConfig,
  type Route,
  type UpstreamResult,
} from "../types.js";
import { idempotencyKey } from "./idempotency-key.js";
import { buildReconcileUrl, interpretReconcile } from "./reconcile.js";
import { rateSignalOf } from "./rate-limit-headers.js";
import { isRetryable, retryDelayMs } from "./retry.js";
import { parseUrl } from "../util/url.js";

export interface PipelineDeps {
  clock: Clock;
  routes: RouteTable;
  upstream: Upstream;
  idempotency: IdempotencyStore;
  rateLimits: RateLimitStore;
  circuits: CircuitStore;
  budgets: BudgetStore;
  /** Both are needed for routes with `mode: async`; without them such a route is denied. */
  jobs?: JobStore;
  queue?: Queue;
  audit: AuditSink;
  events: EventBus;
  /** Returns a number in [0, 1). Tests pass a fixed one; default is Math.random. */
  random?: () => number;
}

export interface PipelineOptions {
  /** Off (default): a call with no matching route is denied. On: it passes through, audit only. */
  allowUnknownHosts?: boolean;
  /** When set, a call to any other host is denied before routes are looked at. */
  allowedHosts?: readonly string[];
  budget?: BudgetLimits;
  /** How long one attempt may hold an idempotency key before another may take it over. */
  idempotencyLeaseMs?: number;
  upstreamTimeoutMs?: number;
  /** All attempts and waits of one call must fit in this time; no retry starts after it. */
  deadlineMs?: number;
  /**
   * An empty rate-limit bucket: wait up to this long for the next token, then give up with
   * "rate limited, retry in X". 0 means never wait. The wait also stays inside `deadlineMs`.
   */
  rateLimitMaxWaitMs?: number;
  /**
   * A route with no `rateLimit` of its own shares this bucket with the other routes of its host,
   * and the bucket learns from 429s and rate-limit headers (ADR-016). Without it such a route has
   * no limit at all. The gateway sets a conservative one; the core does not guess a number.
   */
  defaultRateLimit?: RateLimitConfig;
}

const DEFAULTS = {
  allowUnknownHosts: false,
  budget: { maxCalls: 50, maxCostUsd: 1 },
  idempotencyLeaseMs: 30_000,
  upstreamTimeoutMs: 10_000,
  deadlineMs: 30_000,
  rateLimitMaxWaitMs: 5_000,
} satisfies Omit<Required<PipelineOptions>, "allowedHosts" | "defaultRateLimit">;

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
 * Retry (ARG-09): 429, 503 and read timeouts are repeated per the route's `retry` policy.
 * Reconcile (ARG-10): after a write timeout the route's GET template says whether it happened;
 * no template and no provider-side dedupe header means `unknown`.
 */
export function createPipeline(deps: PipelineDeps, options: PipelineOptions = {}) {
  const settings = { ...DEFAULTS, ...options };

  /**
   * `asJob` is for the worker only: the call was already counted against the budget and queued by
   * the gateway, so those two steps are skipped. Everything after them runs as for any call.
   */
  return async function handle(
    call: HttpCall,
    run: { asJob?: boolean } = {},
  ): Promise<CallOutcome> {
    const startedAt = deps.clock.now();
    const host = parseUrl(call.url)?.host ?? "";
    const ctx: { route?: Route } = {};
    // set when the reconcile check found that a timed-out write had happened
    let reconciled = false;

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
      if (reconciled) entry.reconciled = true;
      await deps.audit.record(entry);
      return outcome;
    };

    // What the answer says about the provider's limit goes to the bucket. It must never break the call.
    const learnRate = async (
      key: string,
      limit: RateLimitConfig,
      response: { status: number; headers: Record<string, string> },
    ): Promise<void> => {
      try {
        await deps.rateLimits.observe?.(key, limit, rateSignalOf(response, deps.clock.now()));
      } catch {
        // learning is a bonus; the configured limit still holds
      }
    };

    const deny = (endedAt: PipelineStep, reason: DenyReason, message: string, hint?: string) =>
      finish(
        endedAt,
        { kind: "denied", reason, message, ...(hint === undefined ? {} : { hint }) },
        0,
      );

    // Step 2b. The job id of a write is its idempotency key, so the same action sent twice is one
    // job and one provider call. A read gets a fresh id: repeating a read is harmless.
    const enqueue = async (route: Route): Promise<CallOutcome> => {
      const { jobs, queue } = deps;
      if (!jobs || !queue) {
        return deny(
          "enqueue",
          "invalid_arguments",
          `Route ${route.id} is async, but this gateway has no queue configured.`,
        );
      }
      const jobId = isWrite(call.method)
        ? `job-${idempotencyKey(call, route)}`
        : `job-${randomUUID()}`;
      const created = await jobs.create({
        jobId,
        taskId: call.taskId,
        call,
        status: "QUEUED",
        createdAt: deps.clock.now(),
      });
      // A repeated write finds its job. Only if that job is still QUEUED could its message have
      // been lost, so only then send again; a worker claims a job once, so a second message is safe.
      if (!created.created && created.job.status !== "QUEUED") {
        return finish("enqueue", { kind: "queued", jobId }, 0);
      }
      try {
        await queue.send({ jobId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await emit({ type: "HttpCallFailed", taskId: call.taskId, routeId: route.id, message });
        // The job stays QUEUED, so repeating the same write sends the message again.
        return finish(
          "enqueue",
          {
            kind: "failed",
            errorClass: "retryable",
            message: "The call could not be queued. Send the same request again.",
          },
          0,
        );
      }
      return finish("enqueue", { kind: "queued", jobId }, 0);
    };

    // 1. route
    const parsed = parseUrl(call.url);
    if (!parsed) {
      return deny("route", "invalid_arguments", `Not a valid absolute URL: ${call.url}`);
    }
    if (
      settings.allowedHosts &&
      !settings.allowedHosts.some((allowed) => allowed.toLowerCase() === parsed.host)
    ) {
      return deny(
        "route",
        "host_not_allowed",
        `Host ${parsed.host} is not on the allowlist.`,
        "Ask the operator to add the host to allowedHosts.",
      );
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
      // No rule means no way to check what happened. A write that got no answer may have been
      // done, so the agent must not be told to repeat it.
      if (isWrite(call.method)) {
        return finish(
          "upstream",
          {
            kind: "unknown",
            message: `The write may or may not have happened (${describeFailure(result)}).`,
          },
          1,
        );
      }
      return finish(
        "upstream",
        { kind: "failed", errorClass: "retryable", message: describeFailure(result) },
        1,
      );
    }

    // 2. budget (a replayed duplicate still costs one call)
    if (!run.asJob) {
      const budget = await deps.budgets.consume(call.taskId, settings.budget);
      if (!budget.allowed) {
        await emit({ type: "BudgetExceeded", taskId: call.taskId });
        return deny(
          "budget",
          "budget_exceeded",
          `Task budget used up: ${budget.calls} calls, $${budget.costUsd.toFixed(2)} ` +
            `(limit ${budget.exceeded === "calls" ? `${settings.budget.maxCalls} calls` : `$${settings.budget.maxCostUsd}`}). ` +
            "Stop and explain this to the user.",
        );
      }

      // 2b. async routes leave here: the worker runs the rest, from step 3, under `asJob`
      if (route.mode === "async") return enqueue(route);
    }

    // 3. idempotency (writes only)
    const key = isWrite(call.method) ? idempotencyKey(call, route) : undefined;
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

    // 5. rate limit: per route, or per host for a route with no limit of its own
    const limit = route.policy.rateLimit ?? settings.defaultRateLimit;
    const bucketKey = route.policy.rateLimit ? route.id : `host:${host}`;
    if (limit) {
      let decision = await deps.rateLimits.tryConsume(bucketKey, limit);
      let waited = 0;
      // Waiting is cheaper for the agent than a refusal, as long as the token is close.
      while (
        !decision.allowed &&
        waited + decision.retryAfterMs <= settings.rateLimitMaxWaitMs &&
        deps.clock.now() + decision.retryAfterMs - startedAt <= settings.deadlineMs
      ) {
        waited += decision.retryAfterMs;
        await deps.clock.sleep(decision.retryAfterMs);
        decision = await deps.rateLimits.tryConsume(bucketKey, limit);
      }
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

    // 6. the call, with retry for safe errors only
    const retry = route.policy.retry;
    const maxAttempts = retry?.maxAttempts ?? 1;
    const random = deps.random ?? Math.random;
    const dedupeHeader = route.policy.idempotency?.header;
    const sendHeaders =
      key !== undefined && dedupeHeader !== undefined
        ? { ...call.headers, [dedupeHeader]: key }
        : call.headers;
    let attempts = 0;
    let result: UpstreamResult;
    // set when the reconcile check proved that the write did not happen
    let provedNotDone = false;
    for (;;) {
      attempts++;
      result = await deps.upstream.send({
        method: call.method,
        url: call.url,
        headers: sendHeaders,
        ...(call.body === undefined ? {} : { body: call.body }),
        timeoutMs: settings.upstreamTimeoutMs,
      });
      if (limit && result.kind === "response") await learnRate(bucketKey, limit, result);
      if (result.kind === "response" && !isFailureStatus(result.status)) break;

      let retryable = isRetryable(call.method, result);
      if (!retryable && isWrite(call.method) && result.kind !== "response") {
        // 7. reconcile: the write may have happened. Never repeat it blindly.
        const template = route.policy.reconcile;
        if (template) {
          const checkUrl = buildReconcileUrl(call.url, call.body, template.path);
          if (checkUrl !== undefined) {
            const check = await deps.upstream.send({
              method: "GET",
              url: checkUrl,
              headers: withoutBodyHeaders(call.headers),
              timeoutMs: settings.upstreamTimeoutMs,
            });
            const verdict = interpretReconcile(check, template.itemsField);
            if (verdict.kind === "found") {
              // It did happen: this is the success, do not repeat it.
              result = { kind: "response", ...verdict.response };
              reconciled = true;
              break;
            }
            if (verdict.kind === "not_found") {
              provedNotDone = true;
              retryable = true;
            }
          }
        } else if (dedupeHeader !== undefined) {
          // The provider drops a repeat with the same key, so repeating is safe.
          retryable = true;
        }
      }

      if (!retry || attempts >= maxAttempts || !retryable) break;
      const delay = retryDelayMs(attempts - 1, retry, result, deps.clock.now(), random);
      if (deps.clock.now() + delay - startedAt > settings.deadlineMs) break;
      await deps.clock.sleep(delay);
      // every attempt is a request to the provider, so every attempt needs a token
      if (limit && !(await deps.rateLimits.tryConsume(bucketKey, limit)).allowed) break;
    }

    if (result.kind === "response" && !isFailureStatus(result.status)) {
      if (breaker) await deps.circuits.recordSuccess(host);
      const response = toResponse(result);
      return completeWith(response, attempts);
    }

    // The provider is unhealthy: count it for the circuit breaker. An answer below 500 (a 4xx,
    // a 429) means it is alive; that must also end a probe, or the circuit stays half open.
    const countsAsFailure = result.kind !== "response" || result.status >= 500;
    if (breaker && countsAsFailure) {
      const { opened } = await deps.circuits.recordFailure(host, breaker);
      if (opened) await emit({ type: "CircuitOpened", key: host });
    } else if (breaker) {
      await deps.circuits.recordSuccess(host);
    }

    // Still unknown: the write may have happened and nothing could tell (no reconcile template,
    // or the check failed). The idempotency key stays held on purpose: releasing it would
    // invite a duplicate.
    if (isWrite(call.method) && result.kind !== "response" && !provedNotDone) {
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
        attempts,
      );
    }

    // A clear failure: nothing was done, so free the key and tell the agent.
    await release();
    const errorClass: ErrorClass =
      result.kind === "response" ? classify(result.status) : "retryable";
    // A 401 that got here is final: a gateway that signs with a token has already refreshed it
    // once and retried (see withRouteAuth). Another try would fail the same way, so it is not
    // repeated; a person has to fix the key.
    const keyRejected = result.kind === "response" && result.status === 401;
    const message = keyRejected
      ? `provider answered 401: the key of route ${route.id} was rejected`
      : describeFailure(result);
    if (keyRejected) await emit({ type: "KeyInvalid", routeId: route.id });
    await emit({ type: "HttpCallFailed", taskId: call.taskId, routeId: route.id, message });
    return finish(
      "upstream",
      {
        kind: "failed",
        errorClass,
        ...(result.kind === "response" ? { status: result.status } : {}),
        message,
      },
      attempts,
    );

    // 8. complete: remember the answer for duplicates, audit, return.
    async function completeWith(response: HttpResponse, tries: number): Promise<CallOutcome> {
      if (key !== undefined) await deps.idempotency.complete(key, response);
      return finish("complete", { kind: "response", replayed: false, ...response }, tries);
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

/** The check is a GET: it must not carry the body's headers. */
function withoutBodyHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !["content-type", "content-length"].includes(name.toLowerCase()),
    ),
  );
}
