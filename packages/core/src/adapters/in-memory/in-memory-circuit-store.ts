import type { CircuitDecision, CircuitStore, Clock } from "../../ports.js";
import type { CircuitBreakerConfig } from "../../types.js";

interface State {
  mode: "closed" | "open" | "half_open";
  failureTimes: number[];
  openedAt: number;
  probeStartedAt: number;
}

/**
 * CLOSED, then OPEN after N failures inside a window. After the cooldown exactly one caller is
 * let through as the probe (HALF_OPEN); its result closes or re-opens the circuit.
 * If the probe caller never reports back, another probe is allowed after one more cooldown.
 */
export class InMemoryCircuitStore implements CircuitStore {
  readonly #states = new Map<string, State>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  #state(key: string): State {
    let state = this.#states.get(key);
    if (state === undefined) {
      state = { mode: "closed", failureTimes: [], openedAt: 0, probeStartedAt: 0 };
      this.#states.set(key, state);
    }
    return state;
  }

  check(key: string, config: CircuitBreakerConfig): Promise<CircuitDecision> {
    const state = this.#state(key);
    const now = this.#clock.now();

    if (state.mode === "closed") return Promise.resolve({ allowed: true, probe: false });

    if (state.mode === "open") {
      const elapsed = now - state.openedAt;
      if (elapsed < config.cooldownMs) {
        return Promise.resolve({ allowed: false, retryAfterMs: config.cooldownMs - elapsed });
      }
      state.mode = "half_open";
      state.probeStartedAt = now;
      return Promise.resolve({ allowed: true, probe: true });
    }

    // half_open: a probe is already out. Refuse, unless it has been silent for a whole cooldown.
    if (now - state.probeStartedAt >= config.cooldownMs) {
      state.probeStartedAt = now;
      return Promise.resolve({ allowed: true, probe: true });
    }
    return Promise.resolve({ allowed: false, retryAfterMs: config.cooldownMs });
  }

  recordSuccess(key: string): Promise<void> {
    const state = this.#state(key);
    if (state.mode === "half_open") {
      state.mode = "closed";
      state.failureTimes = [];
    }
    return Promise.resolve();
  }

  recordFailure(key: string, config: CircuitBreakerConfig): Promise<{ opened: boolean }> {
    const state = this.#state(key);
    const now = this.#clock.now();

    if (state.mode === "half_open") {
      state.mode = "open";
      state.openedAt = now;
      return Promise.resolve({ opened: true });
    }
    if (state.mode === "open") return Promise.resolve({ opened: false });

    state.failureTimes = [...state.failureTimes, now].filter((t) => now - t <= config.windowMs);
    if (state.failureTimes.length >= config.failureThreshold) {
      state.mode = "open";
      state.openedAt = now;
      state.failureTimes = [];
      return Promise.resolve({ opened: true });
    }
    return Promise.resolve({ opened: false });
  }
}
