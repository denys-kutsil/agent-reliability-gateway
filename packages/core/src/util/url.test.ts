import { describe, expect, it } from "vitest";
import { parseUrl } from "./url.js";

describe("parseUrl", () => {
  it("returns the lower-case host and the path without query or fragment", () => {
    expect(parseUrl("https://API.Example.com/a/b?x=1#top")).toEqual({
      host: "api.example.com",
      path: "/a/b",
    });
  });

  it("drops the port and defaults the path to /", () => {
    expect(parseUrl("http://localhost:8081")).toEqual({ host: "localhost", path: "/" });
  });

  it("returns undefined when it is not an http(s) URL", () => {
    expect(parseUrl("ftp://x/y")).toBeUndefined();
    expect(parseUrl("nonsense")).toBeUndefined();
  });

  it("matches the path the request will reach, not how it is spelled", () => {
    expect(parseUrl("https://a.com/calendar/../admin")?.path).toBe("/admin");
    expect(parseUrl("https://a.com/calendar/%2e%2e/admin")?.path).toBe("/admin");
  });
});
