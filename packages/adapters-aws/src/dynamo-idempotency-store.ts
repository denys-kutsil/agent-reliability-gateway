import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { Clock, HttpResponse, IdempotencyStart, IdempotencyStore } from "@arg/core";

/** How long a finished action is remembered (DynamoDB TTL, attribute `expiresAt`). */
const TTL_SECONDS = 24 * 60 * 60;

/**
 * Idempotency in the `arg_idempotency` table, keyed by a single string `pk`.
 *
 * One item per action:
 *   status      IN_PROGRESS | COMPLETED
 *   leaseUntil  ms; an IN_PROGRESS item past this time may be taken over (the process died)
 *   response    the stored answer, once COMPLETED
 *   expiresAt   epoch seconds, the table's TTL attribute (24h)
 *
 * The whole "who goes first" decision is one conditional PutItem, so it is atomic without locks.
 */
export class DynamoIdempotencyStore implements IdempotencyStore {
  readonly #doc: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #clock: Clock;

  constructor(doc: DynamoDBDocumentClient, table: string, clock: Clock) {
    this.#doc = doc;
    this.#table = table;
    this.#clock = clock;
  }

  async begin(key: string, leaseMs: number): Promise<IdempotencyStart> {
    // The loop only repeats if the item vanishes between our failed write and the read.
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = this.#clock.now();
      try {
        await this.#doc.send(
          new PutCommand({
            TableName: this.#table,
            Item: {
              pk: key,
              status: "IN_PROGRESS",
              leaseUntil: now + leaseMs,
              expiresAt: Math.floor(now / 1000) + TTL_SECONDS,
            },
            ConditionExpression:
              "attribute_not_exists(pk) OR (#status = :inProgress AND leaseUntil < :now)",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":inProgress": "IN_PROGRESS", ":now": now },
          }),
        );
        return { state: "acquired" };
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
      }

      const existing = await this.#doc.send(
        new GetCommand({ TableName: this.#table, Key: { pk: key }, ConsistentRead: true }),
      );
      const item = existing.Item;
      if (item?.["status"] === "COMPLETED") {
        return { state: "completed", response: item["response"] as HttpResponse };
      }
      if (item?.["status"] === "IN_PROGRESS") return { state: "in_progress" };
      // item is gone (released or expired): try to acquire again
    }
    return { state: "in_progress" };
  }

  async complete(key: string, response: HttpResponse): Promise<void> {
    const now = this.#clock.now();
    await this.#doc.send(
      new UpdateCommand({
        TableName: this.#table,
        Key: { pk: key },
        UpdateExpression: "SET #status = :completed, #response = :response, expiresAt = :expires",
        ExpressionAttributeNames: { "#status": "status", "#response": "response" },
        ExpressionAttributeValues: {
          ":completed": "COMPLETED",
          ":response": response,
          ":expires": Math.floor(now / 1000) + TTL_SECONDS,
        },
      }),
    );
  }

  async release(key: string): Promise<void> {
    try {
      await this.#doc.send(
        new DeleteCommand({
          TableName: this.#table,
          Key: { pk: key },
          // a finished action must never be forgotten by a late release
          ConditionExpression: "#status = :inProgress",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":inProgress": "IN_PROGRESS" },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }
}
