import { setTimeout as sleep } from "node:timers/promises";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  afterFailure,
  afterSuccess,
  CLOSED_CIRCUIT,
  decideCircuit,
  type CircuitBreakerConfig,
  type CircuitDecision,
  type CircuitState,
  type CircuitStore,
  type Clock,
} from "@arg/core";

/** A circuit nobody touched for this long is forgotten (DynamoDB TTL, attribute `expiresAt`). */
const TTL_SECONDS = 24 * 60 * 60;

/** How often a call re-reads and retries after losing a race, before it gives up. */
const MAX_ATTEMPTS = 10;

interface Stored {
  state: CircuitState;
  /** Absent: the item does not exist yet. */
  version: number | undefined;
}

/**
 * Circuit breaker in the `arg_circuits` table, one item per provider: `pk = circuit#<key>`.
 * The item holds the fields of `CircuitState` plus `version` and `expiresAt` (epoch seconds).
 * The rules themselves are the pure functions of `@arg/core`; this class only stores the state.
 *
 * Every change is a read, a pure step, and a write that succeeds only if nobody wrote in between
 * (`version = :previous`). That is also the single probe claim: after the cooldown, N parallel
 * callers all compute "I am the probe" and try to write `half_open`. One write wins and gets
 * `probe: true`. The others fail the condition, re-read, see a fresh probe and are refused.
 * `version` and not a timestamp is the condition because two writers in one millisecond would
 * both pass a timestamp check.
 */
export class DynamoCircuitStore implements CircuitStore {
  readonly #doc: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #clock: Clock;
  readonly #random: () => number;
  readonly #pause: (ms: number) => Promise<void>;

  constructor(
    doc: DynamoDBDocumentClient,
    table: string,
    clock: Clock,
    options: { random?: () => number; pause?: (ms: number) => Promise<void> } = {},
  ) {
    this.#doc = doc;
    this.#table = table;
    this.#clock = clock;
    this.#random = options.random ?? Math.random;
    // Real time on purpose: with a FakeClock a sleep would wait for a test to advance it.
    this.#pause = options.pause ?? ((ms) => sleep(ms));
  }

  async check(key: string, config: CircuitBreakerConfig): Promise<CircuitDecision> {
    const result = await this.#update(key, (state, now) => {
      const { state: next, decision } = decideCircuit(state, now, config);
      return { next, result: decision };
    });
    // Too much contention: refuse. Letting a call through unchecked could mean a second probe.
    return result ?? { allowed: false, retryAfterMs: config.cooldownMs };
  }

  async recordSuccess(key: string): Promise<void> {
    // If this gives up, a probe stays half open; the next caller probes again after one cooldown.
    await this.#update(key, (state) => ({ next: afterSuccess(state), result: undefined }));
  }

  async recordFailure(key: string, config: CircuitBreakerConfig): Promise<{ opened: boolean }> {
    // If this gives up, one failure is not counted; the next one is.
    const result = await this.#update(key, (state, now) => {
      const { state: next, opened } = afterFailure(state, now, config);
      return { next, result: { opened } };
    });
    return result ?? { opened: false };
  }

  /**
   * Runs `step` on the stored state and writes the new state if it changed. Returns what `step`
   * returned for the write that succeeded, or undefined after MAX_ATTEMPTS lost races.
   */
  async #update<T>(
    key: string,
    step: (state: CircuitState, now: number) => { next: CircuitState; result: T },
  ): Promise<T | undefined> {
    const pk = `circuit#${key}`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const now = this.#clock.now();
      const { state, version } = await this.#read(pk);
      const { next, result } = step(state, now);
      // Nothing changed (the `step` functions return the same object then): nothing to write.
      if (next === state) return result;

      try {
        await this.#doc.send(
          new PutCommand({
            TableName: this.#table,
            Item: {
              pk,
              ...next,
              version: (version ?? 0) + 1,
              expiresAt: Math.floor(now / 1000) + TTL_SECONDS,
            },
            ...(version === undefined
              ? { ConditionExpression: "attribute_not_exists(pk)" }
              : {
                  ConditionExpression: "#version = :previous",
                  ExpressionAttributeNames: { "#version": "version" },
                  ExpressionAttributeValues: { ":previous": version },
                }),
          }),
        );
        return result;
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
      }
      // Someone wrote first. A short random pause keeps the losers from colliding again.
      await this.#pause(Math.floor(this.#random() * 5 * (attempt + 1)));
    }
    return undefined;
  }

  async #read(pk: string): Promise<Stored> {
    const { Item: item } = await this.#doc.send(
      new GetCommand({ TableName: this.#table, Key: { pk }, ConsistentRead: true }),
    );
    if (item === undefined) return { state: CLOSED_CIRCUIT, version: undefined };

    const mode = item["mode"];
    const failureTimes: unknown = item["failureTimes"];
    if (
      (mode !== "closed" && mode !== "open" && mode !== "half_open") ||
      typeof item["openedAt"] !== "number" ||
      typeof item["probeStartedAt"] !== "number" ||
      typeof item["version"] !== "number" ||
      !Array.isArray(failureTimes)
    ) {
      // Fail closed: an item we cannot read is a bug or a foreign write, not a closed circuit.
      throw new Error(`Circuit item ${pk} in ${this.#table} is malformed`);
    }
    return {
      state: {
        mode,
        failureTimes: failureTimes.filter((t): t is number => typeof t === "number"),
        openedAt: item["openedAt"],
        probeStartedAt: item["probeStartedAt"],
      },
      version: item["version"],
    };
  }
}
