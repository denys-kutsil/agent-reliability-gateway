import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";

const yaml = `
default: deny
budget: { maxCalls: 20, maxCostUsd: 0.5 }
routes:
  - id: calendar
    match: { host: calendar.example.com, method: POST, path: /events }
    auth: { header: X-Api-Key, secretRef: "env:CALENDAR_KEY" }
    policy:
      idempotency: { keyFrom: [clientRef] }
      retry: { maxAttempts: 3, baseDelayMs: 100, capDelayMs: 2000 }
`;

describe("parseConfig", () => {
  it("reads routes, budget and the unknown-host setting", () => {
    const config = parseConfig(yaml);
    expect(config.routes).toHaveLength(1);
    expect(config.routes[0]?.auth?.secretRef).toBe("env:CALENDAR_KEY");
    expect(config.options).toEqual({
      allowUnknownHosts: false,
      budget: { maxCalls: 20, maxCostUsd: 0.5 },
    });
  });

  it("reads the allowlist and audit-only, which the example file documents", () => {
    const config = parseConfig("default: audit-only\nallowedHosts: [only.example.com]");
    expect(config.options).toEqual({
      allowUnknownHosts: true,
      allowedHosts: ["only.example.com"],
    });
  });

  it("rejects a setting it does not know instead of ignoring it", () => {
    expect(() => parseConfig("allowUnknownHosts: true")).toThrow(/allowUnknownHosts/);
  });

  it("an empty file means no rules and deny by default", () => {
    expect(parseConfig("")).toEqual({ routes: [], options: { allowUnknownHosts: false } });
  });

  it("names the bad field", () => {
    expect(() => parseConfig("routes:\n  - id: x\n    match: { host: a.com, path: nope }")).toThrow(
      /routes\[0\]\.match\.path/,
    );
  });

  it("rejects duplicate route ids", () => {
    const route = "  - { id: a, match: { host: a.com, path: / } }\n";
    expect(() => parseConfig(`routes:\n${route}${route}`)).toThrow(/duplicate route id "a"/);
  });
});
