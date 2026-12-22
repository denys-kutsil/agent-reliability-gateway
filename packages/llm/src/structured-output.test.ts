import { describe, expect, it } from "vitest";
import { z } from "zod";
import { REPAIR_ERROR_MAX_CHARS } from "./repair-policy.js";
import { chatStructured, jsonSchemaOf, parseStructured } from "./structured-output.js";
import { LlmError, type ChatRequest, type ChatResponse, type LlmClient } from "./types.js";

/** A model that gives the scripted answers in order and keeps every request it got. */
class ScriptedModel implements LlmClient {
  readonly requests: ChatRequest[] = [];
  constructor(private readonly answers: (ChatResponse | Error)[]) {}

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(request);
    const next = this.answers.shift();
    if (!next) throw new Error("the test gave no more answers");
    if (next instanceof Error) throw next;
    return next;
  }
}

const answer = (content: string | null, costUsd: number | null = 0.001): ChatResponse => ({
  provider: "gemini",
  model: "gemini-model",
  content,
  toolCalls: [],
  finishReason: "stop",
  usage: { inputTokens: 100, outputTokens: 20 },
  costUsd,
  latencyMs: 1,
});

const eventSchema = z.object({
  title: z.string().min(1),
  attendees: z.array(z.email()),
});
const VALID = JSON.stringify({ title: "Sync", attendees: ["a@example.com"] });

const ask = (model: LlmClient) =>
  chatStructured(model, {
    taskId: "t1",
    name: "calendar_event",
    schema: eventSchema,
    messages: [{ role: "user", content: "Make a sync with a@example.com" }],
  });

describe("jsonSchemaOf", () => {
  it("turns the Zod schema into the JSON Schema the model gets, without the dialect line", () => {
    expect(jsonSchemaOf(eventSchema)).toEqual({
      type: "object",
      properties: {
        title: { type: "string", minLength: 1 },
        attendees: { type: "array", items: expect.objectContaining({ format: "email" }) },
      },
      required: ["title", "attendees"],
      additionalProperties: false,
    });
  });

  it("forbids extra keys in nested objects too, but keeps what a loose object allows", () => {
    const schema = z.object({ where: z.object({ room: z.string() }), extra: z.looseObject({}) });
    expect(jsonSchemaOf(schema)).toMatchObject({
      additionalProperties: false,
      properties: { where: { additionalProperties: false }, extra: { additionalProperties: {} } },
    });
  });

  it("throws for a schema JSON Schema cannot express, before any model call", () => {
    expect(() => jsonSchemaOf(z.object({ at: z.date() }))).toThrow(/cannot be represented/);
  });

  it("describes what the model writes (the input), not what a transform makes of it", () => {
    const schema = z.object({ count: z.string().transform(Number) });
    expect(jsonSchemaOf(schema)).toMatchObject({ properties: { count: { type: "string" } } });
  });
});

describe("parseStructured", () => {
  it.each([
    [null, "empty"],
    ["   ", "empty"],
    ["Sure! Here it is.", "not_json"],
    ["```json\n" + VALID + "\n```", "not_json"],
    [JSON.stringify({ title: "", attendees: ["nope"] }), "schema"],
  ] as const)("calls %j a %s answer", (text, kind) => {
    expect(parseStructured(text, eventSchema)).toMatchObject({ ok: false, kind });
  });

  it("names the wrong field in the error, so the model can fix it", () => {
    const result = parseStructured(
      JSON.stringify({ title: "Sync", attendees: ["x"] }),
      eventSchema,
    );
    expect(result).toMatchObject({ ok: false, kind: "schema" });
    expect(!result.ok && result.error).toMatch(/attendees\[0\]/);
  });

  it("returns the parsed value", () => {
    expect(parseStructured(VALID, eventSchema)).toEqual({
      ok: true,
      value: { title: "Sync", attendees: ["a@example.com"] },
    });
  });
});

