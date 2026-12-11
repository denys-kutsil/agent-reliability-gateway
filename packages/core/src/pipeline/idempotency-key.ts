import { parseJson, pick } from "../util/json-path.js";
import { createHash } from "node:crypto";
import stringify from "safe-stable-stringify";
import type { HttpCall, Route } from "../types.js";

/** JSON with object keys sorted at every level, so `{a,b}` and `{b,a}` are the same body. */
export function canonicalJson(value: unknown): string {
  return stringify(value) ?? "null";
}

function canonicalBody(body: string | undefined): string {
  if (body === undefined || body === "") return "";
  const parsed = parseJson(body);
  return parsed.ok ? canonicalJson(parsed.value) : body;
}

/**
 * The key that says "this is the same action":
 * sha256(taskId | method | URL | body), where body is
 * - only the route's `keyFrom` fields, if all of them are present in the JSON body;
 * - otherwise the whole body, canonical (sorted keys).
 *
 * Task-scoped on purpose: an agent repeats an action as a new request, so a request id
 * would never match. A missing `keyFrom` field falls back to the whole body: weaker
 * deduplication, but never a false match between two different actions.
 */
export function idempotencyKey(call: HttpCall, route?: Route): string {
  const keyFrom = route?.policy.idempotency?.keyFrom;
  let body: string | undefined;

  if (keyFrom && keyFrom.length > 0 && call.body !== undefined) {
    const parsed = parseJson(call.body);
    if (parsed.ok) {
      const values = keyFrom.map((path) => pick(parsed.value, path));
      if (values.every((v) => v !== undefined)) {
        body = canonicalJson(Object.fromEntries(keyFrom.map((path, i) => [path, values[i]])));
      }
    }
  }

  body ??= canonicalBody(call.body);
  // JSON.stringify of the parts: a separator inside a URL or body cannot blur the boundaries.
  const parts = JSON.stringify([call.taskId, call.method, call.url, body]);
  return createHash("sha256").update(parts).digest("hex");
}
