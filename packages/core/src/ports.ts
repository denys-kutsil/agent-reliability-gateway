import type {
  CallOutcome,
  CircuitBreakerConfig,
  HttpCall,
  HttpResponse,
  PipelineStep,
  RateLimitConfig,
  Route,
  UpstreamRequest,
  UpstreamResult,
} from "./types.js";

/**
 * Ports: what the core needs from the outside world, as interfaces.
 * The core depends on these, never on DynamoDB, SQS, S3 or the clock of the machine.
 * Adapters (in memory for tests, DynamoDB in AWS) plug in from outside.
 */

/** Time. Tests use a FakeClock they move by hand, so "after 30 seconds" takes no real time. */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Finds the route rule for a call. May cache (routes change rarely). */
export interface RouteTable {
  find(call: HttpCall): Promise<Route | undefined>;
}

/** The real provider. The only place where the network is touched. */
export interface Upstream {
  send(request: UpstreamRequest): Promise<UpstreamResult>;
}

// --- Idempotency ----------------------------------------------------------------------------

export type IdempotencyStart =
  /** First time (or an earlier attempt's lease expired): go and call the provider. */
  | { state: "acquired" }
  /** Another call with the same key is running right now: do not call the provider again. */
  | { state: "in_progress" }
  /** The same action already finished: return this answer, do not call the provider. */
  | { state: "completed"; response: HttpResponse };

/** Remembers which actions were already done, so a repeated action is not executed twice. */
export interface IdempotencyStore {
  /** Atomic: of N parallel calls with the same key exactly one gets "acquired". */
  begin(key: string, leaseMs: number): Promise<IdempotencyStart>;
  /** The action finished: store the answer for later duplicates. */
  complete(key: string, response: HttpResponse): Promise<void>;
  /** The attempt failed and nothing was done: free the key so a retry can run. */
  release(key: string): Promise<void>;
}

// --- Rate limit, circuit breaker, budget -----------------------------------------------------

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

/** What the provider's answer says about its limits (see ARG-61 and ADR-016). */
export type RateSignal =
  /** A success. `remaining` and `resetMs` come from the rate-limit headers, when it sent any. */
  | { kind: "ok"; remaining?: number; resetMs?: number; ratePerSecond?: number }
  /** A 429. `retryAfterMs` is the provider's own `Retry-After`. */
  | { kind: "rate_limited"; retryAfterMs?: number };

/** What the gateway learned about one bucket; shown in `gateway://status`. */
export interface LearnedRate {
  key: string;
  /** The rate the bucket refills at now, requests per second. */
  currentPerSecond: number;
  /** The highest rate it may climb back to: the configured limit, or lower if headers said so. */
  ceilingPerSecond: number;
  /** How many 429s were seen. */
  rateLimited: number;
  /** Set after a 429: at what rate the 429s started and what the gateway suggests. */
  hint?: { observedPerSecond: number; suggestedPerSecond: number };
}

export interface RateLimitStore {
  /** Takes one token from the route's bucket if there is one. */
  tryConsume(routeId: string, limit: RateLimitConfig): Promise<RateLimitDecision>;
  /**
   * Tells the bucket what the provider answered, so it can slow down after a 429 and speed up
   * again slowly (AIMD). Optional: a store that cannot learn keeps the configured rate.
   */
  observe?(key: string, limit: RateLimitConfig, signal: RateSignal): Promise<void>;
  /** What was learned so far, for the operator. Optional like `observe`. */
  learned?(): LearnedRate[];
}

export type CircuitDecision =
  { allowed: true; probe: boolean } | { allowed: false; retryAfterMs: number };

export interface CircuitStore {
  /**
   * Asks whether a call may go to this provider. Open: no. After the cooldown exactly one
   * caller gets `probe: true`; everyone else is still refused until the probe finishes.
   */
  check(key: string, config: CircuitBreakerConfig): Promise<CircuitDecision>;
  recordSuccess(key: string): Promise<void>;
  /** Tells whether this failure opened the circuit, so the caller can raise an alert. */
  recordFailure(key: string, config: CircuitBreakerConfig): Promise<{ opened: boolean }>;
}

