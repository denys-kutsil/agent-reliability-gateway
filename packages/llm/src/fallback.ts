import type { CircuitBreakerConfig, CircuitStore, Clock } from "@arg/core";
import type { FallbackMetrics } from "./fallback-metrics.js";
import { FALLBACK_POLICY } from "./fallback-policy.js";
import {
  LlmError,
  type ChatRequest,
  type ChatResponse,
  type LlmAuditEntry,
  type LlmAuditSink,
  type LlmClient,
  type LlmErrorKind,
} from "./types.js";

export interface ChainProvider {
  /** Names the provider in the circuit key, the audit and the metrics, e.g. "gemini". */
  name: string;
  client: LlmClient;
}

export interface FallbackLlmClientConfig {
  /** In order of preference: the first one that can answer does. */
  providers: readonly ChainProvider[];
  /** The core's circuit breaker store; keys are `llm:<name>`, apart from the gateway's hosts. */
  circuits: CircuitStore;
  circuitBreaker: CircuitBreakerConfig;
  /** Gets a line for each provider skipped by its circuit. Calls are audited by the clients. */
  audit: LlmAuditSink;
  clock: Clock;
  metrics?: FallbackMetrics;
}

/** What happened at one provider of the chain. */
export interface ChainAttempt {
  provider: string;
  outcome: LlmErrorKind | "circuit_open";
  status?: number;
  message: string;
}

/** No provider of the chain answered. `attempts` says, in order, what each one did. */
export class LlmChainError extends LlmError {
  constructor(readonly attempts: readonly ChainAttempt[]) {
    super(
      "unavailable",
      `no provider answered: ${attempts.map((a) => `${a.provider} ${a.outcome}`).join(", ")}`,
    );
    this.name = "LlmChainError";
  }
}

export const circuitKeyOf = (provider: string): string => `llm:${provider}`;

type Step =
  | { kind: "answer"; response: ChatResponse }
  | { kind: "next"; attempt: ChainAttempt }
  | { kind: "stop"; error: LlmError };

/**
 * Asks the providers in order and returns the first answer (ARG-31, ADR-018). It is an
 * `LlmClient` itself, so the agent does not know there is more than one model behind it.
 * `FALLBACK_POLICY` decides, per kind of failure, whether to go on and whether the provider
 * counts as down for its circuit breaker. A provider whose circuit is open is skipped at once,
 * so a dead provider costs no timeout.
 */
export class FallbackLlmClient implements LlmClient {
  readonly #config: FallbackLlmClientConfig;

  constructor(config: FallbackLlmClientConfig) {
    if (config.providers.length === 0) {
      throw new Error("a fallback chain needs at least one provider");
    }
    const names = config.providers.map((p) => p.name);
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    // Two entries with one name would share a circuit and mix up the metrics.
    if (twice !== undefined) throw new Error(`provider "${twice}" is in the chain twice`);
    this.#config = config;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const { metrics } = this.#config;
    metrics?.request();
    try {
      return await this.#firstAnswer(request);
    } catch (error) {
      metrics?.failed();
      throw error;
    }
  }

  async #firstAnswer(request: ChatRequest): Promise<ChatResponse> {
    const attempts: ChainAttempt[] = [];
    for (const [index, provider] of this.#config.providers.entries()) {
      const step = await this.#ask(provider, request);
      if (step.kind === "answer") {
        this.#config.metrics?.answered(provider.name, index > 0);
        return step.response;
      }
      if (step.kind === "stop") throw step.error;
      attempts.push(step.attempt);
    }
    throw new LlmChainError(attempts);
  }

  async #ask(provider: ChainProvider, request: ChatRequest): Promise<Step> {
    const { circuits, circuitBreaker, metrics } = this.#config;
    const key = circuitKeyOf(provider.name);

    const decision = await circuits.check(key, circuitBreaker);
    if (!decision.allowed) {
      metrics?.skipped(provider.name);
      await this.#audit({
        at: this.#config.clock.now(),
        taskId: request.taskId,
        provider: provider.name,
        outcome: "circuit_open",
        latencyMs: 0,
      });
      const message = `circuit open, next probe in ${String(decision.retryAfterMs)} ms`;
      return {
        kind: "next",
        attempt: { provider: provider.name, outcome: "circuit_open", message },
      };
    }

    let response: ChatResponse;
    try {
      response = await provider.client.chat(request);
    } catch (error) {
      // Not an LlmError means a bug in our code, not a provider failure: no fallback may hide it.
      // A probe claimed above simply expires after the cooldown.
      if (!(error instanceof LlmError)) throw error;
      return this.#afterFailure(provider, error);
    }
    await circuits.recordSuccess(key);
    return { kind: "answer", response };
  }

  async #afterFailure(provider: ChainProvider, error: LlmError): Promise<Step> {
    const { circuits, circuitBreaker, metrics } = this.#config;
    const key = circuitKeyOf(provider.name);
    const rule = FALLBACK_POLICY[error.kind];
    // Either way the circuit must hear back, or a probe would keep it half open.
    if (rule.providerDown) await circuits.recordFailure(key, circuitBreaker);
    else await circuits.recordSuccess(key);
    metrics?.providerFailed(provider.name);

    if (!rule.tryNext) return { kind: "stop", error };
    return {
      kind: "next",
      attempt: {
        provider: provider.name,
        outcome: error.kind,
        ...(error.status === undefined ? {} : { status: error.status }),
        message: error.message,
      },
    };
  }

  /** As in the adapter: a failing audit sink must not turn an answer into an error. */
  async #audit(entry: LlmAuditEntry): Promise<void> {
    try {
      await this.#config.audit.record(entry);
    } catch {
      // The call result matters more than its audit line.
    }
  }
}
