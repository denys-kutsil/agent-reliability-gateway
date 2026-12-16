# ADR-014: Async routes: job record and queue in the gateway, the rest of the pipeline in a worker

Status: accepted.

## Context

A slow endpoint should not keep the agent waiting. The gateway must answer at once with a job id,
and a worker must make the call later. The pipeline has a fixed order, the queue delivers at least
once, and a message can arrive twice or be lost.

## Decision

- A route with `mode: async` ends in a new step `enqueue` (after the budget, before idempotency). It
  writes a `QUEUED` job to the jobs store, sends `{ jobId }` to the queue and returns
  `{ kind: "queued", jobId }`. Ports added: `JobStore`, `Queue`.
- The worker (`createJobWorker`) runs the same pipeline with `asJob`: route check, idempotency,
  circuit, rate limit, retry, reconcile run again as for any call; the budget was counted once, at
  accept time, and the async branch is skipped.
- The job id of a write is `job-` plus its idempotency key, so the same action sent twice is one job
  (`create` is conditional). A read gets a random id. Idempotency is therefore decided at accept
  time without holding a lease across the queue (a 30 s lease would run out while the message
  waits).
- Worker idempotency: `claim` is one conditional write, QUEUED (or RUNNING with an expired lease) to
  RUNNING for one worker. A finished job is never claimed, so a second delivery makes no provider
  call. A busy job or a still-running identical write throws `RetryJobError`: the message returns. A
  worker that died leaves a RUNNING job; after the lease the next delivery takes over, and for a
  write the pipeline's idempotency and reconcile decide what happens.
- Queue: SQS with `maxReceiveCount = 3` and a DLQ (14 days). Visibility timeout 90 s is longer than
  the lease (60 s). An alarm on DLQ depth above 0 notifies an SNS topic.
- Fail closed: an async route with no queue configured is denied, never run inline. If the queue is
  down, the agent gets a retryable error, and repeating the same write sends the message again.
- A job is `COMPLETED` only when the provider answered 2xx; every other outcome is `FAILED` with the
  outcome stored, so the agent reads why.
- The SQS handler returns partial batch failures so one bad message does not resend the batch.

## Consequences

- One pipeline, no copy for the worker; the cost is the `asJob` flag, which only the worker passes.
- A job whose messages all failed stays `RUNNING` or `QUEUED` in the table; the DLQ alarm is how a
  person learns about it. Marking such jobs `FAILED` automatically is not done.
- The alert topic has no subscriber until an address is added.
- Not done: the worker Lambda (wiring the pipeline with the DynamoDB adapters, bundling, event
  source mapping) and using the SQS and DynamoDB adapters from `gateway-mcp`. Local mode uses an
  in-process queue and worker. TTL on `arg_jobs` and the alarm must be checked once in AWS.