export interface BudgetLimits {
  maxCalls: number;
  maxCostUsd: number;
}

export type BudgetDecision =
  | { allowed: true; callsLeft: number }
  // `calls` and `costUsd` are what the task has used so far, for a message the agent can act on.
  | { allowed: false; exceeded: "calls" | "cost"; calls: number; costUsd: number };

export interface BudgetStore {
  /**
   * Counts one more call for the task, unless that would pass `maxCalls` or the task has already
   * spent `maxCostUsd`. Atomic: parallel callers never get past the limit together.
   */
  consume(taskId: string, limits: BudgetLimits): Promise<BudgetDecision>;
  /** Adds money spent for the task (an LLM call). The next `consume` refuses once it hits the limit. */
  addCost(taskId: string, costUsd: number): Promise<void>;
}

// --- Async jobs ------------------------------------------------------------------------------

export type JobStatus = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED";

/** One async call. `call` is what the agent sent (no keys: the gateway adds those at the end). */
export interface Job {
  jobId: string;
  taskId: string;
  call: HttpCall;
  status: JobStatus;
  /** Set when the job is COMPLETED or FAILED. */
  result?: CallOutcome;
  createdAt: number;
}

export type JobClaim =
  /** The caller owns the job until `leaseMs` pass and may run it. */
  | { state: "claimed"; job: Job }
  /** Another worker holds a live lease. Do not run it; try again after the lease. */
  | { state: "busy" }
  /** Already COMPLETED or FAILED: nothing to run (a second delivery of the same message). */
  | { state: "finished"; job: Job }
  | { state: "missing" };

export interface JobStore {
  /** Atomic: of N parallel creates with one id exactly one wins; the others get the stored job. */
  create(job: Job): Promise<{ created: true } | { created: false; job: Job }>;
  get(jobId: string): Promise<Job | undefined>;
  /** Atomic: QUEUED, or RUNNING with an expired lease, becomes RUNNING for one caller only. */
  claim(jobId: string, leaseMs: number): Promise<JobClaim>;
  /** Stores the final result. A job that is already final is left as it is. */
  finish(jobId: string, status: "COMPLETED" | "FAILED", result: CallOutcome): Promise<void>;
}

/** What travels through the queue: only the id; the call itself is in the job store. */
export interface JobMessage {
  jobId: string;
}

export interface Queue {
  /** At-least-once: the same message can reach a worker more than once. */
  send(message: JobMessage): Promise<void>;
}

// --- Audit and events ------------------------------------------------------------------------

/** One line of audit per call, including calls that were stopped early. No keys, no bodies. */
export interface AuditEntry {
  at: number;
  taskId: string;
  routeId?: string;
  method: string;
  host: string;
  /** The step the call ended at ("complete" if it went all the way). */
  endedAt: PipelineStep;
  outcome: CallOutcome["kind"];
  status?: number;
  attempts: number;
  latencyMs: number;
  /** The write timed out and the reconcile check proved it happened, so it was not repeated. */
  reconciled?: true;
}

export interface AuditSink {
  record(entry: AuditEntry): Promise<void>;
}

/** Things worth reacting to (an alert, a metric). Fire and forget: must not break the call. */
export type GatewayEvent =
  | { type: "CircuitOpened"; key: string }
  | { type: "BudgetExceeded"; taskId: string }
  /** The provider rejected the route's key (a 401 after any token refresh). Needs a human. */
  | { type: "KeyInvalid"; routeId: string }
  | { type: "HttpCallFailed"; taskId: string; routeId?: string; message: string };

export interface EventBus {
  publish(event: GatewayEvent): Promise<void>;
}
