# ADR-018: LLM fallback chain and its policy

Status: accepted.

## Context

The LLM agent must keep working when one model provider is down, slow or out of free quota (ARG-31).
Gemini and OpenRouter speak the same OpenAI-compatible API (ADR-017), so one can stand in for the
other. A dead provider should be skipped at once, not waited for until its timeout.

## Decision

- **`FallbackLlmClient`** in `packages/llm` asks the providers in order and returns the first
  answer. It is an `LlmClient` itself, so the agent does not know there is a chain.
- **A model call has no side effects.** It only proposes an action; the gateway carries it out. So
  asking another provider after a timeout is safe, which the gateway never allows for a write. The
  price: a provider may bill a call whose answer we did not wait for.
- **The policy is one table**, `FALLBACK_POLICY` (`fallback-policy.ts`). `satisfies` makes a new
  error kind a compile error until it has a row.

  | Failure                                    | Next provider? | Counts for its circuit? |
  | ------------------------------------------ | -------------- | ----------------------- |
  | timeout, network, 5xx, broken answer       | yes            | yes (provider is down)  |
  | 429                                        | yes            | no (alive, busy)        |
  | 401/403 (`auth`), 404 (`not_found`)        | yes            | no (alive, our config)  |
  | other 4xx (`client`): the request is wrong | no, error out  | no                      |

  The Linear issue named only 429, 5xx and timeout. A bad key or an unknown model name is a problem
  of our config for one provider, not of the request, so another provider can answer; a broken
  answer is the provider's fault. 429 and the config errors answer fast, so they do not open the
  circuit, the same rule as the gateway (an answer below 500 means the provider is alive).

- **Error kinds.** `LlmError` gets `auth`, `not_found` and `unavailable`. The `transient` flag of
  ADR-017 is removed: the table is the one place that says what an error means for the chain.
- **Circuit breaker from the core.** The chain uses the core `CircuitStore` (in memory or DynamoDB)
  with keys `llm:<provider>`, so the rules (open after N failures, exactly one probe after the
  cooldown) are not written twice. Every call ends in `recordSuccess` or `recordFailure`, or a probe
  would keep the circuit half open.
- **No silent path.** A provider skipped because its circuit is open gets an audit line
  (`outcome: circuit_open`, no model) and a counter. When no provider answers, the chain throws one
  `LlmChainError` (kind `unavailable`) that lists every attempt. An error that is not an `LlmError`
  is a bug in our code and is rethrown at once: a fallback must not hide it.
- **Metrics.** `FallbackMetrics`: requests, answers, answers from a fallback provider and their
  share, failed requests, and per provider answered, failed and skipped.
- **Config.** `llm.yaml` (`llm.example.yaml`, parsed by `parseLlmConfig` in `packages/llm`): the
  providers in order, each with `baseUrl`, `model`, `apiKeyEnv` (the name of the variable, never the
  key), optional `timeoutMs` and `prices`, plus one `circuitBreaker`. Its schema is the core's
  `circuitBreakerSchema`, exported for this. `createLlmChain` builds the chain; a key that is not
  set is an error naming the variable, not a provider quietly left out.

## Not done here

- Keys from SSM (`ssm:/path`): only environment variables. The gateway's secret resolver lives in
  `gateway-mcp`, which the agent side should not import.
- No `CircuitOpened` alert event for LLM providers; the failure is in the audit and the metrics.
- No overall deadline: with two providers the worst case is the sum of their timeouts.
- The circuit breaker settings are one for all providers.
- `.env.example` is not updated with `GEMINI_API_KEY` and `OPENROUTER_API_KEY` (the file is not
  readable for the agent that wrote this); `llm.example.yaml` names them.
