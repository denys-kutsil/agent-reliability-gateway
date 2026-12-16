import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { JobMessage, Queue } from "@arg/core";

/**
 * The job queue on SQS. The message holds only the job id; the call is in the jobs table, so a
 * message stays small and a lost or duplicated message cannot change what is called.
 * Redelivery, `maxReceiveCount` and the dead-letter queue are settings of the queue (CDK).
 */
export class SqsQueue implements Queue {
  readonly #client: Pick<SQSClient, "send">;
  readonly #queueUrl: string;

  constructor(client: Pick<SQSClient, "send">, queueUrl: string) {
    this.#client = client;
    this.#queueUrl = queueUrl;
  }

  async send(message: JobMessage): Promise<void> {
    await this.#client.send(
      new SendMessageCommand({ QueueUrl: this.#queueUrl, MessageBody: JSON.stringify(message) }),
    );
  }
}

/** Reads a message body made by `SqsQueue.send`. A body that is not ours throws (and goes to the DLQ). */
export function parseJobMessage(body: string): JobMessage {
  const parsed: unknown = JSON.parse(body);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { jobId?: unknown }).jobId !== "string" ||
    (parsed as { jobId: string }).jobId === ""
  ) {
    throw new Error("Not a job message");
  }
  return { jobId: (parsed as { jobId: string }).jobId };
}
