import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { CallOutcome, Clock, Job, JobClaim, JobStatus, JobStore } from "@arg/core";

/** A job is forgotten this long after its last write (DynamoDB TTL, attribute `expiresAt`). */
const TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Jobs in the `arg_jobs` table, one item per job: `pk = job#<jobId>`.
 *
 *   status      QUEUED, RUNNING, COMPLETED or FAILED
 *   leaseUntil  ms; while RUNNING, the time after which another worker may take the job over
 *   callJson    the call the agent sent; resultJson the final outcome (JSON text, read back as is)
 *
 * Every state change is one conditional write, so it holds across any number of Lambdas:
 * `create` only if the item does not exist, `claim` only from QUEUED or an expired RUNNING,
 * `finish` only while the job is not final.
 */
export class DynamoJobStore implements JobStore {
  readonly #doc: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #clock: Clock;

  constructor(doc: DynamoDBDocumentClient, table: string, clock: Clock) {
    this.#doc = doc;
    this.#table = table;
    this.#clock = clock;
  }

  async create(job: Job): Promise<{ created: true } | { created: false; job: Job }> {
    try {
      await this.#doc.send(
        new PutCommand({
          TableName: this.#table,
          Item: {
            pk: key(job.jobId),
            jobId: job.jobId,
            taskId: job.taskId,
            status: job.status,
            callJson: JSON.stringify(job.call),
            createdAt: job.createdAt,
            leaseUntil: 0,
            expiresAt: this.#expiresAt(),
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return { created: true };
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
    const existing = await this.get(job.jobId);
    // Gone between the failed write and the read: only TTL expiry can do that. Say so, never guess.
    if (!existing) throw new Error(`Job ${job.jobId} vanished while being created`);
    return { created: false, job: existing };
  }

  async get(jobId: string): Promise<Job | undefined> {
    const { Item: item } = await this.#doc.send(
      new GetCommand({ TableName: this.#table, Key: { pk: key(jobId) }, ConsistentRead: true }),
    );
    return item === undefined ? undefined : toJob(item, this.#table);
  }

  async claim(jobId: string, leaseMs: number): Promise<JobClaim> {
    const now = this.#clock.now();
    try {
      const { Attributes } = await this.#doc.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: key(jobId) },
          UpdateExpression: "SET #status = :running, leaseUntil = :until, expiresAt = :expiresAt",
          ConditionExpression:
            "attribute_exists(pk) AND (#status = :queued OR (#status = :running AND leaseUntil < :now))",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":running": "RUNNING",
            ":queued": "QUEUED",
            ":until": now + leaseMs,
            ":now": now,
            ":expiresAt": this.#expiresAt(),
          },
          ReturnValues: "ALL_NEW",
        }),
      );
      if (!Attributes) throw new Error(`Claim of job ${jobId} returned no item`);
      return { state: "claimed", job: toJob(Attributes, this.#table) };
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }

    // Refused. Read the job only to say why; the decision is already made.
    const job = await this.get(jobId);
    if (!job) return { state: "missing" };
    return job.status === "COMPLETED" || job.status === "FAILED"
      ? { state: "finished", job }
      : { state: "busy" };
  }

  async finish(jobId: string, status: "COMPLETED" | "FAILED", result: CallOutcome): Promise<void> {
    try {
      await this.#doc.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: key(jobId) },
          UpdateExpression: "SET #status = :status, resultJson = :result, expiresAt = :expiresAt",
          ConditionExpression: "attribute_exists(pk) AND #status IN (:queued, :running)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":status": status,
            ":result": JSON.stringify(result),
            ":queued": "QUEUED",
            ":running": "RUNNING",
            ":expiresAt": this.#expiresAt(),
          },
        }),
      );
    } catch (error) {
      // Already final (another worker finished it first): keep that answer.
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  #expiresAt(): number {
    return Math.floor(this.#clock.now() / 1000) + TTL_SECONDS;
  }
}

const key = (jobId: string): string => `job#${jobId}`;

const STATUSES: readonly JobStatus[] = ["QUEUED", "RUNNING", "COMPLETED", "FAILED"];

function toJob(item: Record<string, unknown>, table: string): Job {
  const status = STATUSES.find((s) => s === item["status"]);
  if (
    status === undefined ||
    typeof item["jobId"] !== "string" ||
    typeof item["taskId"] !== "string" ||
    typeof item["callJson"] !== "string" ||
    typeof item["createdAt"] !== "number"
  ) {
    // Fail closed: an item we cannot read is a bug or a foreign write, not an empty job.
    throw new Error(`Job item ${String(item["pk"])} in ${table} is malformed`);
  }
  return {
    jobId: item["jobId"],
    taskId: item["taskId"],
    call: JSON.parse(item["callJson"]) as Job["call"],
    status,
    ...(typeof item["resultJson"] === "string" && {
      result: JSON.parse(item["resultJson"]) as CallOutcome,
    }),
    createdAt: item["createdAt"],
  };
}
