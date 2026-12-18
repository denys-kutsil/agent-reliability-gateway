/**
 * AIMD for a provider's rate limit, the same idea as TCP congestion control: when the provider
 * says "too fast" (a 429) cut the rate in half at once; while it keeps answering, climb back
 * in small steps. Backing off fast and recovering slowly keeps us below a limit we cannot see.
 *
 * Pure functions on a small state, so the rules are tested without a store or a clock.
 */
export interface AdaptiveRate {
  /** Where the bucket refills now, requests per second. */
  ratePerSecond: number;
  /** The top: the configured limit, or lower if the provider's headers said so. */
  ceilingPerSecond: number;
  /** Successful answers since the last change of rate. */
  successStreak: number;
}

export const AIMD = {
  /** Multiplicative decrease: a 429 keeps this share of the rate. */
  keepOnRateLimit: 0.5,
  /** Never go below this, so a burst of 429s cannot stop traffic for good. */
  floorPerSecond: 0.2,
  /** Successes needed for one step up. */
  successesPerStep: 10,
  /** Additive increase: one step adds this share of the ceiling. */
  stepOfCeiling: 0.1,
} as const;

export const startAdaptiveRate = (configuredPerSecond: number): AdaptiveRate => ({
  ratePerSecond: configuredPerSecond,
  ceilingPerSecond: configuredPerSecond,
  successStreak: 0,
});

const floorOf = (state: AdaptiveRate): number =>
  Math.min(AIMD.floorPerSecond, state.ceilingPerSecond);

/** A 429: halve the rate (not below the floor) and start counting successes again. */
export function afterRateLimited(state: AdaptiveRate): AdaptiveRate {
  return {
    ...state,
    ratePerSecond: Math.max(floorOf(state), state.ratePerSecond * AIMD.keepOnRateLimit),
    successStreak: 0,
  };
}

/** A success: after enough in a row, one small step up, never above the ceiling. */
export function afterSuccess(state: AdaptiveRate): AdaptiveRate {
  const streak = state.successStreak + 1;
  if (streak < AIMD.successesPerStep) return { ...state, successStreak: streak };
  return {
    ...state,
    ratePerSecond: Math.min(
      state.ceilingPerSecond,
      state.ratePerSecond + state.ceilingPerSecond * AIMD.stepOfCeiling,
    ),
    successStreak: 0,
  };
}

/** The provider's headers named a limit lower than ours: it becomes the new top. */
export function lowerCeiling(state: AdaptiveRate, perSecond: number): AdaptiveRate {
  if (!(perSecond > 0) || perSecond >= state.ceilingPerSecond) return state;
  return {
    ...state,
    ceilingPerSecond: perSecond,
    ratePerSecond: Math.min(state.ratePerSecond, perSecond),
  };
}
