import { describe, expect, it } from "vitest";
import { ConfigError, parseGatewayConfig, pipelineOptionsOf, routesOf } from "./config.js";

const valid = `
default: audit-only
allowedHosts: [calendar.example.com]
routes:
  - id: calendar
    match: { host: calendar.example.com, method: POST, path: /events }
    auth: { header: Authorization, secretRef: "env:CALENDAR_KEY" }
    policy:
      idempotency: { keyFrom: [clientRef] }
      retry: { maxAttempts: 3, baseDelayMs: 100, capDelayMs: 2000 }
      reconcile: { path: "/events?clientRef={body.clientRef}" }
`;

const problems = (text: string): string[] => {
  try {
    parseGatewayConfig(text);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error("expected a ConfigError");
};

describe("parseGatewayConfig", () => {
  it("reads a full route rule", () => {
    const config = parseGatewayConfig(valid);
    expect(config.default).toBe("audit-only");
    expect(routesOf(config)).toEqual([
      {
        id: "calendar",
        match: { host: "calendar.example.com", method: "POST", path: "/events" },
        auth: { header: "Authorization", secretRef: "env:CALENDAR_KEY" },
        policy: {
          idempotency: { keyFrom: ["clientRef"] },
          retry: { maxAttempts: 3, baseDelayMs: 100, capDelayMs: 2000 },
          reconcile: { path: "/events?clientRef={body.clientRef}" },
        },
      },
    ]);
  });

  it("treats an empty file as no routes and deny by default (safe without config)", () => {
    for (const text of ["", "# only a comment\n"]) {
      const config = parseGatewayConfig(text);
      expect(config).toEqual({ default: "deny", routes: [] });
      expect(pipelineOptionsOf(config)).toEqual({ allowUnknownHosts: false });
    }
  });

  it("maps the config to pipeline options", () => {
    expect(pipelineOptionsOf(parseGatewayConfig(valid))).toEqual({
      allowUnknownHosts: true,
      allowedHosts: ["calendar.example.com"],
    });
  });

  it("names every problem with its place in the file", () => {
    const list = problems(`
default: maybe
routes:
  - id: a
    match: { host: x.com, path: events }
    policy:
      retry: { maxAttempts: 0, baseDelayMs: 500, capDelayMs: 100 }
    auth: { header: Authorization, secretRef: "my-secret-value" }
`);
    const text = list.join("\n");
    expect(text).toContain("default:");
    expect(text).toContain("routes[0].match.path: must start with");
    expect(text).toContain("routes[0].policy.retry.maxAttempts");
    expect(text).toContain("capDelayMs must not be below baseDelayMs");
    expect(text).toContain("routes[0].auth.secretRef");
  });

  it("rejects two routes with the same id", () => {
    const text = `
routes:
  - { id: a, match: { host: x.com, path: /x } }
  - { id: a, match: { host: y.com, path: /y } }
`;
    expect(problems(text)).toEqual(['routes[1].id: duplicate route id "a"']);
  });

  it("rejects unknown keys, so a typo does not silently turn a protection off", () => {
    expect(
      problems(
        "routes:\n  - id: a\n    match: { host: x.com, path: /a }\n    policy: { retries: {} }",
      ),
    ).toEqual([expect.stringContaining("routes[0].policy")]);
  });

  it("rejects a secret value written in place of a reference", () => {
    const text =
      'routes:\n  - id: a\n    match: { host: x.com, path: /a }\n    auth: { header: X-Key, secretRef: "sk-live-123" }';
    expect(problems(text).join()).toContain("routes[0].auth.secretRef");
  });

  describe("auth schemes (ARG-61)", () => {
    const withAuth = (auth: string): string =>
      `routes:\n  - id: a\n    match: { host: x.com, path: /a }\n    auth: ${auth}`;
    const authOf = (auth: string) => routesOf(parseGatewayConfig(withAuth(auth)))[0]?.auth;

    it("reads each scheme", () => {
      expect(authOf('{ scheme: bearer, secretRef: "env:K" }')).toEqual({
        scheme: "bearer",
        secretRef: "env:K",
      });
      expect(authOf('{ scheme: basic, username: bot, secretRef: "env:K" }')).toEqual({
        scheme: "basic",
        username: "bot",
        secretRef: "env:K",
      });
      expect(authOf('{ scheme: query, param: api_key, secretRef: "env:K" }')).toEqual({
        scheme: "query",
        param: "api_key",
        secretRef: "env:K",
      });
      expect(
        authOf(
          '{ scheme: oauth2, tokenUrl: "https://id.x.com/token", clientId: c, scope: read, secretRef: "env:K" }',
        ),
      ).toEqual({
        scheme: "oauth2",
        tokenUrl: "https://id.x.com/token",
        clientId: "c",
        scope: "read",
        secretRef: "env:K",
      });
    });

    it("says which field a scheme is missing or does not use", () => {
      expect(problems(withAuth('{ scheme: basic, secretRef: "env:K" }'))).toEqual([
        'routes[0].auth.username: required by the "basic" scheme',
      ]);
      expect(problems(withAuth('{ scheme: bearer, header: X, secretRef: "env:K" }'))).toEqual([
        'routes[0].auth.header: not used by the "bearer" scheme',
      ]);
      expect(problems(withAuth('{ secretRef: "env:K" }'))).toEqual([
        'routes[0].auth.header: required by the "header" scheme',
      ]);
    });

    it("sends the client secret to https only (a local mock may use http)", () => {
      const oauth = (url: string) =>
        `{ scheme: oauth2, tokenUrl: "${url}", clientId: c, secretRef: "env:K" }`;
      expect(problems(withAuth(oauth("http://id.x.com/token")))).toEqual([
        expect.stringContaining("routes[0].auth.tokenUrl"),
      ]);
      expect(authOf(oauth("http://127.0.0.1:9000/token"))).toBeDefined();
    });
  });

  it("reads a default rate limit and passes it to the pipeline", () => {
    const config = parseGatewayConfig("defaultRateLimit: { capacity: 5, refillPerSecond: 5 }");
    expect(pipelineOptionsOf(config).defaultRateLimit).toEqual({ capacity: 5, refillPerSecond: 5 });
  });

  it("reports broken YAML with a line", () => {
    expect(problems("routes: [\n  - id")[0]).toMatch(/not valid YAML/);
  });
});
