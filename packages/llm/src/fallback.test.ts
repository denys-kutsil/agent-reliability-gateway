import { FakeClock, InMemoryCircuitStore } from "@arg/core";
import { describe, expect, it } from "vitest";
import { InMemoryLlmAudit } from "./audit.js";
import { FallbackLlmClient, LlmChainError } from "./fallback.js";
import { FallbackMetrics } from "./fallback-metrics.js";
import {
  LlmError,
  type ChatRequest,
  type ChatResponse,
  type LlmClient,
  type LlmErrorKind,
} from "./types.js";

type Behaviour = ChatResponse | Error;

/** A model that answers or fails as the test says, and counts how often it was asked. */
class FakeModel implements LlmClient {
  calls = 0;
  constructor(public behaviour: Behaviour) {}

  async chat(): Promise<ChatResponse> {
    this.calls++;
    if (this.behaviour instanceof Error) throw this.behaviour;
    return this.behaviour;
  }
}

const answer = (provider: string): ChatResponse => ({
  provider,
  model: `${provider}-model`,
  content: "ok",
  toolCalls: [],
  finishReason: "stop",
  usage: { inputTokens: 10, outputTokens: 5 },
  costUsd: 0,
  latencyMs: 1,
});
const fail = (kind: LlmErrorKind, status?: number) => new LlmError(kind, `${kind} failure`, status);

const request: ChatRequest = { taskId: "t1", messages: [{ role: "user", content: "hi" }] };
const BREAKER = { failureThreshold: 3, windowMs: 60_000, cooldownMs: 30_000 };

function setup(gemini: Behaviour, openrouter: Behaviour = answer("openrouter")) {
  const clock = new FakeClock(1_000);
  const models = { gemini: new FakeModel(gemini), openrouter: new FakeModel(openrouter) };
  const audit = new InMemoryLlmAudit();
  const metrics = new FallbackMetrics();
  const client = new FallbackLlmClient({
    providers: [
      { name: "gemini", client: models.gemini },
      { name: "openrouter", client: models.openrouter },
    ],
    circuits: new InMemoryCircuitStore(clock),
    circuitBreaker: BREAKER,
    audit,
    clock,
    metrics,
  });
  return { client, ...models, audit, metrics, clock };
}

/** Fails Gemini enough times to open its circuit. */
async function openGeminiCircuit(s: ReturnType<typeof setup>) {
  for (let i = 0; i < BREAKER.failureThreshold; i++) await s.client.chat(request);
}

