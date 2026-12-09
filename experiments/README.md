# Experiments

Same agent tasks, same injected faults, different protection. Results are JSONL files, one line per
task.

Configurations: A no gateway (naive retries), B retries only, C retries + idempotency, D everything,
E D + RAG.

## Run A: no gateway, naive retries

### Hypothesis (written before the first run)

Author's guesses, recorded before any number exists:

- At profile `high` (25% of requests fail), more than 30% of tasks will have at least one duplicate.
- More than 95% of tasks will still finish successfully, because the naive agent keeps retrying.
- The failure mode that creates the most duplicates will be the timeout.

Do not edit this section after the run. If the numbers disagree, add the explanation below the
results.

### Definitions

- Task: create a calendar event, send an email, create a CRM contact, in that order.
- Duplicate: every extra record with the same `clientRef` in one provider. An event created 3 times
  is 2 duplicates.
- Source of truth: the provider state, not what the agent reports. The agent does not know it made a
  duplicate.
- Success: the agent finished all three steps without a final error. A successful task can still
  have duplicates.
- Metrics: success rate, share of tasks with duplicates, duplicates per task, p95 task latency,
  calls per task.

### Agent under test

The agent calls the providers directly. On any non-2xx answer, timeout or network error it repeats
the same request at once, up to 3 attempts per step. It sends no `Idempotency-Key` and never checks
whether an earlier attempt already worked.

It sends `x-request-id` (task and step) and `x-attempt` (0, 1, 2) so every configuration sees the
same fault sequence.

### Results

200 tasks per profile, 3 attempts per step, agent timeout 300 ms, simulated hang 1000 ms. Raw data:
`experiments/A/{low,high}.jsonl`, summaries: `experiments/A/*.summary.json`. Reproduce with
`pnpm experiment:a`.

| profile | success | tasks with dup | dup cal / mail / crm | p95    | calls/task |
| ------- | ------- | -------------- | -------------------- | ------ | ---------- |
| low     | 100.0%  | 3.5% (7 dup)   | 1 / 4 / 2            | 301 ms | 3.15       |
| high    | 96.5%   | 17.0% (38 dup) | 13 / 15 / 10         | 603 ms | 3.89       |

### Against the hypothesis

- Duplicates at `high`: guessed more than 30% of tasks, measured 17.0%. The guess was too high.
- Success: guessed more than 95%, measured 96.5% at `high` and 100% at `low`. The guess held.
- Mode with the most duplicates: guessed timeout. This run does not record the mode per request, so
  it is not measured. By construction a plain timeout does not perform the action, so a repeat
  creates the first record, not a second one. Duplicates can only come from "action done, response
  lost".

### Caveats

- p95 latency depends on the settings above: an attempt that hits a simulated timeout costs about
  300 ms, so p95 mostly counts timed-out attempts. Compare it only between configurations run with
  the same settings.
- One seed, one run per profile. Not a statistical claim.

## Runs B and C: the same agent through the gateway

### Setup

