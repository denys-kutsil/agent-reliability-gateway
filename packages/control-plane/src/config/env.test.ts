import { describe, expect, it } from "vitest";
import { validateEnv } from "./env.js";

describe("validateEnv", () => {
  it("starts with an empty environment using local defaults", () => {
    expect(validateEnv({})).toEqual({
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: 3000,
      DATABASE_URL: "postgresql://arg:arg@127.0.0.1:5432/arg",
    });
  });

  it("reads values and converts PORT to a number", () => {
    const env = validateEnv({ PORT: "8080", DATABASE_URL: "postgres://u:p@db:5432/x" });
    expect(env.PORT).toBe(8080);
    expect(env.DATABASE_URL).toBe("postgres://u:p@db:5432/x");
  });

  it("requires DATABASE_URL in production and names the variable", () => {
    expect(() => validateEnv({ NODE_ENV: "production" })).toThrow(/DATABASE_URL: is required/);
  });

  it("lists every bad variable at once", () => {
    const run = () => validateEnv({ PORT: "abc", NODE_ENV: "staging" });
    expect(run).toThrow(/- PORT:/);
    expect(run).toThrow(/- NODE_ENV:/);
  });

  it("rejects a DATABASE_URL that is not a Postgres URL", () => {
    expect(() => validateEnv({ DATABASE_URL: "mysql://u:p@h/db" })).toThrow(/DATABASE_URL/);
  });

  it("never puts the value (it holds a password) into the error message", () => {
    try {
      validateEnv({ DATABASE_URL: "mysql://admin:topsecret@h/db" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("topsecret");
    }
  });
});
