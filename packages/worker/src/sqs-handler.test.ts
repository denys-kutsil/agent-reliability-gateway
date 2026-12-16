import { describe, expect, it } from "vitest";
import type { JobMessage } from "@arg/core";
import { createSqsHandler } from "./sqs-handler.js";

const parse = (body: string): JobMessage => {
  const parsed = JSON.parse(body) as { jobId?: unknown };
  if (typeof parsed.jobId !== "string") throw new Error("not a job message");
  return { jobId: parsed.jobId };
};
const record = (messageId: string, body: string) => ({ messageId, body });

describe("createSqsHandler", () => {
  it("runs every message and reports no failures when all work", async () => {
    const ran: string[] = [];
    const handler = createSqsHandler({
      parse,
      process: (m) => (ran.push(m.jobId), Promise.resolve()),
    });
    const out = await handler({
      Records: [record("m1", '{"jobId":"a"}'), record("m2", '{"jobId":"b"}')],
    });
    expect(ran).toEqual(["a", "b"]);
    expect(out).toEqual({ batchItemFailures: [] });
  });

  it("returns only the failed messages, so the good ones are not run again", async () => {
    const errors: string[] = [];
    const handler = createSqsHandler({
      parse,
      process: (m) => (m.jobId === "bad" ? Promise.reject(new Error("boom")) : Promise.resolve()),
      onError: (id) => errors.push(id),
    });
    const out = await handler({
      Records: [
        record("m1", '{"jobId":"a"}'),
        record("m2", '{"jobId":"bad"}'),
        record("m3", '{"jobId":"c"}'),
      ],
    });
    expect(out).toEqual({ batchItemFailures: [{ itemIdentifier: "m2" }] });
    expect(errors).toEqual(["m2"]);
  });

  it("a body that is not a job message fails that message only (it ends in the DLQ)", async () => {
    const ran: string[] = [];
    const handler = createSqsHandler({
      parse,
      process: (m) => (ran.push(m.jobId), Promise.resolve()),
    });
    const out = await handler({
      Records: [record("m1", "garbage"), record("m2", '{"jobId":"ok"}')],
    });
    expect(out.batchItemFailures).toEqual([{ itemIdentifier: "m1" }]);
    expect(ran).toEqual(["ok"]);
  });
});
