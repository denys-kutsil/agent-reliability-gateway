# ADR-013: Task budget counts money as well as calls, and consumes in one atomic write

Status: accepted.

## Context

`BudgetStore` counted calls only. The budget must also stop a task that has spent its money (LLM
calls), and several Lambdas can serve one task at once.

## Decision

- Port change: `addCost(taskId, costUsd)` is added. A refused `consume` now carries `calls` and
  `costUsd` so the error for the agent can name what was used.
- `consume` refuses when `costUsd >= maxCostUsd` (checked first) or `calls + 1 > maxCalls`. A limit
  of 0 therefore refuses every call of the task.
- `DynamoBudgetStore` (`arg_budgets`, `pk = budget#<taskId>`): one `UpdateItem`, `ADD calls 1` with
  a condition that both limits have room. Condition and increment are one step in DynamoDB, so there
  is no read-then-write and no retry loop. `addCost` is an atomic `ADD costUsd`. A refusal reads the
  item once, only to fill in the message.
- Limits of 0 are refused in code before the write, because a new item has no attributes and would
  pass the condition for its first call.
- The agent sees: "Task budget used up: N calls, $X (limit ...). Stop and explain this to the user."
- Items expire 24 h after the last write.

## Consequences

- One LLM call can overshoot `maxCostUsd` once: the cost is known only after the call. The next call
  is refused.
- Nothing calls `addCost` yet; the LLM layer (`LlmClient`, Stage 3) will.
- Not done: `DynamoBudgetStore` is not wired into `gateway-mcp`; DynamoDB TTL must be checked once
  in AWS.
