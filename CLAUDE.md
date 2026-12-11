# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this
repository.

## Status

The repository is in Stage 1: monorepo scaffold, CI, local mode, AWS account setup with an
empty-then-growing CDK stack, and the three mock providers (`packages/providers-mock`, local server
and Lambda with a Function URL) exist; `packages/core` is still a placeholder and the gateway itself
is not written yet. Fault injection (ARG-04) is written in
`packages/providers-mock/src/faults/faults.ts`. Runs A, B and C (ARG-05, ARG-11) are in
`packages/agent`; their hypotheses and results are in `experiments/README.md`. The NestJS
control-plane skeleton (ARG-48) is in `packages/control-plane` (Prisma, Terminus `/health`). Next:
Stage 2, the gateway core. Everything below describes the intended design from the project plan.
Work is tracked as numbered issues (ARG-nn) in Linear (workspace "Agent Reliability Gateway",
https://linear.app/agent-reliability-gateway), which is the source of truth for tasks and acceptance
criteria. Read the issue before implementing anything.

## What this is

A personal research project with a reference implementation, not a product and not a competitor to
Kong or Temporal. An MCP gateway sits between an AI agent and unreliable external HTTP APIs. The
model decides what to do; the gateway guarantees it is done safely, however the model behaves. The
project is also an experiment: the same agent tasks run with and without the gateway under injected
faults, and the numbers (duplicate actions, success rate, p95, calls per task) are the main output.

Guarantees: argument validation, idempotency, retries with backoff, reconcile after write timeouts,
rate limits, circuit breaker, per-task budgets, audit.

## Commands

Stack: pnpm workspaces monorepo, TypeScript strict, Node 22, Vitest. Before finishing any task these
must be green:

```
# eslint + prettier + import boundaries (pnpm deps:check, dependency-cruiser)
pnpm lint
pnpm typecheck
pnpm test
```

Local mode (needs Docker, no AWS account and no keys):

```
# install, docker compose up, wait for healthchecks,
# create DynamoDB tables and Postgres schema; safe to re-run
pnpm run setup
# checks Node, Docker, free ports (5432, 8000) and says what to fix
pnpm run doctor
```

Always use `pnpm run setup` and `pnpm run doctor`: bare `pnpm setup` and `pnpm doctor` are built-in
pnpm commands and do not run these scripts (`pnpm setup` edits the shell profile). Local
infrastructure is defined in `docker-compose.yml` (PostgreSQL with pgvector, DynamoDB Local);
defaults are in `scripts/config.mjs`, overridable via `.env`.

AWS (real account, Free plan; never as root): work under the SSO profile, e.g.
`AWS_PROFILE=my-project`. The bare `default` profile is intentionally not logged in.

```
AWS_PROFILE=my-project pnpm deploy:aws    # cdk deploy of packages/infra
# cdk destroy; removes the stack, not the CDK bootstrap resources
AWS_PROFILE=my-project pnpm destroy:aws
# unsigned request gets 403; SigV4-signed create + find by clientRef works
AWS_PROFILE=my-project pnpm smoke:aws
```

`pnpm deploy` is also a pnpm built-in, so scripts call `pnpm --filter @arg/infra run deploy`; always
use the `:aws` scripts. `cdk bootstrap` was run once for account/region `us-east-1`.

Mock providers (Calendar, Email, CRM), local HTTP server on port 8081 (`/calendar`, `/email`,
`/crm`):

```
pnpm mock                       # state in memory, no Docker needed
# state in DynamoDB Local (table arg_mock_state; run `pnpm run setup` first)
pnpm mock --state=dynamodb
# fault injection: none (default), low, high, outage; also env MOCK_FAULT_PROFILE
pnpm mock --faults=high
```

Fault injection is seeded by the `x-request-id` header plus optional `x-attempt` (so a retry can
draw a different outcome); a request can override the profile with `x-fault-profile`. `outage`
starts at the first request and lasts 2 minutes.

Demo (no Docker, no AWS, no keys, about 5 seconds): 30 tasks under the `high` profile without the
gateway (A) and through it (C), a results table and the gateway's per-route metrics. A small
illustration, not an experiment:

```
pnpm demo
# smaller or other profile
pnpm --filter @arg/agent run demo --tasks=20 --profile=low
```

Experiment runs A (no gateway, naive retries), B (retries only) and C (retries + idempotency +
reconcile); they start the mock providers in-process, no Docker. B and C send the same agent's
requests through the core pipeline:

```
# 200 tasks x profiles low,high -> experiments/{A,B,C}/*.jsonl
pnpm experiment:a
pnpm experiment:b
pnpm experiment:c
pnpm --filter @arg/agent run start --config=C --tasks=50 --profiles=high   # smaller run
# tests of one package; add a file name to run one test file
pnpm --filter @arg/agent test
```

Control plane (NestJS, needs Postgres from `pnpm run setup`; no `.env` required):

```
# http://127.0.0.1:3000/health
# the PORT, HOST, DATABASE_URL and NODE_ENV variables override the defaults
pnpm control-plane
# after editing prisma/schema.prisma (also runs on pnpm install); the client is not committed
pnpm --filter @arg/control-plane exec prisma generate
```

The control plane validates its environment at startup (`src/config/env.ts`) and exits with a short
message naming the bad variable. `DATABASE_URL` is required only when `NODE_ENV=production`.

Planned, not yet present (Stage 1 and later): `pnpm demo:llm`, `pnpm ingest`, `pnpm eval`. Add exact
commands here, including how to run a single test, once the tooling exists. LLM evals and retrieval
evals are run manually, not in CI.

## Architecture

Ports and adapters.

- `packages/core` is pure logic: types, ports, pipeline, in-memory adapters. It must never import
  the AWS SDK, databases, HTTP frameworks or any other infrastructure code.
- Infrastructure (DynamoDB, SQS, S3, EventBridge, Postgres) lives in adapters injected through
  ports. In the NestJS control plane each port is a DI injection token and each adapter a provider;
  the core does not depend on Nest.
- The gateway contains no code for any specific external API. A new API is connected only through
  route rules in `reliability.yaml` (or the control plane): `match` (host, method, path), `auth`
  (header plus a secret reference), `policy` (idempotency `keyFrom` or provider-side dedupe
  `header`, retry, rate limit, circuit breaker, reconcile GET template). Never change gateway code
  to support a new API.
- API keys exist only in the gateway, as references to env or SSM, never as values in config or the
  database. The agent has no keys, so it cannot bypass the gateway.
- CI enforces import boundaries: `core` and `gateway-mcp` must not import `providers-mock` or `rag`
  (dependency-cruiser, `.dependency-cruiser.cjs`, part of `pnpm lint`), and `core` must not import
  infrastructure (the AWS SDK, Nest, Prisma, ...). Dependency-cruiser does not see `@aws-sdk/*`
  imports, so that part is `no-restricted-imports` in `eslint.config.js`.
- `reliability.yaml` is parsed and checked in `packages/core/src/config.ts` (text in, config out;
  reading the file belongs to whoever starts the gateway). `reliability.example.yaml` documents it.

### Call pipeline

Fixed order for every call. Early exits are also audited and counted in metrics. Do not reorder or
bypass stages.

1. Route rule + Zod validation + host allowlist (no rule: audit-only, or deny if allowlist is on)
2. Task budget (calls and cost per `taskId` from the call's `_meta`; falls back to the agent API
   key)
3. Idempotency (write calls only)
4. Circuit breaker (per provider/host)
5. Rate limit (per route)
6. Call with timeout and retry (only safe errors: 429, 503, read timeouts; full jitter, honours
   `Retry-After`; validation 4xx never retried)
7. Reconcile after write timeout (GET from the rule's template; no template means result "unknown",
   never a blind retry)
8. complete/release, audit, metrics, `EventBus` event

### Key design decisions

- Idempotency key is `sha256(taskId | method | URL | canonical body)`, or only the `keyFrom` fields
  of the rule. It is task-scoped because agents repeat an action as a new request. DynamoDB
  `PutItem` with `status = IN_PROGRESS` and `leaseUntil`, condition
  `attribute_not_exists(pk) OR (status = IN_PROGRESS AND leaseUntil < :now)`. A parallel duplicate
  gets `in_progress`, not a second provider call. TTL 24h.
- Token bucket: `tokens` and `updatedAt` in one record, `UpdateItem` conditioned on the previous
  `updatedAt` (optimistic locking); on conflict re-read and retry. Rate limits learned from
  `Retry-After`, `RateLimit` and `X-RateLimit-*` headers; 429 halves the rate and recovers slowly
  (AIMD). With no rule and no headers a conservative per-host default applies.
- Circuit breaker: CLOSED, OPEN after N failures in a window, then exactly one probe after cooldown,
  claimed with a conditional write.
- 401: one token refresh (OAuth2) and retry; a second 401 raises a "key invalid" alert, no retry
  loop.
- Ports: `IdempotencyStore`, `RateLimitStore`, `CircuitStore`, `BudgetStore`, `AuditSink`,
  `EventBus`, `Clock`, `RouteTable`, `Upstream` (plus `LlmClient` in the LLM layer). Tests use
  in-memory adapters and a `FakeClock`.
- Routes are read by the gateway with a 30s cache; in local mode without the control plane, from
  `reliability.yaml`.

### Packages (planned)

- `packages/core`: types, ports, pipeline, in-memory adapters.
- `packages/adapters-aws`: DynamoDB, SQS, S3, EventBridge adapters (so far:
  `DynamoIdempotencyStore`, table `arg_idempotency`; `DynamoRateLimitStore`, table
  `arg_rate_limits`, optimistic lock on a `version` counter; tests run against DynamoDB Local and
  skip when it is down).
- `packages/gateway-mcp`: MCP server (stdio first, Streamable HTTP later) exposing `http_request`,
  plus the `gateway://status` resource.
- `packages/control-plane`: NestJS (Passport JWT, class-validator, throttler, Terminus): auth with
  refresh rotation, password reset, RBAC via `@Roles` and `Reflector`, agent API keys,
  limits/budgets/audit endpoints.
- `packages/llm`: `LlmClient` (OpenAI-compatible: Gemini, OpenRouter fallback), structured outputs
  from the same Zod schemas with one repair attempt, cost accounting, evals.
- `packages/rag`: separate MCP knowledge server (`search_docs`): ingest, hybrid search (pgvector +
  full-text, RRF), recall@k and MRR.
- `packages/providers-mock`: three deliberately different mock HTTP APIs (Calendar, Email, CRM) with
  seeded fault injection (profiles low 5%, high 25%, outage 2 min; modes 429, 5xx, timeout without
  action, "action done but response lost"). The seed comes from the request id so every
  configuration sees the same fault sequence. Layout of `src/`: `providers/` (the three APIs),
  `faults/`, `state/` (in-memory and DynamoDB), `transport/` (shared request/response types, Node
  server, Lambda adapter), `app/` (router and deps), `testing/`; entry points are `main.ts` (local)
  and `transport/lambda.ts` (Lambda).
- `packages/worker`: Lambda, SQS to provider to jobs table; poison messages go to a DLQ.
- `packages/agent`: scripted and LLM agents, experiment runner.
- `packages/infra`: AWS CDK v2 app. Also `corpus/` (provider rules in markdown for RAG), `analysis/`
  (Python with uv, pandas, matplotlib), `experiments/` (run configs and JSONL results), `docs/`
  (ADRs, design doc).

### Data

Gateway state lives in DynamoDB (DynamoDB Local in Docker locally): idempotency, rate limits,
circuits, task budgets, jobs, mock state. Control plane data (users, refresh tokens, password
resets, API keys, routes) and RAG `doc_chunks` (pgvector, HNSW + GIN indexes, 768-dim Gemini
embeddings) live in PostgreSQL in Docker. Audit goes to S3 as JSONL batches (a file locally). Only
token and key hashes are stored, never secrets.

## Stages and current focus

Stages 0 to 8 are tracked in Linear: 0 NestJS control plane, 1 foundation (monorepo, CI, local mode,
mock providers, fault injection, run A), 2 gateway core (idempotency, retry, reconcile, runs B and
C), 3 LLM layer, 4 RAG (run E), 5 protection and operations (token bucket, circuit breaker, budgets,
async via SQS, audit), 6 deeper MCP, events and OpenTelemetry tracing, 7 system design doc, 8
analysis and publication.

Current focus is the gateway: Stage 1 is done, Stage 2 (gateway core) is next. Stage 0 has its
skeleton (ARG-48); the rest of it (auth, roles, API keys, management endpoints, tests) is postponed
by decision and comes after the gateway works end to end. Do not start later stages until then.

Experiment configurations: A no gateway (naive retries), B retries only, C retries + idempotency, D
everything, E D + RAG for the LLM agent.

## Working rules

- One Linear issue per task, one branch per task. Independent tasks may run in parallel in separate
  git worktrees, one agent per worktree.
- Every behaviour change comes with tests. Reliability logic is tested with unit tests on in-memory
  adapters and `FakeClock`, concurrency tests (N parallel identical calls yield exactly one
  execution; the token bucket never exceeds its limit), and integration tests against DynamoDB Local
  and pgvector. DynamoDB TTL does not work locally and must be verified once in AWS.
- A task is done only when its acceptance criteria are met and verified.
- Keep the Linear issue status in sync with the work: set it to In Progress when starting a task,
  and to Done when the task is finished (acceptance criteria verified and its PR merged to `main`).
  Update the status right after each task, without waiting to be asked. Linear identifiers are
  `AGE-nn`; the `ARG-nn` in issue titles is the plan numbering.
- Record key decisions as short ADRs in `docs/adr/`.
- No secrets in code or committed config; `.env` is gitignored, `.env.example` documents every
  variable. Everything must start without a `.env`.
- Nothing from the author's previous employer (no code, internal names or data structures). Public
  wording is only "integrations with 811 providers in different US states".
- Keep the project at $0: AWS Free plan, no NAT Gateway, EKS, ECS/Fargate, RDS, ALB, MSK, Secrets
  Manager, public IPv4 or custom KMS keys; Lambda outside a VPC; LLM keys in SSM Parameter Store;
  pgvector only in Docker. All infrastructure is defined in CDK so it can be redeployed with one
  command and removed with `cdk destroy`.
- The repository stays private until the end of Stage 2, then goes public under MIT. Do not describe
  it as "production-ready" or "enterprise".
