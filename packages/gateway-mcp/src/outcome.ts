import type { CallOutcome } from "@arg/core";

/** What MCP sends back: text for the model, and a flag that tells it the call did not succeed. */
export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const text = (message: string, isError: boolean): ToolResult => ({
  content: [{ type: "text", text: message }],
  ...(isError ? { isError: true } : {}),
});

/**
 * Turns what the pipeline decided into words for the model. Every failure says what to do next:
 * the model cannot read the gateway's code, only this text. (The wording of the hints is the
 * author's to tune; the structure here is a starting point.)
 */
export function outcomeToToolResult(outcome: CallOutcome): ToolResult {
  switch (outcome.kind) {
    case "response": {
      const note = outcome.replayed
        ? "\n(This action was already done earlier; the stored answer is returned and nothing was sent again.)"
        : "";
      const head = `HTTP ${String(outcome.status)}${note}`;
      const body = outcome.body === "" ? "" : `\n${outcome.body}`;
      const hint =
        outcome.status >= 400
          ? "\nHint: the provider refused this request. Do not repeat it unchanged; fix it using the error above."
          : "";
      return text(`${head}${body}${hint}`, outcome.status >= 400);
    }
    case "denied":
      return text(
        `Denied (${outcome.reason}): ${outcome.message}${outcome.hint ? `\nHint: ${outcome.hint}` : ""}`,
        true,
      );
    case "in_progress":
      return text(
        "The same action is already running. Hint: do not send it again; wait a few seconds and read the result.",
        true,
      );
    case "unknown":
      return text(
        `Result unknown: ${outcome.message}\nHint: do NOT repeat this write. Check with a read request if the API has one, or report it as unconfirmed.`,
        true,
      );
    case "failed":
      return text(
        `Failed (${outcome.errorClass}): ${outcome.message}\nHint: ${
          outcome.errorClass === "permanent"
            ? "this will not work on a retry; change the request."
            : "the provider is having trouble and retries are used up; try again later."
        }`,
        true,
      );
  }
}
