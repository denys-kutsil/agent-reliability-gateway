export const packageName = "@arg/llm" as const;
export { InMemoryLlmAudit } from "./audit.js";
export {
  circuitKeyOf,
  FallbackLlmClient,
  LlmChainError,
  type ChainAttempt,
  type ChainProvider,
  type FallbackLlmClientConfig,
} from "./fallback.js";
export { FallbackMetrics, type FallbackStats, type ProviderStats } from "./fallback-metrics.js";
export { FALLBACK_POLICY, type FallbackRule } from "./fallback-policy.js";
export {
  createLlmChain,
  llmConfigSchema,
  LlmConfigError,
  parseLlmConfig,
  type LlmChainDeps,
  type LlmConfig,
} from "./llm-config.js";
export { OpenAiCompatibleClient, type OpenAiCompatibleConfig } from "./openai-compatible.js";
export { costUsd, type ModelPrice, type PriceTable } from "./pricing.js";
export {
  MAX_REPAIR_ATTEMPTS,
  REPAIR_ERROR_MAX_CHARS,
  repairPrompt,
  type InvalidAnswerKind,
} from "./repair-policy.js";
export {
  chatStructured,
  jsonSchemaOf,
  parseStructured,
  type ParseResult,
  type StructuredRequest,
  type StructuredResult,
} from "./structured-output.js";
export * from "./types.js";
