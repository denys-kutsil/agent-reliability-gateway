import { describe, expect, it } from "vitest";
import {
  FakeClock,
  FakeUpstream,
  InMemoryAuditSink,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryIdempotencyStore,
  InMemoryJobStore,
  InMemoryQueue,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
} from "../adapters/index.js";
import type { Queue } from "../ports.js";
import type { HttpCall, UpstreamResult } from "../types.js";
import { createJobWorker } from "./job-worker.js";
import { createPipeline, type PipelineOptions } from "./pipeline.js";

const OK_201: UpstreamResult = { kind: "response", status: 201, headers: {}, body: '{"id":"e1"}' };

function setup(
  options: PipelineOptions = {},
  { withQueue = true, queueOverride = undefined as Queue | undefined } = {},
) {
  const clock = new FakeClock(1000);
  const upstream = new FakeUpstream();
  upstream.fallback = OK_201;
  const audit = new InMemoryAuditSink();
  const jobs = new InMemoryJobStore(clock);
  const queue = new InMemoryQueue();
  const handle = createPipeline(
    {
      clock,
      routes: new InMemoryRouteTable([
        {
          id: "report",
          mode: "async",
          match: { host: "slow.example.com", path: "/*" },
          policy: { retry: { maxAttempts: 3, baseDelayMs: 1, capDelayMs: 1 } },
        },
        { id: "cal", match: { host: "cal.example.com", path: "/*" }, policy: {} },
      ]),
      upstream,
      idempotency: new InMemoryIdempotencyStore(clock),
      rateLimits: new InMemoryRateLimitStore(clock),
      circuits: new InMemoryCircuitStore(clock),
      budgets: new InMemoryBudgetStore(),
      audit,
      events: new InMemoryEventBus(),
      ...(withQueue && { jobs, queue: queueOverride ?? queue }),
    },
    options,
  );
  const worker = createJobWorker({ jobs, handle, clock });
  queue.consume(worker);
  return { handle, upstream, audit, jobs, queue, clock };
}

const post = (body = '{"name":"q3"}', taskId = "t1"): HttpCall => ({
  method: "POST",
  url: "https://slow.example.com/reports",
  headers: {},
  body,
  taskId,
});
const get = (): HttpCall => ({
  method: "GET",
  url: "https://slow.example.com/reports/1",
  headers: {},
  taskId: "t1",
});

