import { sha256Hex } from "./sha256.js";
import type { HttpCall, Route } from "./types.js";

/** JSON with object keys sorted at every level, so `{a,b}` and `{b,a}` are the same body. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Reads `a.b.c` from a parsed body; undefined if any step is missing. */
function pick(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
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
  return sha256Hex(JSON.stringify([call.taskId, call.method, call.url, body]));
}
