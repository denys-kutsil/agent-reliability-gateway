import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FakeUpstream, InMemoryAuditSink } from "@arg/core";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { buildGateway } from "./gateway.js";
import { createGatewayServer } from "./server.js";

const asyncConfig = parseConfig(`
routes:
  - id: reports
    mode: async
    match: { host: slow.example.com, path: "/reports*" }
    auth: { header: X-Api-Key, secretRef: "env:SLOW_KEY" }
  - id: calendar
    match: { host: calendar.example.com, path: "/events*" }
`);

async function connect(config = asyncConfig) {
  const upstream = new FakeUpstream();
  upstream.fallback = { kind: "response", status: 201, headers: {}, body: '{"id":"r1"}' };
  const { handle, getJob } = buildGateway({
    config,
    upstream,
    audit: new InMemoryAuditSink(),
    env: { SLOW_KEY: "secret-1" },
  });
  const server = createGatewayServer({
    handle,
    ...(config.routes.some((r) => r.mode === "async") && { getJob }),
    defaultTaskId: "default",
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, upstream };
}

const textsOf = (result: unknown): unknown[] =>
  (result as { content: { text: string }[] }).content.map((c) => JSON.parse(c.text));

const post = (client: Client, body: string) =>
  client.callTool({
    name: "http_request",
    arguments: { method: "POST", url: "https://slow.example.com/reports", body },
    _meta: { taskId: "t1" },
  });

async function untilFinal(client: Client, jobId: string) {
  for (let i = 0; i < 50; i++) {
    const result = await client.callTool({ name: "get_job_result", arguments: { jobId } });
    const [head] = textsOf(result) as { status: string }[];
    if (head?.status === "COMPLETED" || head?.status === "FAILED") return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

describe("gateway-mcp async routes", () => {
  it("offers get_job_result only when a route is async", async () => {
    const withAsync = await connect();
    expect((await withAsync.client.listTools()).tools.map((t) => t.name)).toEqual([
      "http_request",
      "get_job_result",
    ]);
    const syncOnly = await connect(
      parseConfig(`
routes:
  - id: calendar
    match: { host: calendar.example.com, path: "/events*" }
`),
    );
    expect((await syncOnly.client.listTools()).tools.map((t) => t.name)).toEqual(["http_request"]);
  });

  it("returns a jobId at once, then get_job_result gives the provider's answer", async () => {
    const { client, upstream } = await connect();
    const queued = await post(client, '{"name":"q3"}');
    expect(queued.isError).toBeUndefined();
    const { jobId, status } = textsOf(queued)[0] as { jobId: string; status: string };
    expect(status).toBe("QUEUED");

    const done = await untilFinal(client, jobId);
    const [head, answer] = textsOf(done) as [{ status: string }, { status: number; body: string }];
    expect(head.status).toBe("COMPLETED");
    expect(answer).toMatchObject({ status: 201, body: '{"id":"r1"}' });
    expect(done.isError).toBeUndefined();
    // the worker added the key; the agent never had it
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]?.headers["X-Api-Key"]).toBe("secret-1");
  });

  it("the same write sent twice is one job and one provider call", async () => {
    const { client, upstream } = await connect();
    const a = textsOf(await post(client, '{"name":"q3"}'))[0] as { jobId: string };
    const b = textsOf(await post(client, '{"name":"q3"}'))[0] as { jobId: string };
    expect(b.jobId).toBe(a.jobId);
    await untilFinal(client, a.jobId);
    expect(upstream.requests).toHaveLength(1);
  });

  it("a failed job comes back as an error with the reason", async () => {
    const { client, upstream } = await connect();
    upstream.fallback = { kind: "response", status: 400, headers: {}, body: "bad name" };
    const { jobId } = textsOf(await post(client, "{}"))[0] as { jobId: string };
    const done = await untilFinal(client, jobId);
    expect(done.isError).toBe(true);
    const [head, reason] = textsOf(done) as [{ status: string }, { error: string; status: number }];
    expect(head.status).toBe("FAILED");
    expect(reason).toMatchObject({ error: "failed", status: 400 });
  });

  it("an unknown jobId is an error that says what to do", async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: "get_job_result", arguments: { jobId: "job-x" } });
    expect(result.isError).toBe(true);
    expect(textsOf(result)[0]).toMatchObject({ error: "job_not_found" });
  });
});
