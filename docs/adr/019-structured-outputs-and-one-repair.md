# ADR-019: Structured outputs with one repair attempt

Status: accepted.

## Context

The agent needs answers it can use as data, not prose (ARG-32). Providers can be asked for JSON that
matches a JSON Schema (`responseFormat`, ADR-017), but that is a request, not a guarantee: some
models ignore it, wrap the JSON in markdown or get a field wrong. So the answer is always checked
after it arrives, and a wrong one gets exactly one chance to be fixed.

## Decision

- **One schema.** The caller gives a Zod schema. `jsonSchemaOf` turns it into the JSON Schema the
  model gets (`z.toJSONSchema`, input side, since the model writes what we parse), and the same Zod
  schema checks the answer. A schema JSON Schema cannot express (a date) throws before any paid
  call. Objects get `additionalProperties: false` unless the schema allows more (a loose object, a
  catchall), because providers' strict mode requires it; the `$schema` line is dropped.
- **We validate after, always.** "The model guarantees the schema" (strict mode) lowers the share of
  wrong answers; it does not remove the check. `parseStructured` sorts a wrong answer into `empty`,
  `not_json` or `schema` and never throws. Nothing is guessed: no markdown fence is cut off and no
  field is filled in by us.
- **The repair policy is one file**, `repair-policy.ts`: at most `MAX_REPAIR_ATTEMPTS = 1` repair;
  every kind of wrong answer gets it; the model gets its own wrong answer back as an assistant
  message and then the validation error (Zod's `prettifyError`, cut at 1000 characters) with the
  request to answer with the corrected JSON only. One attempt because a second wrong answer usually
  means the task or the schema is the problem, and every attempt is a paid call.
- **A refusal is a result.** `chatStructured` returns `{ ok: true, value, repaired }` or
  `{ ok: false, kind, error }`, both with every response, the summed tokens and the summed cost
  (`null` if any cost is unknown). The caller has to look at `ok`; it cannot use a wrong value by
  accident.
- **A failed model call is not a wrong answer.** An `LlmError` from the client (the fallback chain)
  is thrown as it is, also during the repair. The cost of the first attempt is then in the LLM audit
  only, which every call already writes.
- **No tools in a structured request.** A model with tools may answer with a tool call instead of
  JSON; that is the agent loop's job, not this one.

## Not done here

- Tool call arguments are not repaired here. `parseStructured` can check them, but the repair of a
  tool call is a tool result message, which belongs to the LLM agent loop (no Linear issue yet).
- No metrics for repairs and refusals: the result carries them, and the evals (ARG-33) count them.
- Not tried against a real provider: whether Gemini's OpenAI-compatible endpoint accepts every
  keyword Zod writes (`pattern`, `format`) is to be seen in the evals.
