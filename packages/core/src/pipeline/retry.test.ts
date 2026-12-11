import { describe, expect, it } from "vitest";
import { fullJitterDelayMs, isRetryable, parseRetryAfterMs, retryDelayMs } from "./retry.js";
import type { UpstreamResult } from "../types.js";

const policy = { maxAttempts: 5, baseDelayMs: 100, capDelayMs: 1000 };
const res = (status: number, headers: Record<string, string> = {}): UpstreamResult => ({
  kind: "response",
  status,
  headers,
  body: "",
});

describe("isRetryable", () => {
  it("retries 429 and 503, for reads and writes", () => {
    for (const method of ["GET", "POST"] as const) {
      expect(isRetryable(method, res(429))).toBe(true);
      expect(isRetryable(method, res(503))).toBe(true);
    }
  });

  it("never retries validation 4xx, 401 or other 5xx", () => {
    for (const status of [400, 401, 403, 404, 409, 422, 500, 502]) {
      expect(isRetryable("GET", res(status))).toBe(false);
    }
  });

  it("retries a read that timed out, never a write", () => {
    expect(isRetryable("GET", { kind: "timeout" })).toBe(true);
    expect(isRetryable("GET", { kind: "network_error", message: "x" })).toBe(true);
    expect(isRetryable("POST", { kind: "timeout" })).toBe(false);
    expect(isRetryable("DELETE", { kind: "network_error", message: "x" })).toBe(false);
  });
});

describe("fullJitterDelayMs", () => {
  it("is random(0, min(cap, base * 2^attempt))", () => {
    expect(fullJitterDelayMs(0, policy, () => 0.5)).toBe(50);
    expect(fullJitterDelayMs(1, policy, () => 0.5)).toBe(100);
    expect(fullJitterDelayMs(2, policy, () => 0.5)).toBe(200);
  });

  it("never passes the cap", () => {
    expect(fullJitterDelayMs(10, policy, () => 0.999999)).toBeLessThan(1000);
    expect(fullJitterDelayMs(10, policy, () => 0.5)).toBe(500);
  });

  it("can be zero and stays below the ceiling", () => {
    expect(fullJitterDelayMs(3, policy, () => 0)).toBe(0);
    for (let i = 0; i < 100; i++) {
      const d = fullJitterDelayMs(2, policy, Math.random);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThan(400);
    }
  });
});

describe("parseRetryAfterMs", () => {
  it("reads seconds, in any header case", () => {
    expect(parseRetryAfterMs({ "Retry-After": "3" }, 0)).toBe(3000);
    expect(parseRetryAfterMs({ "retry-after": "0" }, 0)).toBe(0);
  });

  it("reads an HTTP date relative to now", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfterMs({ "retry-after": "Thu, 01 Jan 2026 00:00:10 GMT" }, now)).toBe(10_000);
    expect(parseRetryAfterMs({ "retry-after": "Wed, 31 Dec 2025 23:59:00 GMT" }, now)).toBe(0);
  });

  it("ignores a missing or garbled header", () => {
    expect(parseRetryAfterMs({}, 0)).toBeUndefined();
    expect(parseRetryAfterMs({ "retry-after": "soon" }, 0)).toBeUndefined();
  });
});

describe("retryDelayMs", () => {
  it("prefers Retry-After over our own jitter", () => {
    expect(retryDelayMs(0, policy, res(429, { "retry-after": "2" }), 0, () => 0.5)).toBe(2000);
  });

  it("uses jitter when there is no Retry-After, or no response at all", () => {
    expect(retryDelayMs(1, policy, res(503), 0, () => 0.5)).toBe(100);
    expect(retryDelayMs(1, policy, { kind: "timeout" }, 0, () => 0.5)).toBe(100);
  });
});
