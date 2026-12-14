import type { CircuitDecision } from "../ports.js";
import type { CircuitBreakerConfig } from "../types.js";

/**
 * The circuit breaker as pure functions: state in, new state out, no storage and no clock.
 * Every `CircuitStore` (memory, DynamoDB) keeps the state its own way and runs these, so the
 * rules live in one place and the adapters cannot drift apart.
 */
export interface CircuitState {
  mode: "closed" | "open" | "half_open";
  /** Failures inside the window, only while closed. */
  failureTimes: number[];
  openedAt: number;
  probeStartedAt: number;
}

export const CLOSED_CIRCUIT: CircuitState = {
  mode: "closed",
  failureTimes: [],
  openedAt: 0,
  probeStartedAt: 0,
};

/**
 * May a call go through? After the cooldown the caller that applies this result is the probe.
 * `state` changes only when a probe is handed out; a store must persist it with a conditional
 * write, and only the caller whose write won may act on `probe: true`.
 */
export function decide(
  state: CircuitState,
  now: number,
  config: CircuitBreakerConfig,
): { state: CircuitState; decision: CircuitDecision } {
  if (state.mode === "closed") return { state, decision: { allowed: true, probe: false } };

  if (state.mode === "open") {
    const elapsed = now - state.openedAt;
    if (elapsed < config.cooldownMs) {
      return { state, decision: { allowed: false, retryAfterMs: config.cooldownMs - elapsed } };
    }
    return {
      state: { ...state, mode: "half_open", probeStartedAt: now },
      decision: { allowed: true, probe: true },
    };
  }

  // half_open: a probe is already out. Refuse, unless it has been silent for a whole cooldown.
  if (now - state.probeStartedAt >= config.cooldownMs) {
    return {
      state: { ...state, probeStartedAt: now },
      decision: { allowed: true, probe: true },
    };
  }
  return { state, decision: { allowed: false, retryAfterMs: config.cooldownMs } };
}

/** A success ends a probe and closes the circuit; while closed it changes nothing. */
export function afterSuccess(state: CircuitState): CircuitState {
  return state.mode === "half_open" ? CLOSED_CIRCUIT : state;
}

/** `opened` is true when this failure is the one that opened the circuit. */
export function afterFailure(
  state: CircuitState,
  now: number,
  config: CircuitBreakerConfig,
): { state: CircuitState; opened: boolean } {
  if (state.mode === "half_open") {
    return { state: { ...state, mode: "open", openedAt: now }, opened: true };
  }
  if (state.mode === "open") return { state, opened: false };

  const failureTimes = [...state.failureTimes, now].filter((t) => now - t <= config.windowMs);
  if (failureTimes.length >= config.failureThreshold) {
    return { state: { ...state, mode: "open", openedAt: now, failureTimes: [] }, opened: true };
  }
  return { state: { ...state, failureTimes }, opened: false };
}
