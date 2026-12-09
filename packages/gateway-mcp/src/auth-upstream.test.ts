import { FakeUpstream, InMemoryRouteTable, type Route } from "@arg/core";
import { describe, expect, it } from "vitest";
import { withRouteAuth } from "./auth-upstream.js";
import { missingSecrets } from "./secrets.js";

const route: Route = {
  id: "crm",
  match: { host: "crm.example.com", path: "/*" },
  auth: { header: "Authorization", secretRef: "env:CRM_KEY" },
  policy: {},
};
const req = (headers: Record<string, string>) => ({
  method: "GET" as const,
  url: "https://crm.example.com/contacts",
  headers,
  timeoutMs: 1000,
});

describe("withRouteAuth", () => {
  it("replaces whatever the agent sent with the route's key", async () => {
    const inner = new FakeUpstream();
    await withRouteAuth(inner, new InMemoryRouteTable([route]), { CRM_KEY: "k" }).send(
      req({ authorization: "Bearer agent", Cookie: "x", Accept: "json" }),
    );
    expect(inner.requests[0]?.headers).toEqual({ Accept: "json", Authorization: "k" });
  });

  it("does not call the provider when the key cannot be read", async () => {
    const inner = new FakeUpstream();
    const result = await withRouteAuth(inner, new InMemoryRouteTable([route]), {}).send(req({}));
    expect(result.kind).toBe("network_error");
    expect(inner.requests).toHaveLength(0);
  });
});

describe("missingSecrets", () => {
  it("lists unreadable keys before start", () => {
    expect(missingSecrets([route], {})).toEqual([
      'route "crm": environment variable CRM_KEY is not set',
    ]);
    expect(missingSecrets([route], { CRM_KEY: "k" })).toEqual([]);
  });
});