The agent is the same naive agent as in run A: it repeats a failed step at once, up to 3 attempts,
and sends no `Idempotency-Key`. The only change is that every request goes through the gateway
pipeline (real clock, real HTTP to the mock providers) instead of straight to the provider. Same 200
tasks, same profiles, same task ids and the same fault seed rule as in A. Each provider request
(from the agent's repeat, from a gateway retry, or a reconcile check) draws its own fault.

- B, retries only: gateway retries 429 and 503 (full jitter, honours `Retry-After`, 3 attempts). No
  idempotency, no reconcile. A write that times out is never repeated by the gateway; the agent gets
  "unknown" and, being naive, repeats it itself.
- C, retries + idempotency + reconcile: Calendar has `keyFrom: [clientRef]` and a reconcile GET,
  Email sends its `Idempotency-Key` to the provider, CRM has neither (known limitation below).

The gateway returns its outcomes to the agent as HTTP statuses: `unknown` as 504, `in_progress` as
409, `denied` as 403, a failure as the provider status or 502.

### Hypotheses (written before the first run of B and C)

Author's guesses, recorded before any B or C number exists:

- B: the gateway does not repeat lost writes, but the naive agent still does, so duplicates stay
  near A (17% of tasks at `high`), not zero. I expect B to be no better than A on duplicates, and
  worse on p95, because the gateway waits for `Retry-After` (1 s) and A does not wait at all.
- B: success rate at `high` is at or above A (96.5%), because the gateway adds 3 attempts under the
  agent's 3.
- C: no duplicates in Calendar and Email at any profile (the mechanism makes them impossible, so
  this is not a guess but a check). CRM duplicates also 0, because the gateway never repeats a CRM
  write it cannot check.
- C: success rate at `high` is lower than A. The cost of safety: a CRM write that timed out ends in
  "unknown", and the held key blocks the agent's repeats. I expect between 85% and 95%.
- C: p95 is the highest of the three because of the `Retry-After` waits and reconcile checks.

Do not edit this section after the run. If the numbers disagree, add the explanation below the
results.

### Results

200 tasks per profile, 3 agent attempts per step, agent and gateway timeout 300 ms, simulated hang
1000 ms, `Retry-After` 1 s. Raw data: `experiments/{A,B,C}/{low,high}.jsonl`, summaries next to
them. Reproduce with `pnpm experiment:a`, `pnpm experiment:b`, `pnpm experiment:c`. "calls" are HTTP
requests the providers received (agent repeats, gateway retries and reconcile checks included).

| config | profile | success | tasks with dup | dup cal / mail / crm | p95     | calls/task |
| ------ | ------- | ------- | -------------- | -------------------- | ------- | ---------- |
| A      | low     | 100.0%  | 3.5% (7 dup)   | 1 / 4 / 2            | 301 ms  | 3.15       |
| B      | low     | 100.0%  | 3.5% (7 dup)   | 1 / 4 / 2            | 306 ms  | 3.15       |
| C      | low     | 98.5%   | 0.0% (0 dup)   | 0 / 0 / 0            | 332 ms  | 3.16       |
| A      | high    | 96.5%   | 17.0% (38 dup) | 13 / 15 / 10         | 603 ms  | 3.89       |
| B      | high    | 100.0%  | 18.5% (43 dup) | 18 / 15 / 10         | 1610 ms | 4.01       |
| C      | high    | 84.5%   | 0.0% (0 dup)   | 0 / 0 / 0            | 1358 ms | 3.71       |

### Against the hypotheses

- B duplicates near A: held. 18.5% against 17.0% at `high` is 37 against 34 tasks. With 200 tasks
  the standard error of such a share is about 2.7 points, so this difference is noise, not "B is
  worse than A". The honest reading is "B is no better than A".
- B p95 worse than A: held (1610 ms against 603 ms), because the gateway waits for `Retry-After`.
- B success at or above A: held (100% against 96.5%).
- C duplicates 0 everywhere: held, including CRM.
- C success between 85% and 95% at `high`: missed, measured 84.5%, just under the range. The guess
  about the direction (lower than A) held.
- C has the highest p95: wrong. B is higher (1610 ms against 1358 ms). C makes fewer calls per task
  than B (3.71 against 4.01) because a replayed or blocked repeat never reaches the provider.

### What the numbers say

- Retries alone remove nothing: the duplicates come from writes whose answer was lost, and a retry
  policy that is safe (it never repeats a timed-out write) cannot help when the agent repeats the
  write itself. B only buys success rate, paid for in latency.
- Idempotency plus reconcile remove all measured duplicates, at the price of success rate: 15.5
  points at `high`. The failed tasks are 21 at the CRM step and 10 at the Calendar step. For CRM
  this is the known limitation below: after a write timeout the result is "unknown" and the key
  stays held, so the agent's repeats are blocked. For Calendar a likely cause is that the reconcile
  check itself hit a fault, which also ends in "unknown". The failure mode per request is not
  recorded, so this cause is not measured.
- That trade (safe but fails the task, instead of risky but finishes it) is the point of the
  project, and it is also the main thing for the next stages to improve: a stuck key could be
  released after a proven "not done", and the reconcile check could be retried.

### Caveats

- One seed, one run per profile and config. Differences of a few points are noise.
- p95 depends on `Retry-After` (1 s) and on the 300 ms timeout; compare it only inside this table.
- The agent is naive on purpose. A smarter agent (one that reads "unknown" and checks first) would
  change B and A, not C.

## Known limitation: CRM cannot be reconciled

After a write timeout the gateway asks the provider whether the action happened (Calendar: search by
`clientRef`) or repeats it with the same `Idempotency-Key` so the provider drops the duplicate
(Email). The CRM mock has neither a search nor an idempotency key, by design. For it the gateway
returns `unknown` and does not repeat the write. So a lost CRM answer never creates a duplicate
through the gateway, but the agent is left without a result and must decide itself. Tested in
`packages/agent/src/gateway-lost-response.test.ts`.
