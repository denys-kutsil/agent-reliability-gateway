/**
 * What happens when a model's structured answer is wrong (ADR-019). One place, so the policy can be
 * read and changed without reading the code that calls the model.
 */

/**
 * Why an answer could not be used.
 * - `empty`: no text at all (the model refused, or answered with something other than text).
 * - `not_json`: text that is not JSON, e.g. prose or a markdown code fence around the JSON.
 * - `schema`: JSON that does not match the schema.
 */
export type InvalidAnswerKind = "empty" | "not_json" | "schema";

/**
 * One repair, never more. A second wrong answer usually means the task or the schema is the
 * problem, not chance, and each attempt is a paid call: a loop would spend the budget on nothing.
 */
export const MAX_REPAIR_ATTEMPTS = 1;

/** The validation error sent back to the model is cut here, so a huge error cannot blow up the cost. */
export const REPAIR_ERROR_MAX_CHARS = 1_000;

/** Every kind gets a repair: each one has an error text the model can act on. */
export function repairPrompt(kind: InvalidAnswerKind, error: string): string {
  const why = {
    empty: "Your previous answer was empty.",
    not_json: "Your previous answer was not valid JSON.",
    schema: "Your previous answer did not match the required JSON Schema.",
  }[kind];
  const detail =
    error.length > REPAIR_ERROR_MAX_CHARS ? `${error.slice(0, REPAIR_ERROR_MAX_CHARS)}…` : error;
  return (
    `${why}\n\nValidation error:\n${detail}\n\n` +
    "Answer again with only the corrected JSON value: no explanation and no markdown."
  );
}