describe("chatStructured", () => {
  it("returns a valid first answer after one call, with the schema in the request", async () => {
    const model = new ScriptedModel([answer(VALID)]);
    const result = await ask(model);

    expect(result).toMatchObject({ ok: true, repaired: false, value: { title: "Sync" } });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.responseFormat).toEqual({
      name: "calendar_event",
      schema: jsonSchemaOf(eventSchema),
    });
  });

  it("repairs an answer that is not JSON once, sending back the answer and the error", async () => {
    const model = new ScriptedModel([answer("Sure! The event is Sync."), answer(VALID)]);
    const result = await ask(model);

    expect(result).toMatchObject({ ok: true, repaired: true, value: { title: "Sync" } });
    expect(model.requests).toHaveLength(2);
    const repair = model.requests[1]!.messages;
    expect(repair).toHaveLength(3);
    expect(repair[1]).toEqual({ role: "assistant", content: "Sure! The event is Sync." });
    expect(repair[2]).toMatchObject({
      role: "user",
      content: expect.stringMatching(/not valid JSON/),
    });
    // The repair asks for the same schema, for the same task.
    expect(model.requests[1]).toMatchObject({
      taskId: "t1",
      responseFormat: model.requests[0]!.responseFormat,
    });
  });

  it("repairs a schema mismatch with the field the validation named", async () => {
    const wrong = JSON.stringify({ title: "Sync", attendees: ["not-an-email"] });
    const model = new ScriptedModel([answer(wrong), answer(VALID)]);
    const result = await ask(model);

    expect(result).toMatchObject({ ok: true, repaired: true });
    expect(model.requests[1]!.messages[2]!.content).toMatch(/attendees\[0\]/);
  });

  it("repairs an empty answer", async () => {
    const model = new ScriptedModel([answer(null), answer(VALID)]);
    await expect(ask(model)).resolves.toMatchObject({ ok: true, repaired: true });
  });

  it("refuses clearly after one failed repair, and never asks a third time", async () => {
    const model = new ScriptedModel([answer("nope"), answer("{}"), answer(VALID)]);
    const result = await ask(model);

    expect(model.requests).toHaveLength(2);
    expect(result).toMatchObject({ ok: false, kind: "schema" });
    expect(!result.ok && result.error).toMatch(
      /^"calendar_event": no valid answer after 1 repair attempt\(s\): .*title/s,
    );
  });

  it("counts the tokens and dollars of both attempts, also when it refuses", async () => {
    const model = new ScriptedModel([answer("nope", 0.001), answer("nope", 0.002)]);
    const result = await ask(model);

    expect(result).toMatchObject({
      ok: false,
      usage: { inputTokens: 200, outputTokens: 40 },
      responses: [expect.anything(), expect.anything()],
    });
    expect(result.costUsd).toBeCloseTo(0.003);
  });

  it("gives an unknown total cost when one attempt's cost is unknown", async () => {
    const model = new ScriptedModel([answer("nope", null), answer(VALID, 0.002)]);
    await expect(ask(model)).resolves.toMatchObject({ ok: true, costUsd: null });
  });

  it("cuts a long validation error before it goes back to the model", async () => {
    const schema = z.object({ items: z.array(z.number()) });
    const huge = JSON.stringify({ items: Array.from({ length: 500 }, () => "x") });
    const model = new ScriptedModel([answer(huge), answer(JSON.stringify({ items: [1] }))]);
    await chatStructured(model, {
      taskId: "t1",
      name: "numbers",
      schema,
      messages: [{ role: "user", content: "numbers" }],
    });

    const prompt = model.requests[1]!.messages[2]!.content!;
    expect(prompt.length).toBeLessThan(REPAIR_ERROR_MAX_CHARS + 300);
    expect(prompt).toContain("…");
  });

  it("returns the output of a transform, checked by the same schema", async () => {
    const schema = z.object({ count: z.string().transform(Number) });
    const model = new ScriptedModel([answer(JSON.stringify({ count: "3" }))]);
    const result = await chatStructured(model, {
      taskId: "t1",
      name: "count",
      schema,
      messages: [{ role: "user", content: "count" }],
    });
    expect(result).toMatchObject({ ok: true, value: { count: 3 } });
  });

  it("throws a failed model call as it is: a provider problem is not a wrong answer", async () => {
    const down = new LlmError("unavailable", "no provider could answer");
    await expect(ask(new ScriptedModel([down]))).rejects.toBe(down);
    // Also during the repair: the first answer's cost is already in the LLM audit.
    await expect(ask(new ScriptedModel([answer("nope"), down]))).rejects.toBe(down);
  });
});
