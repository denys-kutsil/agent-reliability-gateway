import type { UpstreamResult } from "./types.js";

/** Reads `a.b` from parsed JSON. */
function pick(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Builds the URL of the "did it happen?" check from the route's template, e.g.
 * `/events?clientRef={body.clientRef}`. The host comes from the original call, the values
 * from its JSON body (URL-encoded). Undefined when a value is missing: without it the
 * check would ask the wrong question, so the caller must treat the result as unknown.
 */
export function buildReconcileUrl(
  callUrl: string,
  body: string | undefined,
  template: string,
): string | undefined {
  const origin = /^(https?:\/\/[^/?#]+)/i.exec(callUrl)?.[1];
  if (origin === undefined) return undefined;

  let parsed: unknown;
  if (template.includes("{body.")) {
    try {
      parsed = JSON.parse(body ?? "") as unknown;
    } catch {
      return undefined;
    }
  }

  let missing = false;
  const path = template.replace(/\{body\.([^}]+)\}/g, (_match, field: string) => {
    const value = pick(parsed, field);
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      missing = true;
      return "";
    }
    return encodeURIComponent(String(value));
  });
  return missing ? undefined : origin + path;
}

export type ReconcileVerdict =
  /** The write happened; `response` is what the check returned. */
  | { kind: "found"; response: { status: number; headers: Record<string, string>; body: string } }
  /** The check worked and found nothing: the write did not happen. */
  | { kind: "not_found" }
  /** The check itself failed: still unknown. */
  | { kind: "unknown" };

/**
 * Reads the check's answer. Found means a 2xx whose JSON is a non-empty list, either the body
 * itself or its `itemsField` (default "items"). A 2xx with an empty list is "not found";
 * anything else (timeout, 4xx, 5xx, not JSON) tells us nothing.
 */
export function interpretReconcile(result: UpstreamResult, itemsField = "items"): ReconcileVerdict {
  if (result.kind !== "response" || result.status < 200 || result.status >= 300) {
    return { kind: "unknown" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.body) as unknown;
  } catch {
    return { kind: "unknown" };
  }
  const list = Array.isArray(parsed) ? parsed : pick(parsed, itemsField);
  if (!Array.isArray(list)) return { kind: "unknown" };
  if (list.length === 0) return { kind: "not_found" };
  return {
    kind: "found",
    response: {
      status: result.status,
      headers: { ...result.headers, "x-gateway-reconciled": "true" },
      body: result.body,
    },
  };
}
