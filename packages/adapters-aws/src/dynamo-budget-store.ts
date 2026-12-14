import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { BudgetDecision, BudgetLimits, BudgetStore, Clock } from "@arg/core";

/** A task's budget is forgotten this long after its last write (TTL, attribute `expiresAt`). */
const TTL_SECONDS = 24 * 60 * 60;

/**
 * Task budgets in the `arg_budgets` table, one item per task: `pk = budget#<taskId>`.
 *
 *   calls     calls counted so far
 *   costUsd   money spent so far (LLM calls), added by `addCost`
 *   expiresAt epoch seconds, the table's TTL attribute
 *
 * `consume` is one `UpdateItem`: `ADD calls 1` with a condition that both limits still have room.
 * DynamoDB checks the condition and applies the increment as one step, so no read-then-write and
 * no retry loop: of N parallel callers exactly the ones that fit get through, in any number of
 * Lambdas. `addCost` is an atomic `ADD` too, so parallel LLM calls never lose an amount.
 */
export class DynamoBudgetStore implements BudgetStore {
  readonly #doc: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #clock: Clock;

  constructor(doc: DynamoDBDocumentClient, table: string, clock: Clock) {
    this.#doc = doc;
    this.#table = table;
    this.#clock = clock;
  }

  async consume(taskId: string, limits: BudgetLimits): Promise<BudgetDecision> {
    // A new item has no attributes yet, so the condition below would let its first call in even
    // when a limit is 0. Refuse those here, without a write.
    if (limits.maxCalls < 1 || limits.maxCostUsd <= 0) {
      const used = await this.#used(taskId);
      return {
        allowed: false,
        exceeded: limits.maxCostUsd <= 0 ? "cost" : "calls",
        ...used,
      };
    }

    try {
      const { Attributes } = await this.#doc.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: key(taskId) },
          UpdateExpression: "ADD calls :one SET expiresAt = :expiresAt",
          ConditionExpression:
            "(attribute_not_exists(calls) OR calls < :maxCalls) AND " +
            "(attribute_not_exists(costUsd) OR costUsd < :maxCost)",
          ExpressionAttributeValues: {
            ":one": 1,
            ":maxCalls": limits.maxCalls,
            ":maxCost": limits.maxCostUsd,
            ":expiresAt": this.#expiresAt(),
          },
          ReturnValues: "UPDATED_NEW",
        }),
      );
      const calls = typeof Attributes?.["calls"] === "number" ? Attributes["calls"] : undefined;
      if (calls === undefined) throw new Error(`Budget update for ${taskId} returned no count`);
      return { allowed: true, callsLeft: limits.maxCalls - calls };
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }

    // Refused. Read the numbers only to tell the agent why; the decision is already made.
    const used = await this.#used(taskId);
    return {
      allowed: false,
      exceeded: used.costUsd >= limits.maxCostUsd ? "cost" : "calls",
      ...used,
    };
  }

  async addCost(taskId: string, costUsd: number): Promise<void> {
    if (!Number.isFinite(costUsd) || costUsd < 0) {
      throw new RangeError(`costUsd must be a finite number >= 0, got ${costUsd}`);
    }
    await this.#doc.send(
      new UpdateCommand({
        TableName: this.#table,
        Key: { pk: key(taskId) },
        UpdateExpression: "ADD costUsd :cost SET expiresAt = :expiresAt",
        ExpressionAttributeValues: { ":cost": costUsd, ":expiresAt": this.#expiresAt() },
      }),
    );
  }

  #expiresAt(): number {
    return Math.floor(this.#clock.now() / 1000) + TTL_SECONDS;
  }

  async #used(taskId: string): Promise<{ calls: number; costUsd: number }> {
    const { Item: item } = await this.#doc.send(
      new GetCommand({ TableName: this.#table, Key: { pk: key(taskId) }, ConsistentRead: true }),
    );
    return {
      calls: typeof item?.["calls"] === "number" ? item["calls"] : 0,
      costUsd: typeof item?.["costUsd"] === "number" ? item["costUsd"] : 0,
    };
  }
}

const key = (taskId: string): string => `budget#${taskId}`;