describe("async routes", () => {
  it("answers at once with a job id, then a worker makes the call and stores the answer", async () => {
    const { handle, upstream, jobs, queue, audit } = setup();
    const out = await handle(post());
    expect(out).toMatchObject({ kind: "queued" });
    const jobId = (out as { jobId: string }).jobId;
    expect(upstream.requests).toHaveLength(0);
    expect((await jobs.get(jobId))?.status).toBe("QUEUED");
    expect(audit.entries[0]).toMatchObject({ endedAt: "enqueue", outcome: "queued" });

    await queue.drain();
    expect(upstream.requests).toHaveLength(1);
    const job = await jobs.get(jobId);
    expect(job?.status).toBe("COMPLETED");
    expect(job?.result).toMatchObject({ kind: "response", status: 201, body: '{"id":"e1"}' });
  });

  it("the worker's call goes through the same pipeline: a 503 is retried", async () => {
    const { handle, upstream, jobs, queue, clock } = setup();
    upstream.enqueue({ kind: "response", status: 503, headers: {}, body: "" });
    const out = await handle(get());
    // the retry waits on the fake clock: move it while the queue delivers
    let delivered = false;
    const delivering = queue.drain().then(() => (delivered = true));
    while (!delivered) {
      await clock.advance(1000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await delivering;
    expect(upstream.requests).toHaveLength(2);
    expect((await jobs.get((out as { jobId: string }).jobId))?.status).toBe("COMPLETED");
  });

  it("a provider 4xx ends the job as FAILED with the reason, without retries", async () => {
    const { handle, upstream, jobs, queue } = setup();
    upstream.fallback = { kind: "response", status: 400, headers: {}, body: "bad" };
    const out = await handle(post());
    await queue.drain();
    const job = await jobs.get((out as { jobId: string }).jobId);
    // a 4xx is not retried and is a failed job; the agent reads why
    expect(job?.status).toBe("FAILED");
    expect(job?.result).toMatchObject({ kind: "failed", errorClass: "permanent", status: 400 });
    expect(upstream.requests).toHaveLength(1);
  });

  it("counts the budget once, when the call is accepted, not again in the worker", async () => {
    const { handle, queue } = setup({ budget: { maxCalls: 2, maxCostUsd: 1 } });
    expect((await handle(post("a"))).kind).toBe("queued");
    await queue.drain();
    expect((await handle(post("b"))).kind).toBe("queued");
    await queue.drain();
    expect(await handle(post("c"))).toMatchObject({ kind: "denied", reason: "budget_exceeded" });
  });

  it("the same write sent twice is one job and one provider call", async () => {
    const { handle, upstream, queue } = setup();
    const first = await handle(post());
    const second = await handle(post());
    expect(second).toEqual(first);
    await queue.drain();
    expect(upstream.requests).toHaveLength(1);
    // and again after it finished
    expect(await handle(post())).toEqual(first);
    await queue.drain();
    expect(upstream.requests).toHaveLength(1);
  });

  it("different writes are different jobs", async () => {
    const { handle } = setup();
    const a = await handle(post("a"));
    const b = await handle(post("b"));
    expect(a).not.toEqual(b);
  });

  it("a sync route is not affected", async () => {
    const { handle, upstream } = setup();
    const out = await handle({
      method: "GET",
      url: "https://cal.example.com/events",
      headers: {},
      taskId: "t1",
    });
    expect(out.kind).toBe("response");
    expect(upstream.requests).toHaveLength(1);
  });

  it("an async route with no queue configured is denied, not run inline", async () => {
    const { handle, upstream, audit } = setup({}, { withQueue: false });
    const out = await handle(post());
    expect(out).toMatchObject({ kind: "denied", reason: "invalid_arguments" });
    expect(upstream.requests).toHaveLength(0);
    expect(audit.entries[0]).toMatchObject({ endedAt: "enqueue", outcome: "denied" });
  });

  it("when the queue is down the agent is told to repeat; the repeat sends the message again", async () => {
    let down = true;
    const sent: string[] = [];
    const flaky: Queue = {
      send: (m) => {
        if (down) return Promise.reject(new Error("SQS unavailable"));
        sent.push(m.jobId);
        return Promise.resolve();
      },
    };
    const { handle, jobs } = setup({}, { queueOverride: flaky });
    expect(await handle(post())).toMatchObject({ kind: "failed", errorClass: "retryable" });

    down = false;
    const out = await handle(post());
    expect(out).toMatchObject({ kind: "queued" });
    const jobId = (out as { jobId: string }).jobId;
    expect(sent).toEqual([jobId]);
    expect((await jobs.get(jobId))?.status).toBe("QUEUED");
  });
});

describe("job worker: at-least-once delivery", () => {
  it("one message delivered twice makes one provider call", async () => {
    const { handle, upstream, queue } = setup();
    const out = await handle(post());
    const jobId = (out as { jobId: string }).jobId;
    await queue.send({ jobId }); // the duplicate delivery
    await queue.drain();
    expect(upstream.requests).toHaveLength(1);
  });

  it("20 copies of one message processed in parallel make one provider call", async () => {
    const { handle, upstream, jobs, clock } = setup();
    const out = await handle(post());
    const jobId = (out as { jobId: string }).jobId;
    // slow provider: every attempt takes a moment, so the copies really overlap
    upstream.fallback = () => OK_201;
    const worker = createJobWorker({ jobs, handle, clock });
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => worker({ jobId })));
    expect(upstream.requests).toHaveLength(1);
    // the 19 losers saw a running job and asked the queue to deliver again later
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(19);
    expect((await jobs.get(jobId))?.status).toBe("COMPLETED");
  });

  it("a worker that died mid-job: after the lease the next delivery takes over", async () => {
    const { handle, upstream, jobs, clock } = setup();
    const out = await handle(get());
    const jobId = (out as { jobId: string }).jobId;
    // a worker claimed the job and vanished
    await jobs.claim(jobId, 60_000);
    const worker = createJobWorker({ jobs, handle, clock }, { leaseMs: 60_000 });
    await expect(worker({ jobId })).rejects.toThrow(/running in another worker/);
    expect(upstream.requests).toHaveLength(0);

    await clock.advance(60_001);
    await worker({ jobId });
    expect(upstream.requests).toHaveLength(1);
    expect((await jobs.get(jobId))?.status).toBe("COMPLETED");
  });

  it("a poison message (no such job) is tried 3 times, then lands in the dead-letter list", async () => {
    const { queue } = setup();
    await queue.send({ jobId: "job-does-not-exist" });
    await queue.drain();
    expect(queue.deadLetters).toEqual([{ jobId: "job-does-not-exist" }]);
  });
});
