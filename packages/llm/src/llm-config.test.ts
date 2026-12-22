import { readFileSync } from "node:fs";
import { FakeClock, InMemoryCircuitStore } from "@arg/core";
import { describe, expect, it } from "vitest";
import { InMemoryLlmAudit } from "./audit.js";
import { FallbackMetrics } from "./fallback-metrics.js";
import { createLlmChain, LlmConfigError, parseLlmConfig } from "./llm-config.js";

const exampleText = readFileSync(new URL("../../../llm.example.yaml", import.meta.url), "utf8");

const valid = `
providers:
  - { name: gemini, baseUrl: "https://gemini.example/v1", model: g-1, apiKeyEnv: GEMINI_API_KEY,
      prices: { g-1: { inputPerMillion: 1, outputPerMillion: 2 } } }
  - { name: openrouter, baseUrl: "https://openrouter.example/v1", model: o-1, apiKeyEnv: OPENROUTER_API_KEY }
circuitBreaker: { failureThreshold: 3, windowMs: 60000, cooldownMs: 30000 }
`;

function problemsOf(text: string): string[] {
  try {
    parseLlmConfig(text);
  } catch (error) {
    if (error instanceof LlmConfigError) return error.problems;
    throw error;
  }
  throw new Error("expected an LlmConfigError");
}

describe("parseLlmConfig", () => {
  it("accepts llm.example.yaml, so the documented example never goes stale", () => {
    const config = parseLlmConfig(exampleText);
    expect(config.providers.map((p) => p.name)).toEqual(["gemini", "openrouter"]);
    expect(config.providers.map((p) => p.apiKeyEnv)).toEqual([
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
    ]);
  });

  it("defaults prices to none, so cost stays unknown instead of 0", () => {
    expect(parseLlmConfig(valid).providers[1]?.prices).toEqual({});
  });

  it("names every problem with its place", () => {
    const problems = problemsOf(`
providers:
  - { name: a, baseUrl: "ftp://x", model: m, apiKeyEnv: "not a name" }
  - { name: a, baseUrl: "https://x", model: m, apiKeyEnv: K, apiKey: "sk-123" }
`);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^providers\[0\]\.baseUrl: /),
        "providers[0].apiKeyEnv: must be the name of an environment variable",
        expect.stringMatching(/^providers\[1\]: Unrecognized key: "apiKey"/),
        expect.stringMatching(/^circuitBreaker: /),
      ]),
    );
  });

  it("refuses an empty chain and a name used twice", () => {
    expect(
      problemsOf(
        "providers: []\ncircuitBreaker: { failureThreshold: 1, windowMs: 1, cooldownMs: 1 }",
      ),
    ).toEqual(["providers: needs at least one provider"]);
    const twice = valid.replace("name: openrouter", "name: gemini");
    expect(problemsOf(twice)).toEqual([
      'providers[1].name: "gemini" is already used by another provider',
    ]);
  });

  it("reports broken YAML as a config error", () => {
    expect(problemsOf("providers: [")[0]).toMatch(/^not valid YAML/);
  });
});

describe("createLlmChain", () => {
  const deps = () => {
    const clock = new FakeClock(1_000);
    return {
      clock,
      circuits: new InMemoryCircuitStore(clock),
      audit: new InMemoryLlmAudit(),
      metrics: new FallbackMetrics(),
    };
  };

  it("names every missing key and builds nothing", () => {
    expect(() => createLlmChain(parseLlmConfig(valid), { ...deps(), env: {} })).toThrow(
      new LlmConfigError([
        'provider "gemini": environment variable GEMINI_API_KEY is not set',
        'provider "openrouter": environment variable OPENROUTER_API_KEY is not set',
      ]),
    );
  });

  it("end to end: Gemini answers 503, OpenRouter answers, each with its own key", async () => {
    const seen: { host: string; auth: string | null }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      seen.push({ host: url.host, auth: new Headers(init?.headers).get("authorization") });
      if (url.host === "gemini.example") return new Response("overloaded", { status: 503 });
      return Response.json({
        model: "o-1",
        choices: [{ finish_reason: "stop", message: { content: "hello" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      });
    };
    const d = deps();
    const chain = createLlmChain(parseLlmConfig(valid), {
      ...d,
      env: { GEMINI_API_KEY: "g-key", OPENROUTER_API_KEY: "o-key" },
      fetch: fakeFetch,
    });

    const res = await chain.chat({ taskId: "t1", messages: [{ role: "user", content: "hi" }] });

    expect(res).toMatchObject({ provider: "openrouter", content: "hello", costUsd: null });
    expect(seen).toEqual([
      { host: "gemini.example", auth: "Bearer g-key" },
      { host: "openrouter.example", auth: "Bearer o-key" },
    ]);
    // Each real call is audited by its adapter.
    expect(d.audit.entries.map((e) => [e.provider, e.outcome])).toEqual([
      ["gemini", "server"],
      ["openrouter", "ok"],
    ]);
    expect(d.metrics.snapshot()).toMatchObject({ fallbackAnswers: 1, fallbackShare: 1 });
  });
});
