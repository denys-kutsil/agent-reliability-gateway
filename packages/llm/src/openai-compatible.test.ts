import { FakeClock } from "@arg/core";
import { describe, expect, it } from "vitest";
import { InMemoryLlmAudit } from "./audit.js";
import { OpenAiCompatibleClient, type OpenAiCompatibleConfig } from "./openai-compatible.js";
import { LlmError, type ChatRequest, type LlmAuditSink } from "./types.js";

const prices = { "m-1": { inputPerMillion: 1, outputPerMillion: 4 } };
const request: ChatRequest = { taskId: "t1", messages: [{ role: "user", content: "hi" }] };

const okBody = {
  model: "m-1",
  choices: [{ finish_reason: "stop", message: { content: "hello" } }],
  usage: { prompt_tokens: 1000, completion_tokens: 250 },
};

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), init);
}

function setup(
  fetchImpl: typeof fetch,
  extra: Partial<OpenAiCompatibleConfig> = {},
): { client: OpenAiCompatibleClient; audit: InMemoryLlmAudit } {
  const audit = new InMemoryLlmAudit();
  const clock = new FakeClock(1000);
  // Each fetch moves the clock, so latency is not always 0.
  const wrapped: typeof fetch = async (...args) => {
    const res = await fetchImpl(...args);
    await clock.advance(120);
    return res;
  };
  const client = new OpenAiCompatibleClient({
    provider: "test",
    baseUrl: "https://llm.example/v1/",
    model: "m-1",
    apiKey: "secret",
    prices,
    audit,
    clock,
    fetch: wrapped,
    ...extra,
  });
  return { client, audit };
}

describe("OpenAiCompatibleClient", () => {
  it("returns tokens, cost and latency, and audits the call", async () => {
    const { client, audit } = setup(async () => json(okBody));
    const res = await client.chat(request);

    expect(res).toMatchObject({
      provider: "test",
      model: "m-1",
      content: "hello",
      usage: { inputTokens: 1000, outputTokens: 250 },
      latencyMs: 120,
    });
    expect(res.costUsd).toBeCloseTo(0.002, 10); // 1000*1/M + 250*4/M
    expect(audit.entries).toEqual([
      {
        at: 1000,
        taskId: "t1",
        provider: "test",
        model: "m-1",
        outcome: "ok",
        inputTokens: 1000,
        outputTokens: 250,
        costUsd: res.costUsd,
        latencyMs: 120,
      },
    ]);
  });

  it("sends the key, the tools and the JSON schema in the OpenAI format", async () => {
    let url = "";
    let init: RequestInit = {};
    const { client } = setup(async (u, i) => {
      url = String(u);
      init = i ?? {};
      return json(okBody);
    });
    await client.chat({
      ...request,
      tools: [{ name: "http_request", description: "d", parameters: { type: "object" } }],
      responseFormat: { name: "plan", schema: { type: "object" } },
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "c1", name: "http_request", arguments: "{}" }],
        },
        { role: "tool", toolCallId: "c1", content: "{}" },
      ],
      maxOutputTokens: 100,
    });

    expect(url).toBe("https://llm.example/v1/chat/completions");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer secret");
    const body = JSON.parse(String(init.body));
    expect(body.tools[0]).toEqual({
      type: "function",
      function: { name: "http_request", description: "d", parameters: { type: "object" } },
    });
    expect(body.response_format.type).toBe("json_schema");
    expect(body.max_tokens).toBe(100);
    expect(body.messages[1].tool_calls[0]).toEqual({
      id: "c1",
      type: "function",
      function: { name: "http_request", arguments: "{}" },
    });
    expect(body.messages[2]).toEqual({ role: "tool", tool_call_id: "c1", content: "{}" });
  });

  it("returns tool calls with the arguments as raw text", async () => {
    const { client } = setup(async () =>
      json({
        ...okBody,
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [{ id: "c1", function: { name: "http_request", arguments: '{"a":1' } }],
            },
          },
        ],
      }),
    );
    const res = await client.chat(request);
    expect(res.toolCalls).toEqual([{ id: "c1", name: "http_request", arguments: '{"a":1' }]);
    expect(res.finishReason).toBe("tool_calls");
  });

  it("reports a null cost for a model missing from the price table", async () => {
    const { client, audit } = setup(async () => json({ ...okBody, model: "unpriced" }));
    const res = await client.chat(request);
    expect(res.costUsd).toBeNull();
    expect(audit.entries[0]?.costUsd).toBeNull();
  });

  it("maps 429 to rate_limited with Retry-After, and audits it", async () => {
    const { client, audit } = setup(async () =>
      json({ error: "slow down" }, { status: 429, headers: { "retry-after": "7" } }),
    );
    const error = await client.chat(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({
      kind: "rate_limited",
      status: 429,
      retryAfterMs: 7000,
      transient: true,
    });
    expect(audit.entries[0]).toMatchObject({
      outcome: "rate_limited",
      status: 429,
      latencyMs: 120,
    });
  });

  it("maps 5xx to server (transient) and other 4xx to client (not transient)", async () => {
    const server = setup(async () => new Response("boom", { status: 503 }));
    await expect(server.client.chat(request)).rejects.toMatchObject({
      kind: "server",
      transient: true,
    });

    const client4xx = setup(async () => new Response("bad key", { status: 401 }));
    await expect(client4xx.client.chat(request)).rejects.toMatchObject({
      kind: "client",
      status: 401,
      transient: false,
    });
  });

  it("maps a timeout and a network failure", async () => {
    const slow = setup(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    await expect(slow.client.chat({ ...request, timeoutMs: 20 })).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(slow.audit.entries[0]?.outcome).toBe("timeout");

    const down = setup(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(down.client.chat(request)).rejects.toMatchObject({ kind: "network" });
  });

  it("treats a body without choices or not JSON as bad_response", async () => {
    const empty = setup(async () => json({ choices: [] }));
    await expect(empty.client.chat(request)).rejects.toMatchObject({
      kind: "bad_response",
      transient: false,
    });

    const html = setup(async () => new Response("<html>", { status: 200 }));
    await expect(html.client.chat(request)).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("still returns the answer when the audit sink fails", async () => {
    const audit: LlmAuditSink = {
      record: async () => {
        throw new Error("disk full");
      },
    };
    const { client } = setup(async () => json(okBody), { audit });
    await expect(client.chat(request)).resolves.toMatchObject({ content: "hello" });
  });
});
