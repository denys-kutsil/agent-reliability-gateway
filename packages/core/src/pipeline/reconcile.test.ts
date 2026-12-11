import { describe, expect, it } from "vitest";
import { buildReconcileUrl, interpretReconcile } from "./reconcile.js";
import type { UpstreamResult } from "../types.js";

describe("buildReconcileUrl", () => {
  const url = "https://cal.example.com:8443/calendar/events?x=1";

  it("keeps the host of the call and fills in body fields, URL-encoded", () => {
    expect(
      buildReconcileUrl(
        url,
        '{"clientRef":"a b&c"}',
        "/calendar/events?clientRef={body.clientRef}",
      ),
    ).toBe("https://cal.example.com:8443/calendar/events?clientRef=a%20b%26c");
  });

  it("supports dotted paths and numbers", () => {
    expect(buildReconcileUrl(url, '{"meta":{"n":7}}', "/x/{body.meta.n}")).toBe(
      "https://cal.example.com:8443/x/7",
    );
  });

  it("needs no body when the template has no placeholders", () => {
    expect(buildReconcileUrl(url, undefined, "/status")).toBe(
      "https://cal.example.com:8443/status",
    );
  });

  it("is undefined when a field is missing, the body is not JSON, or the URL is not absolute", () => {
    expect(buildReconcileUrl(url, '{"a":1}', "/e?r={body.clientRef}")).toBeUndefined();
    expect(buildReconcileUrl(url, "plain", "/e?r={body.clientRef}")).toBeUndefined();
    expect(
      buildReconcileUrl(url, '{"clientRef":{"x":1}}', "/e?r={body.clientRef}"),
    ).toBeUndefined();
    expect(buildReconcileUrl("not a url", "{}", "/e")).toBeUndefined();
  });
});

describe("interpretReconcile", () => {
  const ok = (body: unknown, status = 200): UpstreamResult => ({
    kind: "response",
    status,
    headers: {},
    body: JSON.stringify(body),
  });

  it("found: a non-empty list under items, marked as reconciled", () => {
    const verdict = interpretReconcile(ok({ items: [{ id: "1" }] }));
    expect(verdict.kind).toBe("found");
    if (verdict.kind === "found") {
      expect(verdict.response.headers["x-gateway-reconciled"]).toBe("true");
      expect(verdict.response.status).toBe(200);
    }
  });

  it("found: a bare non-empty list, or a custom itemsField", () => {
    expect(interpretReconcile(ok([{ id: "1" }])).kind).toBe("found");
    expect(interpretReconcile(ok({ data: [1] }), "data").kind).toBe("found");
  });

  it("not found: an empty list", () => {
    expect(interpretReconcile(ok({ items: [] })).kind).toBe("not_found");
    expect(interpretReconcile(ok([])).kind).toBe("not_found");
  });

  it("unknown: the check itself failed or answered something else", () => {
    expect(interpretReconcile({ kind: "timeout" }).kind).toBe("unknown");
    expect(interpretReconcile(ok({}, 503)).kind).toBe("unknown");
    expect(interpretReconcile(ok({}, 404)).kind).toBe("unknown");
    expect(interpretReconcile(ok({ other: 1 })).kind).toBe("unknown");
    expect(
      interpretReconcile({ kind: "response", status: 200, headers: {}, body: "<html>" }).kind,
    ).toBe("unknown");
  });
});
