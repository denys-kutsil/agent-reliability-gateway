import type { LlmErrorKind } from "./types.js";

export interface FallbackRule {
  /** Ask the next provider in the chain. */
  tryNext: boolean;
  /**
   * The provider looks down, so it counts as a failure for its circuit breaker. When false the
   * provider did answer (even if with an error), so it is alive and a probe ends as a success.
   */
  providerDown: boolean;
}

/**
 * What the fallback chain does after each kind of failure (ADR-018). A model call changes nothing
 * in the world, so asking another provider is always safe; the question is only whether it can
 * help. `satisfies` makes a new `LlmErrorKind` a compile error until it gets a row here.
 */
export const FALLBACK_POLICY = {
  // The provider is down or broken: try the next one, and count it for the circuit.
  timeout: { tryNext: true, providerDown: true },
  network: { tryNext: true, providerDown: true },
  server: { tryNext: true, providerDown: true },
  bad_response: { tryNext: true, providerDown: true },
  // Alive, but cannot answer us now or as configured (quota, our key, our model name). Another
  // provider can; the circuit stays closed because the answer came fast.
  rate_limited: { tryNext: true, providerDown: false },
  auth: { tryNext: true, providerDown: false },
  not_found: { tryNext: true, providerDown: false },
  // The request itself is wrong: every provider would refuse it. The caller has to fix it.
  client: { tryNext: false, providerDown: false },
  // Only a nested chain throws this; treat it like a provider that is down.
  unavailable: { tryNext: true, providerDown: true },
} as const satisfies Record<LlmErrorKind, FallbackRule>;
