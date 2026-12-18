import {
  FakeClock,
  FakeUpstream,
  InMemoryRouteTable,
  type Route,
  type UpstreamResult,
} from "@arg/core";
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

const routeWith = (auth: Route["auth"]): InMemoryRouteTable =>
  new InMemoryRouteTable([
    { id: "crm", match: { host: "crm.example.com", path: "/*" }, auth, policy: {} },
  ]);

describe("access schemes", () => {
  it("bearer", async () => {
    const inner = new FakeUpstream();
    await withRouteAuth(inner, routeWith({ scheme: "bearer", secretRef: "env:K" }), {
      K: "s",
    }).send(req({ Authorization: "Bearer agent" }));
    expect(inner.requests[0]?.headers).toEqual({ Authorization: "Bearer s" });
  });

  it("basic", async () => {
    const inner = new FakeUpstream();
    await withRouteAuth(
      inner,
      routeWith({ scheme: "basic", username: "bot", secretRef: "env:K" }),
      { K: "s" },
    ).send(req({}));
    expect(inner.requests[0]?.headers["Authorization"]).toBe(
      `Basic ${Buffer.from("bot:s").toString("base64")}`,
    );
  });

  it("an API key in the query replaces one the agent sent, and no header is added", async () => {
    const inner = new FakeUpstream();
    await withRouteAuth(
      inner,
      routeWith({ scheme: "query", param: "api_key", secretRef: "env:K" }),
      { K: "s&1" },
    ).send({ ...req({}), url: "https://crm.example.com/contacts?api_key=agent&q=a" });
    expect(inner.requests[0]?.url).toBe("https://crm.example.com/contacts?api_key=s%261&q=a");
    expect(inner.requests[0]?.headers).toEqual({});
  });
});

describe("OAuth2 client credentials", () => {
  const oauth = {
    scheme: "oauth2",
    tokenUrl: "https://id.example.com/token",
    clientId: "client",
    scope: "read",
    secretRef: "env:K",
  } as const;
  const tokenAnswer = (token: string, expiresIn = 3600): UpstreamResult => ({
    kind: "response",
    status: 200,
    headers: {},
    body: JSON.stringify({ access_token: token, expires_in: expiresIn }),
  });
  const unauthorized: UpstreamResult = { kind: "response", status: 401, headers: {}, body: "" };
  const ok: UpstreamResult = { kind: "response", status: 200, headers: {}, body: "{}" };

  /** A provider that answers token requests from `tokens` and API calls from `api`. */
  function setup(tokens: UpstreamResult[], api: UpstreamResult[]) {
    const clock = new FakeClock(1000);
    const inner = new FakeUpstream();
    inner.fallback = (request) => (request.url.endsWith("/token") ? tokens : api).shift() ?? ok;
    const upstream = withRouteAuth(inner, routeWith(oauth), { K: "secret" }, { clock });
    const tokenRequests = () => inner.requests.filter((r) => r.url.endsWith("/token"));
    const apiRequests = () => inner.requests.filter((r) => !r.url.endsWith("/token"));
    return { upstream, clock, tokenRequests, apiRequests };
  }

  it("asks for a token with the client secret and sends it as a bearer token", async () => {
    const { upstream, tokenRequests, apiRequests } = setup([tokenAnswer("t1")], [ok]);
    await upstream.send(req({ Authorization: "Bearer agent" }));
    expect(tokenRequests()[0]).toMatchObject({
      method: "POST",
      body: "grant_type=client_credentials&scope=read",
      headers: { Authorization: `Basic ${Buffer.from("client:secret").toString("base64")}` },
    });
    expect(apiRequests()[0]?.headers).toEqual({ Authorization: "Bearer t1" });
  });

  it("keeps the token until shortly before it expires", async () => {
    const { upstream, clock, tokenRequests, apiRequests } = setup(
      [tokenAnswer("t1", 100), tokenAnswer("t2", 100)],
      [],
    );
    await upstream.send(req({}));
    await clock.advance(60_000);
    await upstream.send(req({}));
    expect(tokenRequests()).toHaveLength(1);
    await clock.advance(10_000); // 70 s of a 100 s token, minus 30 s of margin: it is old now
    await upstream.send(req({}));
    expect(tokenRequests()).toHaveLength(2);
    expect(apiRequests().map((r) => r.headers["Authorization"])).toEqual([
      "Bearer t1",
      "Bearer t1",
      "Bearer t2",
    ]);
  });

  it("ten parallel calls with no token wait for one token request", async () => {
    const { upstream, tokenRequests } = setup([tokenAnswer("t1")], []);
    await Promise.all(Array.from({ length: 10 }, () => upstream.send(req({}))));
    expect(tokenRequests()).toHaveLength(1);
  });

  it("a 401 replaces the token once and sends the call again", async () => {
    const { upstream, tokenRequests, apiRequests } = setup(
      [tokenAnswer("old"), tokenAnswer("new")],
      [unauthorized, ok],
    );
    const result = await upstream.send(req({}));
    expect(result).toMatchObject({ kind: "response", status: 200 });
    expect(tokenRequests()).toHaveLength(2);
    expect(apiRequests().map((r) => r.headers["Authorization"])).toEqual([
      "Bearer old",
      "Bearer new",
    ]);
  });

  it("a second 401 is handed back as it is: one refresh, no loop", async () => {
    const { upstream, tokenRequests, apiRequests } = setup(
      [tokenAnswer("a"), tokenAnswer("b"), tokenAnswer("c")],
      [unauthorized, unauthorized, unauthorized],
    );
    const result = await upstream.send(req({}));
    expect(result).toMatchObject({ kind: "response", status: 401 });
    expect(apiRequests()).toHaveLength(2);
    expect(tokenRequests()).toHaveLength(2);
  });

  it("parallel calls that all got a 401 with the same token cause one refresh", async () => {
    const { upstream, tokenRequests } = setup(
      [tokenAnswer("old"), tokenAnswer("new")],
      [unauthorized, unauthorized, unauthorized, ok, ok, ok],
    );
    await Promise.all([upstream.send(req({})), upstream.send(req({})), upstream.send(req({}))]);
    expect(tokenRequests()).toHaveLength(2);
  });

  it("a token endpoint that is down is a 503, so nothing was sent and a write may be repeated", async () => {
    const { upstream, apiRequests } = setup(
      [{ kind: "response", status: 500, headers: {}, body: "" }],
      [],
    );
    expect(await upstream.send(req({}))).toMatchObject({ kind: "response", status: 503 });
    expect(apiRequests()).toHaveLength(0);
  });

  it("an answer without an access token is refused", async () => {
    const { upstream, apiRequests } = setup(
      [{ kind: "response", status: 200, headers: {}, body: "{}" }],
      [],
    );
    expect(await upstream.send(req({}))).toMatchObject({ status: 503 });
    expect(apiRequests()).toHaveLength(0);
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
