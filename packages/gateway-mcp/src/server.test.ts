import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { InMemoryAuditSink, FakeUpstream, RouteMetrics, type Upstream } from "@arg/core";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { buildHandler } from "./gateway.js";
import { createGatewayServer, INSTRUCTIONS } from "./server.js";
import { buildStatus } from "./status.js";

const config = parseConfig(`
routes:
  - id: calendar
    match: { host: calendar.example.com, path: "/events*" }
    auth: { header: X-Api-Key, secretRef: "env:CALENDAR_KEY" }
`);

async function connect(upstream: Upstream, audit = new InMemoryAuditSink()) {
  const metrics = new RouteMetrics();
  const handle = buildHandler({
    config,
    upstream,
    audit,
    env: { CALENDAR_KEY: "secret-1" },
    metrics,
  });
  const server = createGatewayServer({
    handle,
    defaultTaskId: "default",
    status: () => buildStatus(config.routes, metrics),
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, audit };
}

const textOf = (result: unknown): string =>
  ((result as { content: { text: string }[] }).content[0] as { text: string }).text;

describe("gateway-mcp http_request", () => {
  it("tells the agent to use only this tool", async () => {
    const { client } = await connect(new FakeUpstream());
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["http_request"]);
  });

  it("adds the key itself and drops the agent's credentials", async () => {
    const upstream = new FakeUpstream();
    const { client, audit } = await connect(upstream);
    const result = await client.callTool({
      name: "http_request",
      arguments: {
        method: "GET",
        url: "https://calendar.example.com/events",
        headers: { Authorization: "Bearer stolen", "X-Api-Key": "agent-guess" },
      },
      _meta: { taskId: "t1" },
    });
    expect(result.isError).toBeUndefined();
    expect(upstream.requests[0]?.headers).toEqual({ "X-Api-Key": "secret-1" });
    expect(audit.entries[0]).toMatchObject({
      taskId: "t1",
      routeId: "calendar",
      outcome: "response",
    });
    expect(JSON.stringify(audit.entries)).not.toContain("secret-1");
  });

  it("denies a call with no rule, audits it and gives a hint", async () => {
    const upstream = new FakeUpstream();
    const { client, audit } = await connect(upstream);
    const result = await client.callTool({
      name: "http_request",
      arguments: { method: "GET", url: "https://other.example.com/x" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("no_route");
    expect(textOf(result)).toContain("hint");
    expect(upstream.requests).toHaveLength(0);
    expect(audit.entries[0]).toMatchObject({ outcome: "denied", endedAt: "route" });
  });

  it("explains a permanent provider error", async () => {
    const upstream = new FakeUpstream().enqueue({
      kind: "response",
      status: 400,
      headers: {},
      body: "bad",
    });
    const { client } = await connect(upstream);
    const result = await client.callTool({
      name: "http_request",
      arguments: { method: "POST", url: "https://calendar.example.com/events", body: "{}" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("400");
  });

  it("shows the agent its own requests in gateway://status, without secrets", async () => {
    const { client } = await connect(new FakeUpstream());
    await client.callTool({
      name: "http_request",
      arguments: { method: "GET", url: "https://calendar.example.com/events" },
    });
    await client.callTool({
      name: "http_request",
      arguments: { method: "GET", url: "https://other.example.com/x" },
    });
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(["gateway://status"]);
    const read = await client.readResource({ uri: "gateway://status" });
    const text = (read.contents[0] as { text: string }).text;
    const status = JSON.parse(text) as {
      routes: { id: string; authHeader?: string }[];
      stats: { routeId: string; calls: number; successes: number }[];
    };
    expect(status.routes[0]).toMatchObject({ id: "calendar", authHeader: "X-Api-Key" });
    expect(status.stats.find((s) => s.routeId === "calendar")).toMatchObject({
      calls: 1,
      successes: 1,
    });
    expect(status.stats.find((s) => s.routeId === "(no route)")?.calls).toBe(1);
    expect(text).not.toContain("secret-1");
    expect(text).not.toContain("CALENDAR_KEY");
  });
});
