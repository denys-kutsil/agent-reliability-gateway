import { circuitBreakerSchema, type CircuitStore, type Clock } from "@arg/core";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import { FallbackLlmClient } from "./fallback.js";
import type { FallbackMetrics } from "./fallback-metrics.js";
import { OpenAiCompatibleClient } from "./openai-compatible.js";
import type { LlmAuditSink } from "./types.js";

/**
 * `llm.yaml`: which models the LLM agent asks, in order (`llm.example.yaml` documents it). Keys
 * are never in the file, only the name of the environment variable that holds each one.
 */
const priceSchema = z
  .object({
    inputPerMillion: z.number().nonnegative(),
    outputPerMillion: z.number().nonnegative(),
  })
  .strict();

const providerSchema = z
  .object({
    name: z.string().min(1),
    baseUrl: z.url({ protocol: /^https?$/ }),
    model: z.string().min(1),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be the name of an environment variable"),
    timeoutMs: z.number().int().positive().optional(),
    prices: z.record(z.string(), priceSchema).default({}),
  })
  .strict();

export const llmConfigSchema = z
  .object({
    providers: z.array(providerSchema).min(1, "needs at least one provider"),
    circuitBreaker: circuitBreakerSchema,
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.providers.forEach((provider, i) => {
      if (seen.has(provider.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["providers", i, "name"],
          message: `"${provider.name}" is already used by another provider`,
        });
      }
      seen.add(provider.name);
    });
  });

export type LlmConfig = z.infer<typeof llmConfigSchema>;

/** The LLM config is wrong or its keys are missing. The message names every problem. */
export class LlmConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid llm.yaml:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "LlmConfigError";
  }
}

/** Text of `llm.yaml` -> checked config. An unknown key is an error, not something to skip. */
export function parseLlmConfig(text: string): LlmConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text) ?? {};
  } catch (error) {
    if (error instanceof YAMLParseError) {
      throw new LlmConfigError([`not valid YAML: ${error.message.split("\n")[0] ?? ""}`]);
    }
    throw error;
  }
  const result = llmConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new LlmConfigError(
      result.error.issues.map((i) => `${z.core.toDotPath(i.path) || "(top level)"}: ${i.message}`),
    );
  }
  return result.data;
}

export interface LlmChainDeps {
  /** Where the keys are read from, usually `process.env`. */
  env: Readonly<Record<string, string | undefined>>;
  circuits: CircuitStore;
  audit: LlmAuditSink;
  clock: Clock;
  metrics?: FallbackMetrics;
  /** For tests. */
  fetch?: typeof fetch;
}

/**
 * Builds the fallback chain from the config. A provider whose key is not set is an error naming
 * the variable: skipping it would quietly leave the agent with fewer models than configured.
 */
export function createLlmChain(config: LlmConfig, deps: LlmChainDeps): FallbackLlmClient {
  const missing = config.providers.filter((p) => !deps.env[p.apiKeyEnv]);
  if (missing.length > 0) {
    throw new LlmConfigError(
      missing.map((p) => `provider "${p.name}": environment variable ${p.apiKeyEnv} is not set`),
    );
  }
  const providers = config.providers.map((p) => ({
    name: p.name,
    client: new OpenAiCompatibleClient({
      provider: p.name,
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey: deps.env[p.apiKeyEnv] ?? "",
      prices: p.prices,
      audit: deps.audit,
      clock: deps.clock,
      ...(p.timeoutMs !== undefined && { defaultTimeoutMs: p.timeoutMs }),
      ...(deps.fetch && { fetch: deps.fetch }),
    }),
  }));
  return new FallbackLlmClient({
    providers,
    circuits: deps.circuits,
    circuitBreaker: config.circuitBreaker,
    audit: deps.audit,
    clock: deps.clock,
    ...(deps.metrics && { metrics: deps.metrics }),
  });
}
