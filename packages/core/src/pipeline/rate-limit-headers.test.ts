import { describe, expect, it } from "vitest";
import { parseRateLimitHeaders, rateSignalOf } from "./rate-limit-headers.js";

const NOW = 1_800_000_000_000; // 2027-01-15, in ms

describe("parseRateLimitHeaders", () => {
  it("reads the IETF draft RateLimit and RateLimit-Policy headers", () => {
    expect(
      parseRateLimitHeaders(
        { RateLimit: "limit=100, remaining=40, reset=30", "RateLimit-Policy": "100;w=50" },
        NOW,
      ),
    ).toEqual({ limit: 100, remaining: 40, resetMs: 30_000, ratePerSecond: 2 });
  });

  it("reads the older RateLimit-* headers", () => {
    expect(
      parseRateLimitHeaders(
        { "RateLimit-Limit": "10", "RateLimit-Remaining": "0", "RateLimit-Reset": "5" },
        NOW,
      ),
    ).toEqual({ limit: 10, remaining: 0, resetMs: 5000 });
  });

  it("reads X-RateLimit-* headers, whatever their case", () => {
    expect(
      parseRateLimitHeaders({ "x-ratelimit-limit": "60", "X-RATELIMIT-REMAINING": "59" }, NOW),
    ).toEqual({ limit: 60, remaining: 59 });
  });

  it("takes X-RateLimit-Reset as Unix time when the number is that big, else as seconds", () => {
    const epoch = String(NOW / 1000 + 20);
    expect(parseRateLimitHeaders({ "X-RateLimit-Reset": epoch }, NOW).resetMs).toBe(20_000);
    expect(parseRateLimitHeaders({ "X-RateLimit-Reset": "20" }, NOW).resetMs).toBe(20_000);
    // a reset time already in the past is "now", never a negative wait
    expect(
      parseRateLimitHeaders({ "X-RateLimit-Reset": String(NOW / 1000 - 5) }, NOW).resetMs,
    ).toBe(0);
  });

  it("ignores values that are not plain numbers", () => {
    expect(
      parseRateLimitHeaders(
        { "X-RateLimit-Limit": "-1", "X-RateLimit-Remaining": "lots", "X-RateLimit-Reset": "" },
        NOW,
      ),
    ).toEqual({});
  });

  it("gives no rate when the window is unknown or zero", () => {
    expect(parseRateLimitHeaders({ RateLimit: "limit=100" }, NOW).ratePerSecond).toBeUndefined();
    expect(
      parseRateLimitHeaders({ RateLimit: "limit=100", "RateLimit-Policy": "100;w=0" }, NOW)
        .ratePerSecond,
    ).toBeUndefined();
  });

  it("returns nothing for an answer without rate-limit headers", () => {
    expect(parseRateLimitHeaders({ "Content-Type": "application/json" }, NOW)).toEqual({});
  });
});

describe("rateSignalOf", () => {
  it("a 429 uses Retry-After in seconds", () => {
    expect(rateSignalOf({ status: 429, headers: { "Retry-After": "3" } }, NOW)).toEqual({
      kind: "rate_limited",
      retryAfterMs: 3000,
    });
  });

  it("a 429 uses Retry-After as an HTTP date", () => {
    const date = new Date(NOW + 4000).toUTCString();
    expect(rateSignalOf({ status: 429, headers: { "retry-after": date } }, NOW)).toEqual({
      kind: "rate_limited",
      retryAfterMs: 4000,
    });
  });

  it("a 429 without Retry-After falls back to the reset header, then to nothing", () => {
    expect(rateSignalOf({ status: 429, headers: { "X-RateLimit-Reset": "7" } }, NOW)).toEqual({
      kind: "rate_limited",
      retryAfterMs: 7000,
    });
    expect(rateSignalOf({ status: 429, headers: {} }, NOW)).toEqual({ kind: "rate_limited" });
  });

  it("a success carries what the headers said", () => {
    expect(
      rateSignalOf(
        { status: 200, headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "2" } },
        NOW,
      ),
    ).toEqual({ kind: "ok", remaining: 0, resetMs: 2000 });
  });
});
