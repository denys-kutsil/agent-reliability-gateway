import { setTimeout as sleep } from "node:timers/promises";
import type { Clock } from "../ports.js";

/** The real clock. Tests use `FakeClock` instead. */
export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => sleep(ms),
};
