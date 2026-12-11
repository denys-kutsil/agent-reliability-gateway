import { setTimeout as sleep } from "node:timers/promises";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { Clock, RateLimitConfig, RateLimitDecision, RateLimitStore } from "@arg/core";

/** An idle bucket is forgotten after this long (DynamoDB TTL, attribute `expiresAt`). */
const TTL_SECONDS = 24 * 60 * 60;

/** How often a call re-reads and retries after losing a race, before it gives up. */
const MAX_ATTEMPTS = 10;

/**
 * Token bucket in the `arg_rate_limits` table, one item per route: `pk = route#<routeId>`.
 *
 *   tokens      how many tokens the bucket held at `updatedAt` (fractions allowed)
 *   updatedAt   ms; the refill since then is computed on read, nothing refills in the background
 *   version     counts writes; this is what the optimistic lock checks (see below)
 *   expiresAt   epoch seconds, the table's TTL attribute
 *
 * Optimistic locking: read the item, compute the new token count, write it back only if nobody
 * wrote in between (`version = :previous`). If someone did, the write fails, we re-read and try
 * again. No locks are held, and the limit holds however many Lambda instances run at once.
 *
 * Why `version` and not `updatedAt` as the condition: two writers in the same millisecond would
 * both see the same `updatedAt`, both write the same value, and both pass the check.
 */
export class DynamoRateLimitStore implements RateLimitStore {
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

  async tryConsume(routeId: string, limit: RateLimitConfig): Promise<RateLimitDecision> {
    const pk = `route#${routeId}`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const now = this.#clock.now();
      const { Item: item } = await this.#doc.send(
        new GetCommand({ TableName: this.#table, Key: { pk }, ConsistentRead: true }),
      );

      const version = typeof item?.["version"] === "number" ? item["version"] : undefined;
      const stored = typeof item?.["tokens"] === "number" ? item["tokens"] : limit.capacity;
      const updatedAt = typeof item?.["updatedAt"] === "number" ? item["updatedAt"] : now;
      // A clock that is a little behind another instance's must not take tokens away.
      const elapsedSeconds = Math.max(0, now - updatedAt) / 1000;
      const tokens = Math.min(limit.capacity, stored + elapsedSeconds * limit.refillPerSecond);

      if (tokens < 1) {
        // Nothing to write: the refill is recomputed from the stored `updatedAt` next time.
        const retryAfterMs = Math.ceil(((1 - tokens) / limit.refillPerSecond) * 1000);
        return { allowed: false, retryAfterMs };
      }

      try {
        await this.#doc.send(
          new PutCommand({
            TableName: this.#table,
            Item: {
              pk,
              tokens: tokens - 1,
              updatedAt: Math.max(now, updatedAt),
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
        return { allowed: true };
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
      }
      // Someone wrote first. A short random pause keeps the losers from colliding again.
      await this.#pause(Math.floor(this.#random() * 5 * (attempt + 1)));
    }
    // Too much contention: refuse rather than risk going over the limit.
    return { allowed: false, retryAfterMs: Math.ceil(1000 / limit.refillPerSecond) };
  }
}