describe("FallbackLlmClient", () => {
  it("answers from the first provider and never asks the next one", async () => {
    const s = setup(answer("gemini"));
    await expect(s.client.chat(request)).resolves.toMatchObject({ provider: "gemini" });
    expect(s.openrouter.calls).toBe(0);
    expect(s.metrics.snapshot()).toMatchObject({ answered: 1, fallbackShare: 0 });
  });

  it("answers from OpenRouter when Gemini fails, and the fallback share shows in metrics", async () => {
    const s = setup(fail("server", 503));
    await expect(s.client.chat(request)).resolves.toMatchObject({ provider: "openrouter" });
    expect(s.metrics.snapshot()).toEqual({
      requests: 1,
      answered: 1,
      fallbackAnswers: 1,
      fallbackShare: 1,
      failed: 0,
      providers: {
        gemini: { answered: 0, failed: 1, skipped: 0 },
        openrouter: { answered: 1, failed: 0, skipped: 0 },
      },
    });
  });

  it.each([
    ["timeout", undefined],
    ["network", undefined],
    ["server", 500],
    ["bad_response", undefined],
    ["rate_limited", 429],
    ["auth", 401],
    ["not_found", 404],
  ] as const)("asks the next provider after %s", async (kind, status) => {
    const s = setup(fail(kind, status));
    await expect(s.client.chat(request)).resolves.toMatchObject({ provider: "openrouter" });
  });

  it("does not ask the next provider when the request itself is wrong (400)", async () => {
    const error = fail("client", 400);
    const s = setup(error);
    await expect(s.client.chat(request)).rejects.toBe(error);
    expect(s.openrouter.calls).toBe(0);
    expect(s.metrics.snapshot()).toMatchObject({ requests: 1, answered: 0, failed: 1 });
  });

  it("does not hide a bug in a client behind the fallback", async () => {
    const s = setup(new TypeError("undefined is not a function"));
    await expect(s.client.chat(request)).rejects.toBeInstanceOf(TypeError);
    expect(s.openrouter.calls).toBe(0);
    expect(s.metrics.snapshot()).toMatchObject({ failed: 1 });
  });

  it("opens Gemini's circuit after repeated failures, then skips it without calling it", async () => {
    const s = setup(fail("server", 503));
    await openGeminiCircuit(s);
    expect(s.gemini.calls).toBe(3);

    await expect(s.client.chat(request)).resolves.toMatchObject({ provider: "openrouter" });
    expect(s.gemini.calls).toBe(3);
    // The skip is not silent: an audit line and a counter.
    expect(s.audit.entries).toEqual([
      { at: 1_000, taskId: "t1", provider: "gemini", outcome: "circuit_open", latencyMs: 0 },
    ]);
    expect(s.metrics.snapshot().providers.gemini).toEqual({ answered: 0, failed: 3, skipped: 1 });
  });

  it("after the cooldown sends exactly one probe to Gemini, even with parallel calls", async () => {
    const s = setup(fail("server", 503));
    await openGeminiCircuit(s);
    s.gemini.behaviour = answer("gemini");
    await s.clock.advance(BREAKER.cooldownMs);

    const results = await Promise.all([1, 2, 3].map(() => s.client.chat(request)));
    expect(s.gemini.calls).toBe(4);
    expect(results.map((r) => r.provider).sort()).toEqual(["gemini", "openrouter", "openrouter"]);

    // The probe worked, so the circuit is closed: Gemini is first again.
    await expect(s.client.chat(request)).resolves.toMatchObject({ provider: "gemini" });
    expect(s.gemini.calls).toBe(5);
  });

  it("opens the circuit again when the probe fails", async () => {
    const s = setup(fail("timeout"));
    await openGeminiCircuit(s);
    await s.clock.advance(BREAKER.cooldownMs);

    await s.client.chat(request);
    expect(s.gemini.calls).toBe(4);
    await s.client.chat(request);
    expect(s.gemini.calls).toBe(4);
  });

  it.each(["rate_limited", "auth", "not_found"] as const)(
    "keeps the circuit closed after %s: the provider answered, so it is alive",
    async (kind) => {
      const s = setup(fail(kind));
      for (let i = 0; i < 5; i++) await s.client.chat(request);
      expect(s.gemini.calls).toBe(5);
    },
  );

  it("throws one LlmChainError that lists every attempt when no provider answers", async () => {
    const s = setup(fail("server", 503), fail("timeout"));
    const error = await s.client.chat(request).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LlmChainError);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({
      kind: "unavailable",
      attempts: [
        { provider: "gemini", outcome: "server", status: 503 },
        { provider: "openrouter", outcome: "timeout" },
      ],
    });
    expect(s.metrics.snapshot()).toMatchObject({ requests: 1, answered: 0, failed: 1 });
  });

  it("calls nobody when every circuit is open, and says so", async () => {
    const s = setup(fail("server", 503), fail("server", 502));
    for (let i = 0; i < BREAKER.failureThreshold; i++) {
      await s.client.chat(request).catch(() => undefined);
    }
    const calls = { gemini: s.gemini.calls, openrouter: s.openrouter.calls };

    await expect(s.client.chat(request)).rejects.toMatchObject({
      kind: "unavailable",
      attempts: [
        { provider: "gemini", outcome: "circuit_open" },
        { provider: "openrouter", outcome: "circuit_open" },
      ],
    });
    expect({ gemini: s.gemini.calls, openrouter: s.openrouter.calls }).toEqual(calls);
  });

  it("refuses an empty chain and duplicate provider names", () => {
    const base = {
      circuits: new InMemoryCircuitStore(new FakeClock()),
      circuitBreaker: BREAKER,
      audit: new InMemoryLlmAudit(),
      clock: new FakeClock(),
    };
    const model = new FakeModel(answer("x"));
    expect(() => new FallbackLlmClient({ ...base, providers: [] })).toThrow(/at least one/);
    expect(
      () =>
        new FallbackLlmClient({
          ...base,
          providers: [
            { name: "gemini", client: model },
            { name: "gemini", client: model },
          ],
        }),
    ).toThrow(/twice/);
  });
});
