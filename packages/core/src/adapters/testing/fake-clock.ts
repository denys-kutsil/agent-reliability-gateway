import type { Clock } from "../../ports.js";

/** Lets pending promise callbacks run between steps of `advance`. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/**
 * A clock the test moves by hand. `sleep` never waits for real time: it finishes when the test
 * calls `advance`. So "retry after 30 seconds" costs a millisecond in a test.
 */
export class FakeClock implements Clock {
  #now: number;
  #sleepers: { wakeAt: number; resolve: () => void }[] = [];

  constructor(startMs = 0) {
    this.#now = startMs;
  }

  now(): number {
    return this.#now;
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.#sleepers.push({ wakeAt: this.#now + Math.max(0, ms), resolve });
    });
  }

  /** How many `sleep` calls are waiting. A test can assert on it. */
  get pendingSleeps(): number {
    return this.#sleepers.length;
  }

  /** Moves time forward and wakes every sleeper that is due, earliest first. */
  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      const due = this.#sleepers.filter((s) => s.wakeAt <= target);
      const next = due.sort((a, b) => a.wakeAt - b.wakeAt)[0];
      if (next === undefined) break;
      this.#sleepers = this.#sleepers.filter((s) => s !== next);
      this.#now = Math.max(this.#now, next.wakeAt);
      next.resolve();
      await flush();
    }
    this.#now = target;
    await flush();
  }
}
