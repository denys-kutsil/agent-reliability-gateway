import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { InMemoryAuditSink, FakeUpstream, type Upstream } from "@arg/core";
import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";
import { buildHandler } from "./gateway.js";
import { createGatewayServer, INSTRUCTIONS } from "./server.js";

const config = parseConfig(`
routes:
  - id: calendar
    match: { host: calendar.example.com, path: "/events*" }
    auth: { header: X-Api-Key, secretRef: "env:CALENDAR_KEY" }
`);

async function connect(upstream: Upstream, audit = new InMemoryAuditSink()) {
  const handle = buildHandler({ config, upstream, audit, env: { CALENDAR_KEY: "secret-1" } });
  const server = createGatewayServer({ handle, defaultTaskId: "default" });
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
});
