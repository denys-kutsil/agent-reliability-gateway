import type { Clock, JobMessage, JobStore } from "../ports.js";
import type { CallOutcome, HttpCall } from "../types.js";

export interface JobWorkerDeps {
  jobs: JobStore;
  /** The gateway's pipeline. The worker runs it with `asJob`: no second budget count, no requeue. */
  handle: (call: HttpCall, run: { asJob: true }) => Promise<CallOutcome>;
  clock: Clock;
  /** Metrics, logs. Optional so tests need not pass it. */
  onFinished?: (jobId: string, status: "COMPLETED" | "FAILED") => void;
}

export interface JobWorkerOptions {
  /**
   * How long one worker owns a job. Make it longer than a whole pipeline run (`deadlineMs`), and
   * keep the queue's visibility timeout at or above it: a message must not come back while the
   * first worker may still be running.
   */
  leaseMs?: number;
}

/**
 * Thrown to leave a message in the queue. The queue delivers it again later, and after
 * `maxReceiveCount` failures it goes to the dead-letter queue, where a person looks at it.
 */
export class RetryJobError extends Error {}

/**
 * The consumer of the job queue. The queue delivers at least once, so this must be safe to run
 * twice for one message. Every path ends in one of three ways:
 *
 * - return: the message is done (the job is final, or was already final: a second delivery)
 * - throw RetryJobError: not now (another worker holds the job, or an identical write is still
 *   running); the queue delivers the message again
 * - throw anything else: a bug; the queue delivers again, and the DLQ catches it in the end
 *
 * Why a second delivery cannot call the provider again: `claim` is one atomic step that turns a
 * QUEUED job into RUNNING for exactly one worker. A finished job is never claimed. A worker that
 * died mid-call leaves a RUNNING job whose lease runs out; the next delivery takes it over, and
 * for a write the pipeline's own idempotency and reconcile steps decide what to do with the call.
 */
export function createJobWorker(deps: JobWorkerDeps, options: JobWorkerOptions = {}) {
  const leaseMs = options.leaseMs ?? 60_000;

  return async function process(message: JobMessage): Promise<void> {
    const claim = await deps.jobs.claim(message.jobId, leaseMs);
    switch (claim.state) {
      case "finished":
        return;
      case "busy":
        throw new RetryJobError(`Job ${message.jobId} is running in another worker`);
      case "missing":
        // The job is written before the message is sent, so this is a bug or a foreign message.
        throw new Error(`Job ${message.jobId} does not exist`);
      case "claimed":
        break;
    }

    const { job } = claim;
    const outcome = await deps.handle(job.call, { asJob: true });
    // An identical write is running somewhere else (idempotency lease). Not final: try later.
    if (outcome.kind === "in_progress") {
      throw new RetryJobError(`Job ${message.jobId}: the same action is still running`);
    }

    // `response` means a 2xx (or a replayed 2xx). Every other outcome (a 4xx, retries used up,
    // unknown, denied) is a failed job; its result tells the agent why.
    const status = outcome.kind === "response" ? "COMPLETED" : "FAILED";
    await deps.jobs.finish(job.jobId, status, outcome);
    deps.onFinished?.(job.jobId, status);
  };
}
