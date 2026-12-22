/**
 * The agent's side of the system: how it talks to a model. The gateway never imports this; it
 * guards calls to external HTTP APIs, not calls to the model.
 */

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON text as the model wrote it. Parsing and repair belong to the structured-output layer. */
  arguments: string;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  /** Task the call belongs to; it goes into the audit so tokens and dollars can be summed per task. */
  taskId: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  /** Ask for a JSON answer that matches this JSON Schema. */
  responseFormat?: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxOutputTokens?: number;
  /** Overrides the client's default timeout for this call. */
  timeoutMs?: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ChatResponse {
  provider: string;
  /** The model that answered, as the provider reports it. */
  model: string;
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string;
  usage: TokenUsage;
  /** Null when the model has no entry in the price table: unknown, never guessed as zero. */
  costUsd: number | null;
  latencyMs: number;
}

/**
 * Why a model call failed. What each kind means for the fallback chain is in one table,
 * `FALLBACK_POLICY` in `fallback-policy.ts`.
 * - `auth`: 401 or 403, the key for this provider is wrong or lacks access.
 * - `not_found`: 404, this provider does not know the model or the URL.
 * - `client`: any other 4xx, the request itself is wrong.
 * - `unavailable`: a fallback chain found no provider that could answer.
 */
export type LlmErrorKind =
  | "timeout"
  | "network"
  | "rate_limited"
  | "server"
  | "auth"
  | "not_found"
  | "client"
  | "bad_response"
  | "unavailable";

/** A failed model call. `kind` is what a fallback chain needs to decide the next step. */
export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export interface LlmClient {
  chat(request: ChatRequest): Promise<ChatResponse>;
}

/**
 * One line per model call, successful or not, and one per provider a fallback chain skipped
 * because its circuit was open (`circuit_open`, no `model`: nothing was called).
 */
export interface LlmAuditEntry {
  at: number;
  taskId: string;
  provider: string;
  model?: string;
  outcome: "ok" | LlmErrorKind | "circuit_open";
  status?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number | null;
  latencyMs: number;
}

export interface LlmAuditSink {
  record(entry: LlmAuditEntry): Promise<void>;
}
