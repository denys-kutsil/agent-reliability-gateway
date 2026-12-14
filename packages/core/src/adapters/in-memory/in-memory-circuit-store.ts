import type { CircuitDecision, CircuitStore, Clock } from "../../ports.js";
import type { CircuitBreakerConfig } from "../../types.js";
import {
  afterFailure,
  afterSuccess,
  CLOSED_CIRCUIT,
  decide,
  type CircuitState,
} from "../../pipeline/circuit-state.js";

/**
 * Circuit breaker state in a Map; the rules are in `pipeline/circuit-state.ts`. Each method runs
 * without an `await` in the middle, so parallel callers cannot interleave inside one decision:
 * that is what makes exactly one of them the probe.
 */
export class InMemoryCircuitStore implements CircuitStore {
  readonly #states = new Map<string, CircuitState>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  check(key: string, config: CircuitBreakerConfig): Promise<CircuitDecision> {
    const { state, decision } = decide(this.#get(key), this.#clock.now(), config);
    this.#states.set(key, state);
    return Promise.resolve(decision);
  }

  recordSuccess(key: string): Promise<void> {
    this.#states.set(key, afterSuccess(this.#get(key)));
    return Promise.resolve();
  }

  recordFailure(key: string, config: CircuitBreakerConfig): Promise<{ opened: boolean }> {
    const { state, opened } = afterFailure(this.#get(key), this.#clock.now(), config);
    this.#states.set(key, state);
    return Promise.resolve({ opened });
  }

  #get(key: string): CircuitState {
    return this.#states.get(key) ?? CLOSED_CIRCUIT;
  }
}
