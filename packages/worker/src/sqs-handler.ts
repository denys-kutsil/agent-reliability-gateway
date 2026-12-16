import type { JobMessage } from "@arg/core";

/** The part of an SQS event the handler reads. Declared here so no AWS package is needed. */
export interface SqsEvent {
  Records: { messageId: string; body: string }[];
}

/** What Lambda expects back: the messages to leave in the queue. The rest are deleted. */
export interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

export interface SqsHandlerDeps {
  /** Runs one job (`createJobWorker`). Throwing leaves the message in the queue. */
  process: (message: JobMessage) => Promise<void>;
  /** Reads a message body; throws on a body that is not ours. */
  parse: (body: string) => JobMessage;
  /** For logs. Optional. */
  onError?: (messageId: string, error: unknown) => void;
}

/**
 * The Lambda handler for the job queue. A batch holds several messages. With partial batch
 * responses only the messages that failed go back to the queue (and count towards
 * `maxReceiveCount`); the ones that worked are deleted. Without it, one bad message would send
 * the whole batch back, and the good ones would run again.
 *
 * Messages run one after another: a job can take most of the Lambda's time, and parallelism comes
 * from several Lambda instances, each with its own batch.
 */
export function createSqsHandler(deps: SqsHandlerDeps) {
  return async function handler(event: SqsEvent): Promise<SqsBatchResponse> {
    const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records) {
      try {
        await deps.process(deps.parse(record.body));
      } catch (error) {
        deps.onError?.(record.messageId, error);
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}
