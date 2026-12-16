import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeClock, type Job } from "@arg/core";
import { createDocumentClient } from "./dynamo-client.js";
import { DynamoJobStore } from "./dynamo-job-store.js";

// Integration test against DynamoDB Local (table created by `pnpm run setup`).
// Skipped when DynamoDB Local is not reachable.
const endpoint = process.env["DYNAMODB_ENDPOINT"] ?? "http://127.0.0.1:8000";
const available = await fetch(endpoint, { signal: AbortSignal.timeout(500) }).then(
  () => true,
  () => false,
);

describe.skipIf(!available)("DynamoJobStore (DynamoDB Local)", () => {
  const doc = createDocumentClient({ region: "us-east-1", endpoint });
  const setup = () => {
    const clock = new FakeClock(1_000_000);
    const store = new DynamoJobStore(doc, "arg_jobs", clock);
    const job: Job = {
      jobId: `job-${randomUUID()}`,
      taskId: "t1",
      call: {
        method: "POST",
        url: "https://slow.example.com/r",
        headers: {},
        body: "{}",
        taskId: "t1",
      },
      status: "QUEUED",
      createdAt: clock.now(),
    };
    return { clock, store, job };
  };
  const ok = { kind: "response", replayed: false, status: 201, headers: {}, body: "{}" } as const;

  it("stores a job and reads it back", async () => {
    const { store, job } = setup();
    expect(await store.create(job)).toEqual({ created: true });
    expect(await store.get(job.jobId)).toEqual(job);
    expect(await store.get("job-nope")).toBeUndefined();
  });

  it("a second create returns the stored job and changes nothing", async () => {
    const { store, job } = setup();
    await store.create(job);
    const again = await store.create({ ...job, taskId: "other" });
    expect(again).toEqual({ created: false, job });
  });

  it("20 parallel creates of one id: exactly one wins", async () => {
    const { store, job } = setup();
    const results = await Promise.all(Array.from({ length: 20 }, () => store.create(job)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });

  it("claims a queued job once, then reports it busy", async () => {
    const { store, job } = setup();
    await store.create(job);
    expect(await store.claim(job.jobId, 60_000)).toMatchObject({
      state: "claimed",
      job: { status: "RUNNING" },
    });
    expect(await store.claim(job.jobId, 60_000)).toEqual({ state: "busy" });
  });

  it("20 parallel claims: exactly one gets the job", async () => {
    const { store, job } = setup();
    await store.create(job);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.claim(job.jobId, 60_000)),
    );
    expect(results.filter((r) => r.state === "claimed")).toHaveLength(1);
    expect(results.filter((r) => r.state === "busy")).toHaveLength(19);
  });

  it("a RUNNING job can be taken over only after its lease", async () => {
    const { store, job, clock } = setup();
    await store.create(job);
    await store.claim(job.jobId, 60_000);
    await clock.advance(60_000);
    expect((await store.claim(job.jobId, 60_000)).state).toBe("busy");
    await clock.advance(1);
    expect((await store.claim(job.jobId, 60_000)).state).toBe("claimed");
  });

  it("finish stores the result; a finished job is never claimed again", async () => {
    const { store, job } = setup();
    await store.create(job);
    await store.claim(job.jobId, 60_000);
    await store.finish(job.jobId, "COMPLETED", ok);
    expect(await store.get(job.jobId)).toMatchObject({ status: "COMPLETED", result: ok });
    expect(await store.claim(job.jobId, 60_000)).toMatchObject({ state: "finished" });
  });

  it("a late finish does not overwrite an answer that is already final", async () => {
    const { store, job } = setup();
    await store.create(job);
    await store.claim(job.jobId, 60_000);
    await store.finish(job.jobId, "COMPLETED", ok);
    await store.finish(job.jobId, "FAILED", {
      kind: "failed",
      errorClass: "permanent",
      message: "late",
    });
    expect(await store.get(job.jobId)).toMatchObject({ status: "COMPLETED", result: ok });
  });

  it("claim of a job that does not exist says missing and creates nothing", async () => {
    const { store } = setup();
    expect(await store.claim("job-nope", 1000)).toEqual({ state: "missing" });
    expect(await store.get("job-nope")).toBeUndefined();
  });
});
