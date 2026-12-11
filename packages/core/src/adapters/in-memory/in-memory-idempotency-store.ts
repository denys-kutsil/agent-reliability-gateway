import type { Clock, IdempotencyStart, IdempotencyStore } from "../../ports.js";
import type { HttpResponse } from "../../types.js";

type Entry =
  { status: "IN_PROGRESS"; leaseUntil: number } | { status: "COMPLETED"; response: HttpResponse };

/** Same rules as the DynamoDB design: an expired lease can be taken over, a finished key replays. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  readonly #entries = new Map<string, Entry>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  begin(key: string, leaseMs: number): Promise<IdempotencyStart> {
    const now = this.#clock.now();
    const entry = this.#entries.get(key);
    if (entry?.status === "COMPLETED") {
      return Promise.resolve({ state: "completed", response: entry.response });
    }
    // Nothing yet, or the owner's lease ran out (it probably crashed): take the key.
    if (entry === undefined || entry.leaseUntil < now) {
      this.#entries.set(key, { status: "IN_PROGRESS", leaseUntil: now + leaseMs });
      return Promise.resolve({ state: "acquired" });
    }
    return Promise.resolve({ state: "in_progress" });
  }

  complete(key: string, response: HttpResponse): Promise<void> {
    this.#entries.set(key, { status: "COMPLETED", response });
    return Promise.resolve();
  }

  release(key: string): Promise<void> {
    // Only a key that is still running can be released; a finished one stays finished.
    if (this.#entries.get(key)?.status === "IN_PROGRESS") this.#entries.delete(key);
    return Promise.resolve();
  }
}
