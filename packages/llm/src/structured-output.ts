import { z } from "zod";
import { MAX_REPAIR_ATTEMPTS, repairPrompt, type InvalidAnswerKind } from "./repair-policy.js";
import type { ChatMessage, ChatRequest, ChatResponse, LlmClient, TokenUsage } from "./types.js";

/**
 * The JSON Schema the model is given, made from the same Zod schema the answer is checked with, so
 * the two cannot drift. A schema that JSON Schema cannot express (a date) throws here, before any
 * paid call.
 */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  // The model writes what we parse, so it gets the input side of the schema (before transforms).
  const jsonSchema: Record<string, unknown> = z.toJSONSchema(schema, {
    io: "input",
    // On input a plain z.object lets extra keys through (and drops them), so Zod leaves
    // `additionalProperties` out. The model should not write them, and providers' strict mode
    // requires `false`. A loose object or a catchall still says what it allows.
    override: ({ jsonSchema: node }) => {
      if (node.type === "object" && node.additionalProperties === undefined) {
        node.additionalProperties = false;
      }
    },
  });
  // `$schema` names a dialect; inside a request it means nothing, and some providers reject
  // keywords they do not know.
  delete jsonSchema.$schema;
  return jsonSchema;
}

export type ParseResult<T> =
  { ok: true; value: T } | { ok: false; kind: InvalidAnswerKind; error: string };

/** Checks a model's text against a schema. Never throws: a wrong answer is a result. */
export function parseStructured<S extends z.ZodType>(
  text: string | null,
  schema: S,
): ParseResult<z.output<S>> {
  if (text === null || text.trim() === "") {
    return { ok: false, kind: "empty", error: "the answer has no text" };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, kind: "not_json", error: (error as Error).message };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return { ok: false, kind: "schema", error: z.prettifyError(parsed.error) };
  return { ok: true, value: parsed.data };
}

export interface StructuredRequest<S extends z.ZodType> extends Omit<
  ChatRequest,
  "responseFormat" | "tools"
> {
  /** Name of the answer for the provider, e.g. "calendar_event". */
  name: string;
  schema: S;
}

interface Spent {
  /** Every model answer, in order: one, or two when a repair was tried. */
  responses: ChatResponse[];
  usage: TokenUsage;
  /** Null when any answer's cost is unknown: the sum of a known and an unknown cost is unknown. */
  costUsd: number | null;
}

export type StructuredResult<T> =
  | ({ ok: true; value: T; repaired: boolean } & Spent)
  | ({ ok: false; kind: InvalidAnswerKind; error: string } & Spent);

/**
 * Asks for a JSON answer, checks it, and on a wrong answer asks once more with the validation
 * error (the policy is in `repair-policy.ts`). A wrong answer after that is a refusal (`ok: false`),
 * never a guess. A failed model call (`LlmError`) is thrown as it is: that is a provider problem,
 * not a wrong answer, and the fallback chain below has already dealt with it.
 */
export async function chatStructured<S extends z.ZodType>(
  client: LlmClient,
  request: StructuredRequest<S>,
): Promise<StructuredResult<z.output<S>>> {
  const { name, schema, ...chat } = request;
  const responseFormat = { name, schema: jsonSchemaOf(schema) };
  const messages: ChatMessage[] = [...chat.messages];
  const responses: ChatResponse[] = [];

  for (let attempt = 0; ; attempt++) {
    // A copy: the client may keep the request, and the list grows after the call.
    const response = await client.chat({ ...chat, messages: [...messages], responseFormat });
    responses.push(response);
    const parsed = parseStructured(response.content, schema);
    const spent = spentOn(responses);

    if (parsed.ok) return { ok: true, value: parsed.value, repaired: attempt > 0, ...spent };
    if (attempt >= MAX_REPAIR_ATTEMPTS) {
      return {
        ok: false,
        kind: parsed.kind,
        error: `"${name}": no valid answer after ${attempt} repair attempt(s): ${parsed.error}`,
        ...spent,
      };
    }
    // The model sees its own wrong answer next to the error, so it can fix that answer.
    messages.push(
      { role: "assistant", content: response.content },
      { role: "user", content: repairPrompt(parsed.kind, parsed.error) },
    );
  }
}

function spentOn(responses: ChatResponse[]): Spent {
  const usage = { inputTokens: 0, outputTokens: 0 };
  let costUsd: number | null = 0;
  for (const r of responses) {
    usage.inputTokens += r.usage.inputTokens;
    usage.outputTokens += r.usage.outputTokens;
    costUsd = costUsd === null || r.costUsd === null ? null : costUsd + r.costUsd;
  }
  return { responses: [...responses], usage, costUsd };
}
