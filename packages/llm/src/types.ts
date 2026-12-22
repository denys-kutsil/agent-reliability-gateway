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

export type LlmErrorKind =
  "timeout" | "network" | "rate_limited" | "server" | "client" | "bad_response";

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

  /** The same request may work on another provider or later. */
  get transient(): boolean {
    return this.kind !== "client" && this.kind !== "bad_response";
  }
}

export interface LlmClient {
  chat(request: ChatRequest): Promise<ChatResponse>;
}

/** One line per model call, successful or not. */
export interface LlmAuditEntry {
  at: number;
  taskId: string;
  provider: string;
  model: string;
  outcome: "ok" | LlmErrorKind;
  status?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number | null;
  latencyMs: number;
}

export interface LlmAuditSink {
  record(entry: LlmAuditEntry): Promise<void>;
}
