import type { Clock } from "@arg/core";
import { costUsd, type PriceTable } from "./pricing.js";
import {
  LlmError,
  type ChatRequest,
  type ChatResponse,
  type LlmAuditEntry,
  type LlmAuditSink,
  type LlmClient,
  type ToolCall,
} from "./types.js";

export interface OpenAiCompatibleConfig {
  /** Label for the audit and metrics, e.g. "gemini" or "openrouter". */
  provider: string;
  /** Up to and including the version, e.g. https://openrouter.ai/api/v1 */
  baseUrl: string;
  model: string;
  /** Read from the environment or SSM by whoever builds the client; never written to config. */
  apiKey: string;
  prices: PriceTable;
  audit: LlmAuditSink;
  clock: Clock;
  defaultTimeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Gemini, OpenRouter and OpenAI all accept the same `/chat/completions` request, so switching
 * provider is a different baseUrl, key and model, not different code.
 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly #config: OpenAiCompatibleConfig;
  readonly #fetch: typeof fetch;

  constructor(config: OpenAiCompatibleConfig) {
    this.#config = config;
    this.#fetch = config.fetch ?? fetch;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const { provider, model, clock } = this.#config;
    const started = clock.now();
    const entry = (
      rest: Pick<LlmAuditEntry, "outcome"> & Partial<LlmAuditEntry>,
    ): LlmAuditEntry => ({
      at: started,
      taskId: request.taskId,
      provider,
      model,
      latencyMs: clock.now() - started,
      ...rest,
    });

    try {
      const response = await this.#send(request);
      const result = { ...response, latencyMs: clock.now() - started };
      await this.#audit(
        entry({
          outcome: "ok",
          model: result.model,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          costUsd: result.costUsd,
        }),
      );
      return result;
    } catch (error) {
      const failure = toLlmError(error);
      await this.#audit(entry({ outcome: failure.kind, status: failure.status }));
      throw failure;
    }
  }

  async #send(request: ChatRequest): Promise<Omit<ChatResponse, "latencyMs">> {
    const { baseUrl, apiKey, model, provider, prices } = this.#config;
    const timeoutMs = request.timeoutMs ?? this.#config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    const res = await this.#fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(requestBody(model, request)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await httpError(res);

    const body = (await res.json()) as WireResponse;
    const choice = body.choices?.[0];
    if (!choice?.message) throw new LlmError("bad_response", "response has no choices");

    // Some providers omit `usage`. Then the tokens are unknown, so the cost is null, not 0.
    const usage = body.usage
      ? {
          inputTokens: body.usage.prompt_tokens ?? 0,
          outputTokens: body.usage.completion_tokens ?? 0,
        }
      : undefined;
    const answered = body.model ?? model;
    return {
      provider,
      model: answered,
      content: choice.message.content ?? null,
      toolCalls: (choice.message.tool_calls ?? []).map(toToolCall),
      finishReason: choice.finish_reason ?? "unknown",
      usage: usage ?? { inputTokens: 0, outputTokens: 0 },
      costUsd: usage ? costUsd(prices, answered, usage.inputTokens, usage.outputTokens) : null,
    };
  }

  /** An audit sink that fails must not turn a good model answer into an error. */
  async #audit(entry: LlmAuditEntry): Promise<void> {
    try {
      await this.#config.audit.record(entry);
    } catch {
      // Nothing to do here: the call result matters more than its audit line.
    }
  }
}

interface WireResponse {
  model?: string;
  choices?: {
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function requestBody(model: string, request: ChatRequest): Record<string, unknown> {
  return {
    model,
    messages: request.messages.map((m) => {
      if (m.role === "tool")
        return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
      if (m.role === "assistant") {
        return {
          role: "assistant",
          content: m.content,
          ...(m.toolCalls?.length && {
            tool_calls: m.toolCalls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: c.arguments },
            })),
          }),
        };
      }
      return m;
    }),
    ...(request.tools?.length && {
      tools: request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
    }),
    ...(request.responseFormat && {
      response_format: {
        type: "json_schema",
        json_schema: {
          name: request.responseFormat.name,
          schema: request.responseFormat.schema,
          strict: true,
        },
      },
    }),
    ...(request.temperature !== undefined && { temperature: request.temperature }),
    ...(request.maxOutputTokens !== undefined && { max_tokens: request.maxOutputTokens }),
  };
}

function toToolCall(c: { id: string; function: { name: string; arguments: string } }): ToolCall {
  return { id: c.id, name: c.function.name, arguments: c.function.arguments };
}

async function httpError(res: Response): Promise<LlmError> {
  const detail = (await res.text().catch(() => "")).slice(0, 200);
  const message = `HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
  if (res.status === 429) {
    return new LlmError("rate_limited", message, 429, retryAfterMs(res.headers.get("retry-after")));
  }
  if (res.status >= 500) return new LlmError("server", message, res.status);
  // These two say "this provider, as we configured it, cannot answer", not "the request is wrong",
  // so the fallback chain may ask the next provider.
  if (res.status === 401 || res.status === 403) return new LlmError("auth", message, res.status);
  if (res.status === 404) return new LlmError("not_found", message, res.status);
  return new LlmError("client", message, res.status);
}

/** Retry-After in seconds; an HTTP date is rare for model APIs and treated as unknown. */
function retryAfterMs(value: string | null): number | undefined {
  const seconds = value === null ? NaN : Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function toLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error;
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return new LlmError("timeout", "model call timed out");
  }
  if (error instanceof SyntaxError) return new LlmError("bad_response", "response is not JSON");
  return new LlmError("network", error instanceof Error ? error.message : String(error));
}
