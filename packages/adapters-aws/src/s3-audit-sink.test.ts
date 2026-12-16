import { PutObjectCommand } from "@aws-sdk/client-s3";
import type { AuditEntry } from "@arg/core";
import { describe, expect, it } from "vitest";
import { S3AuditSink } from "./s3-audit-sink.js";

const DAY1 = Date.parse("2026-12-16T10:00:00Z");
const DAY2 = Date.parse("2026-12-17T00:00:01Z");

const entry = (at: number, taskId = "t1"): AuditEntry => ({
  at,
  taskId,
  method: "POST",
  host: "cal.example.com",
  endedAt: "complete",
  outcome: "response",
  attempts: 1,
  latencyMs: 5,
});

function fakeS3(fail = false) {
  const puts: PutObjectCommand["input"][] = [];
  const state = { fail };
  return {
    puts,
    state,
    client: {
      send: (command: PutObjectCommand) => {
        if (state.fail) return Promise.reject(new Error("s3 down"));
        puts.push(command.input);
        return Promise.resolve({});
      },
    } as never,
  };
}

describe("S3AuditSink", () => {
  it("writes one JSONL object per flush under date=YYYY-MM-DD/", async () => {
    const s3 = fakeS3();
    const sink = new S3AuditSink(s3.client, { bucket: "b" });
    await sink.record(entry(DAY1, "a"));
    await sink.record(entry(DAY1, "b"));
    expect(s3.puts).toHaveLength(0); // buffered, not one PUT per call
    await sink.flush();
    expect(s3.puts).toHaveLength(1);
    const put = s3.puts[0] as PutObjectCommand["input"];
    expect(put.Bucket).toBe("b");
    expect(put.Key).toMatch(/^audit\/date=2026-12-16\/\d+-[0-9a-f-]{36}\.jsonl$/);
    const lines = String(put.Body).trimEnd().split("\n");
    expect(lines.map((l) => (JSON.parse(l) as AuditEntry).taskId)).toEqual(["a", "b"]);
  });

  it("splits entries of different UTC days into different partitions", async () => {
    const s3 = fakeS3();
    const sink = new S3AuditSink(s3.client, { bucket: "b", prefix: "x/" });
    await sink.record(entry(DAY1));
    await sink.record(entry(DAY2));
    await sink.flush();
    expect(s3.puts.map((p) => p.Key?.split("/").slice(0, 2).join("/")).sort()).toEqual([
      "x/date=2026-12-16",
      "x/date=2026-12-17",
    ]);
  });

  it("flushing an empty buffer does not call S3", async () => {
    const s3 = fakeS3();
    await new S3AuditSink(s3.client, { bucket: "b" }).flush();
    expect(s3.puts).toHaveLength(0);
  });

  it("a full batch is written without waiting for flush()", async () => {
    const s3 = fakeS3();
    const sink = new S3AuditSink(s3.client, { bucket: "b", batchSize: 2 });
    await sink.record(entry(DAY1));
    await sink.record(entry(DAY1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(s3.puts).toHaveLength(1);
  });

  it("record never throws, even when S3 is down; a later flush writes the entries", async () => {
    const s3 = fakeS3(true);
    const sink = new S3AuditSink(s3.client, { bucket: "b", batchSize: 1 });
    await expect(sink.record(entry(DAY1, "a"))).resolves.toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(sink.flush()).rejects.toThrow("s3 down");
    s3.state.fail = false;
    await sink.flush();
    expect(String(s3.puts[0]?.Body)).toContain('"taskId":"a"');
  });

  it("keeps the order when a failed batch is put back", async () => {
    const s3 = fakeS3(true);
    const sink = new S3AuditSink(s3.client, { bucket: "b" });
    await sink.record(entry(DAY1, "old"));
    await expect(sink.flush()).rejects.toThrow();
    await sink.record(entry(DAY1, "new"));
    s3.state.fail = false;
    await sink.flush();
    const tasks = String(s3.puts[0]?.Body)
      .trimEnd()
      .split("\n")
      .map((l) => (JSON.parse(l) as AuditEntry).taskId);
    expect(tasks).toEqual(["old", "new"]);
  });

  it("drops the oldest entries past maxBuffered and counts them", async () => {
    const s3 = fakeS3(true);
    const sink = new S3AuditSink(s3.client, { bucket: "b", batchSize: 100, maxBuffered: 2 });
    for (const id of ["a", "b", "c"]) await sink.record(entry(DAY1, id));
    expect(sink.dropped).toBe(1);
    s3.state.fail = false;
    await sink.flush();
    expect(String(s3.puts[0]?.Body)).not.toContain('"taskId":"a"');
  });

  it("writes no keys or bodies: only the audit fields", async () => {
    const s3 = fakeS3();
    const sink = new S3AuditSink(s3.client, { bucket: "b" });
    await sink.record(entry(DAY1));
    await sink.flush();
    expect(Object.keys(JSON.parse(String(s3.puts[0]?.Body)) as object).sort()).toEqual(
      ["at", "attempts", "endedAt", "host", "latencyMs", "method", "outcome", "taskId"].sort(),
    );
  });
});
