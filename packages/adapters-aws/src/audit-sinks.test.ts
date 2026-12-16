import { Logger } from "@aws-lambda-powertools/logger";
import type { AuditEntry } from "@arg/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fanOutAuditSink } from "./fan-out-audit-sink.js";
import { LoggingAuditSink } from "./logging-audit-sink.js";

const entry: AuditEntry = {
  at: 1,
  taskId: "task-9",
  routeId: "calendar",
  method: "POST",
  host: "cal.example.com",
  endedAt: "complete",
  outcome: "response",
  attempts: 1,
  latencyMs: 4,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("LoggingAuditSink", () => {
  it("logs a structured line with the taskId and the Lambda requestId", async () => {
    const lines: string[] = [];
    vi.stubEnv("POWERTOOLS_DEV", "true");
    vi.spyOn(console, "info").mockImplementation((line: unknown) => void lines.push(String(line)));
    const logger = new Logger({ serviceName: "gw", logLevel: "INFO" });
    logger.addContext({ awsRequestId: "req-1", functionName: "f" } as never);
    await new LoggingAuditSink(logger).record(entry);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      taskId: "task-9",
      routeId: "calendar",
      function_request_id: "req-1",
    });
  });
});

describe("fanOutAuditSink", () => {
  it("gives every sink the entry, and one failing sink does not stop the others", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen: string[] = [];
    const sink = fanOutAuditSink(
      { record: () => Promise.reject(new Error("boom")) },
      { record: (e) => (seen.push(e.taskId), Promise.resolve()) },
    );
    await expect(sink.record(entry)).resolves.toBeUndefined();
    expect(seen).toEqual(["task-9"]);
    expect(console.error).toHaveBeenCalled();
  });
});
