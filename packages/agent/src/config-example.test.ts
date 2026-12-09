import { readFileSync } from "node:fs";
import { parseGatewayConfig } from "@arg/core";
import { describe, expect, it } from "vitest";

// Lives here because the core has no Node types on purpose (it never touches files).
describe("reliability.example.yaml", () => {
  it("passes the config schema, so the documented example never goes stale", () => {
    const text = readFileSync(
      new URL("../../../reliability.example.yaml", import.meta.url),
      "utf8",
    );
    const config = parseGatewayConfig(text);
    expect(config.routes.map((r) => r.id)).toEqual(["calendar-create", "mail-send"]);
    expect(config.allowedHosts).toEqual(["calendar.example.com", "mail.example.com"]);
  });
});
