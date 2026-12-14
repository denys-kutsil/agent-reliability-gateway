# ADR-012: Circuit breaker rules in core, probe claimed by a versioned write

Status: accepted.

## Context

`CircuitStore` has an in-memory adapter and now a DynamoDB one (`arg_circuits`). Two copies of the
state machine would drift. Several Lambdas can reach the same provider at once, and after the
cooldown exactly one of them may probe it.

## Decision

- The rules (`decide`, `afterSuccess`, `afterFailure`) are pure functions in
  `packages/core/src/pipeline/circuit-state.ts`. Adapters only store the state and run them.
- `DynamoCircuitStore`: read, pure step, `PutItem` conditioned on `version = :previous` (or
  `attribute_not_exists(pk)` for a new item). The winning write of `half_open` is the probe claim;
  losers re-read, see a fresh probe, and are refused. `version` and not a timestamp, for the same
  reason as in the token bucket: two writers in one millisecond.
- Fail closed: after 10 lost races `check` refuses the call. `recordSuccess` and `recordFailure`
  give up quietly; the circuit corrects itself (a silent probe is replaced after one cooldown, an
  uncounted failure is followed by the next one). A malformed item throws.
- Items expire 24 h after the last write (TTL `expiresAt`).

## Consequences

- One behaviour in both adapters; the in-memory tests guard the rules, the DynamoDB tests guard the
  claim (20 parallel callers, two stores, parallel failures).
- A probe that never reports back blocks the provider for at most one extra cooldown.
- Not done: wiring `DynamoCircuitStore` into `gateway-mcp` (local mode keeps state in memory), and
  DynamoDB TTL must be checked once in AWS.
