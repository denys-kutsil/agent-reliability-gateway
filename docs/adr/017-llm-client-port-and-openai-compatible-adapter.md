# ADR-017: `LlmClient` port and one OpenAI-compatible adapter

Status: accepted. Error kinds and the `transient` flag changed by ADR-018.

## Context

The LLM agent (Run D) needs a model. Gemini and OpenRouter both accept the OpenAI
`/chat/completions` request, and we want to switch between them, and later fall back from one to the
other, without code changes.

## Decision

- **Where.** New package `packages/llm`, the agent's side. The core and `gateway-mcp` must not
  import it (dependency-cruiser rule `core-and-gateway-not-to-llm`, and ESLint for the core). The
  gateway guards calls to HTTP APIs; it never calls a model.
- **Port.** `LlmClient.chat(request)`: messages, tools (JSON Schema), optional `responseFormat`,
  timeout. The answer has content, tool calls (arguments stay raw text, so the structured-output
  layer of ARG-32 owns parsing and repair), token usage, cost and latency.
- **One adapter** for every OpenAI-compatible API: different `baseUrl`, key and model, same code.
  The key is passed in by whoever builds the client (env or SSM), never read from config.
- **Cost** is `tokens x price per million`, input and output apart, from a price table in config. A
  model missing from the table, or an answer without `usage`, gives `costUsd: null`: unknown is not
  free. The table has no defaults in code, because prices change and are easy to get wrong.
- **Errors** are `LlmError` with a `kind` (`timeout`, `network`, `rate_limited`, `server`, `client`,
  `bad_response`), the status and `Retry-After`. `transient` is true for the first four, so the
  fallback chain (ARG-31) can decide from the error alone. The adapter itself does not retry.
- **Audit.** Every call, successful or failed, writes one `LlmAuditEntry` (task, provider, model,
  outcome, tokens, cost, latency) to an `LlmAuditSink`. A sink that throws never changes the result
  of the call. The LLM audit has its own entry type: the gateway's `AuditEntry` is about HTTP method
  and host, which a model call does not have.

## Not done here

- Persistent sink (S3, file) for LLM audit: only the in-memory sink exists.
- Budget accounting of LLM cost per task (ARG-14 counted calls; adding model cost comes with the
  agent in ARG-17).
- Fallback chain, structured output and evals: ARG-31, ARG-32, ARG-33.
