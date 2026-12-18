/**
 * Core types: what the gateway knows about a call, a route and a result.
 * Nothing here depends on AWS, databases or HTTP frameworks.
 */

export const HTTP_METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** A call the agent wants to make. The agent never holds API keys; the gateway adds them. */
export interface HttpCall {
  method: HttpMethod;
  /** Absolute URL, e.g. "https://calendar.example.com/events". */
  url: string;
  headers: Record<string, string>;
  /** Raw request body. A string, so the idempotency key hashes exactly what is sent. */
  body?: string;
  /** Groups the calls of one agent task (from the MCP call's `_meta`). Scopes idempotency and budget. */
  taskId: string;
}

/** Safe methods do not change anything at the provider, so repeating them is harmless. */
const SAFE_METHODS: ReadonlySet<HttpMethod> = new Set(["GET", "HEAD", "OPTIONS"]);

/** A write changes something at the provider: the calls idempotency and reconcile exist for. */
export const isWrite = (method: HttpMethod): boolean => !SAFE_METHODS.has(method);

// ---------------------------------------------------------------------------------------------
// Routes: the only way to connect a new API. No gateway code ever mentions a specific provider.

/** Which calls a route applies to. */
export interface RouteMatch {
  host: string;
  /** Omitted means any method. */
  method?: HttpMethod;
  /** Exact path, or a prefix ending in `*` (e.g. "/events/*"). */
  path: string;
}

/**
 * How the gateway signs calls to an API. The agent never holds the key; the gateway adds it after
 * the pipeline. Config holds only `secretRef` (e.g. "env:CALENDAR_KEY" or "ssm:/arg/key"), never a
 * value. Every scheme has one, so one check can find every unreadable secret at startup.
 *
 * - no `scheme` (or "header"): the secret as the value of `header`, e.g. `X-Api-Key: <secret>`
 * - `bearer`: `Authorization: Bearer <secret>`
 * - `basic`: `Authorization: Basic base64(username:<secret>)`
 * - `query`: the secret as the query parameter `param`
 * - `oauth2`: client credentials. The secret is the client secret; the gateway fetches a token
 *   from `tokenUrl`, caches it until it expires and sends it as a bearer token.
 */
export type RouteAuth =
  | { scheme?: "header"; header: string; secretRef: string }
  | { scheme: "bearer"; secretRef: string }
  | { scheme: "basic"; username: string; secretRef: string }
  | { scheme: "query"; param: string; secretRef: string }
  | { scheme: "oauth2"; tokenUrl: string; clientId: string; scope?: string; secretRef: string };

export type AuthScheme = NonNullable<RouteAuth["scheme"]>;

/** The scheme of a rule; a rule written before schemes existed is a plain header. */
export const authSchemeOf = (auth: RouteAuth): AuthScheme => auth.scheme ?? "header";

/** Token bucket: `capacity` requests at once, refilled at `refillPerSecond`. */
export interface RateLimitConfig {
  capacity: number;
  refillPerSecond: number;
}

/** Opens after `failureThreshold` failures within `windowMs`; one probe after `cooldownMs`. */
export interface CircuitBreakerConfig {
  failureThreshold: number;
  windowMs: number;
  cooldownMs: number;
}

export interface RoutePolicy {
  /**
   * Idempotency for write calls. `keyFrom` lists body fields that define "the same action"
   * (e.g. ["clientRef"]). Without it the key covers the whole canonical call.
   */
  idempotency?: {
    keyFrom?: string[];
    /**
     * The provider deduplicates by this request header (e.g. "Idempotency-Key"). The gateway sends
     * its key there, so after a write timeout the same request can be repeated: the provider
     * drops the duplicate itself.
     */
    header?: string;
  };
  retry?: { maxAttempts: number; baseDelayMs: number; capDelayMs: number };
  rateLimit?: RateLimitConfig;
  circuitBreaker?: CircuitBreakerConfig;
  /**
   * After a write timed out, a GET that tells whether it happened, e.g.
   * "/events?clientRef={body.clientRef}". Without it the result is "unknown", never a blind retry.
   */
  reconcile?: {
    path: string;
    /** Where the list of found records is in the answer. Default "items"; a bare list also works. */
    itemsField?: string;
  };
}

export interface Route {
  id: string;
  match: RouteMatch;
  /**
   * `async` for slow endpoints: the gateway answers at once with a job id, a worker makes the call
   * later, and the agent reads the result with `get_job_result`. Default `sync`.
   */
  mode?: "sync" | "async";
  auth?: RouteAuth;
  policy: RoutePolicy;
}

// ---------------------------------------------------------------------------------------------
// What the provider answered (the Upstream port returns this).

export interface UpstreamRequest {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

/** A stored or returned provider response. */
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Result of one attempt at the provider. Failures are values, not exceptions, so the
 * pipeline must handle every case.
 *
 * `timeout` is the dangerous one for writes: the provider may or may not have done the work.
 */
export type UpstreamResult =
  | ({ kind: "response" } & HttpResponse)
  | { kind: "timeout" }
  | { kind: "network_error"; message: string };

/**
 * How an attempt that did not succeed should be treated:
 * - `retryable`: safe to repeat (429, 503, a read that timed out)
 * - `ambiguous`: a write timed out; it may have happened, so reconcile, never repeat blindly
 * - `unauthorized`: 401, one token refresh and one retry at most
 * - `permanent`: do not repeat (validation 4xx, unknown path)
 */
export type ErrorClass = "retryable" | "ambiguous" | "unauthorized" | "permanent";

// ---------------------------------------------------------------------------------------------
// The pipeline: fixed order, an early exit is a result too.

/** The steps of one call, in the fixed order. Do not reorder (see CLAUDE.md). */
export const PIPELINE_STEPS = [
  "route", //       1. route rule + validation + host allowlist
  "budget", //      2. calls and cost per task
  "enqueue", //     2b. async routes only: job record + queue message, answer with a job id
  "idempotency", // 3. write calls only
  "circuit", //     4. per provider
  "rate_limit", //  5. per route
  "upstream", //    6. the call, with timeout and retry
  "reconcile", //   7. after a write timeout
  "complete", //    8. release/complete, audit, metrics, event
] as const;

export type PipelineStep = (typeof PIPELINE_STEPS)[number];

/** Why a call was stopped before reaching the provider. */
export type DenyReason =
  | "no_route"
  | "host_not_allowed"
  | "invalid_arguments"
  | "budget_exceeded"
  | "circuit_open"
  | "rate_limited";

/** What the agent gets back. Every call ends in exactly one of these. */
export type CallOutcome =
  /** The provider answered, or an earlier answer for the same action was replayed. */
  | ({ kind: "response"; replayed: boolean } & HttpResponse)
  /** Stopped by the gateway; the provider was not called. `hint` helps the agent fix the call. */
  | { kind: "denied"; reason: DenyReason; message: string; hint?: string }
  /** An async route: the call is queued. Read the answer later with the job id. */
  | { kind: "queued"; jobId: string }
  /** A parallel call with the same idempotency key is still running. */
  | { kind: "in_progress" }
  /** A write timed out and there is no way to check whether it happened. */
  | { kind: "unknown"; message: string }
  /** The provider failed and retries are used up (or the failure is not retryable). */
  | { kind: "failed"; errorClass: ErrorClass; status?: number; message: string };
