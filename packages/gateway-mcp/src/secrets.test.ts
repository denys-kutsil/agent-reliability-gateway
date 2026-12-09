import type { Route } from "@arg/core";
import { describe, expect, it } from "vitest";
import { missingSecrets, resolveSecret } from "./secrets.js";

const route = (id: string, secretRef?: string): Route => ({
  id,
  match: { host: "x.com", path: "/*" },
  ...(secretRef ? { auth: { header: "Authorization", secretRef } } : {}),
  policy: {},
});

describe("secrets", () => {
  it("reads env references", () => {
    expect(resolveSecret("env:KEY", { KEY: "v" })).toBe("v");
    expect(resolveSecret("env:KEY", {})).toBeUndefined();
    expect(resolveSecret("env:KEY", { KEY: "" })).toBeUndefined();
  });

  it("lists what blocks startup, without printing any value", () => {
    const problems = missingSecrets(
      [route("a", "env:SET"), route("b", "env:MISSING"), route("c", "ssm:/arg/k"), route("d")],
      { SET: "secret-value" },
    );
    expect(problems).toHaveLength(2);
    expect(problems.join()).toContain("MISSING");
    expect(problems.join()).toContain("SSM");
    expect(problems.join()).not.toContain("secret-value");
  });
});
