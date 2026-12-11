import { describe, expect, it } from "vitest";
import type { UpstreamRequest } from "../../types.js";
import { FakeUpstream } from "./fake-upstream.js";
import { InMemoryAuditSink, InMemoryEventBus } from "../in-memory/in-memory-sinks.js";

const request: UpstreamRequest = {
  method: "POST",
  url: "https://calendar.example.com/events",
  headers: {},
  timeoutMs: 1000,
};

describe("FakeUpstream", () => {
  it("answers 200 by default and keeps what it received", async () => {
    const upstream = new FakeUpstream();
    expect(await upstream.send(request)).toMatchObject({ kind: "response", status: 200 });
    expect(upstream.requests).toEqual([request]);
  });

  it("plays the queued answers in order, then falls back", async () => {
    const upstream = new FakeUpstream().enqueue(
      { kind: "response", status: 503, headers: {}, body: "" },
      { kind: "timeout" },
    );
    expect(await upstream.send(request)).toMatchObject({ status: 503 });
    expect(await upstream.send(request)).toEqual({ kind: "timeout" });
    expect(await upstream.send(request)).toMatchObject({ status: 200 });
  });

  it("can compute an answer from the request", async () => {
    const upstream = new FakeUpstream().enqueue((r) => ({
      kind: "response",
      status: 201,
      headers: {},
      body: r.url,
    }));
    expect(await upstream.send(request)).toMatchObject({ body: request.url });
  });
});

describe("in-memory sinks", () => {
  it("keep audit lines and events for the test to read", async () => {
    const audit = new InMemoryAuditSink();
    const events = new InMemoryEventBus();
    await audit.record({
      at: 1,
      taskId: "t",
      method: "GET",
      host: "h",
      endedAt: "route",
      outcome: "denied",
      attempts: 0,
      latencyMs: 0,
    });
    await events.publish({ type: "BudgetExceeded", taskId: "t" });
    expect(audit.entries).toHaveLength(1);
    expect(events.events).toEqual([{ type: "BudgetExceeded", taskId: "t" }]);
  });
});
