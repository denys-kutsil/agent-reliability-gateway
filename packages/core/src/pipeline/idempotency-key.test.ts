import { describe, expect, it } from "vitest";
import { canonicalJson, idempotencyKey } from "./idempotency-key.js";
import type { HttpCall, Route } from "../types.js";

const call = (body?: string, over: Partial<HttpCall> = {}): HttpCall => ({
  method: "POST",
  url: "https://cal.example.com/events",
  headers: {},
  taskId: "t1",
  ...(body === undefined ? {} : { body }),
  ...over,
});
const route = (keyFrom?: string[]): Route => ({
  id: "cal",
  match: { host: "cal.example.com", path: "/*" },
  policy: keyFrom ? { idempotency: { keyFrom } } : {},
});

describe("canonicalJson", () => {
  it("sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: [{ y: 1, x: 2 }] } })).toBe(
      '{"a":{"c":[{"x":2,"y":1}],"d":1},"b":1}',
    );
  });
});

describe("idempotencyKey", () => {
  it("is a sha256 hex string", () => {
    expect(idempotencyKey(call("{}"))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores key order and whitespace in a JSON body", () => {
    expect(idempotencyKey(call('{"a":1,"b":2}'))).toBe(idempotencyKey(call('{ "b": 2, "a": 1 }')));
  });

  it("differs by task, method, URL and body", () => {
    const base = idempotencyKey(call('{"a":1}'));
    expect(idempotencyKey(call('{"a":1}', { taskId: "t2" }))).not.toBe(base);
    expect(idempotencyKey(call('{"a":1}', { method: "PUT" }))).not.toBe(base);
    expect(idempotencyKey(call('{"a":1}', { url: "https://cal.example.com/other" }))).not.toBe(
      base,
    );
    expect(idempotencyKey(call('{"a":2}'))).not.toBe(base);
  });

  it("uses only the keyFrom fields when present", () => {
    const r = route(["clientRef"]);
    const a = idempotencyKey(call('{"clientRef":"x","title":"one"}'), r);
    const b = idempotencyKey(call('{"clientRef":"x","title":"two"}'), r);
    const c = idempotencyKey(call('{"clientRef":"y","title":"one"}'), r);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("supports dotted paths in keyFrom", () => {
    const r = route(["meta.ref"]);
    expect(idempotencyKey(call('{"meta":{"ref":1},"n":1}'), r)).toBe(
      idempotencyKey(call('{"meta":{"ref":1},"n":2}'), r),
    );
  });

  it("falls back to the whole body when a keyFrom field is missing", () => {
    const r = route(["clientRef"]);
    expect(idempotencyKey(call('{"title":"one"}'), r)).not.toBe(
      idempotencyKey(call('{"title":"two"}'), r),
    );
  });

  it("falls back to the raw body when it is not JSON", () => {
    const r = route(["clientRef"]);
    expect(idempotencyKey(call("plain a"), r)).not.toBe(idempotencyKey(call("plain b"), r));
  });

  it("a separator inside a part cannot blur the boundaries", () => {
    expect(idempotencyKey(call("x", { taskId: "a\nb" }))).not.toBe(
      idempotencyKey(call("b\nx", { taskId: "a" })),
    );
  });
});
