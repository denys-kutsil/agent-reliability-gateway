import { describe, expect, it } from "vitest";
import type { HttpCall, Route } from "../types.js";
import { InMemoryRouteTable } from "./in-memory-route-table.js";

const calendarWrite: Route = {
  id: "calendar-create",
  match: { host: "calendar.example.com", method: "POST", path: "/events" },
  policy: {},
};
const calendarAny: Route = {
  id: "calendar-any",
  match: { host: "calendar.example.com", path: "/events/*" },
  policy: {},
};
const table = new InMemoryRouteTable([calendarWrite, calendarAny]);

const call = (method: HttpCall["method"], url: string): HttpCall => ({
  method,
  url,
  headers: {},
  taskId: "t",
});

describe("InMemoryRouteTable", () => {
  it("matches host, method and exact path", async () => {
    expect(await table.find(call("POST", "https://calendar.example.com/events"))).toBe(
      calendarWrite,
    );
  });

  it("ignores the query string and the port", async () => {
    const found = await table.find(call("POST", "https://calendar.example.com:8443/events?x=1"));
    expect(found).toBe(calendarWrite);
  });

  it("matches a path prefix written with a trailing star, any method", async () => {
    expect(await table.find(call("GET", "https://calendar.example.com/events/42"))).toBe(
      calendarAny,
    );
  });

  it("does not match another method, host or path", async () => {
    expect(await table.find(call("DELETE", "https://calendar.example.com/events"))).toBeUndefined();
    expect(await table.find(call("POST", "https://other.example.com/events"))).toBeUndefined();
    expect(await table.find(call("POST", "https://calendar.example.com/other"))).toBeUndefined();
  });

  it("is case-insensitive for the host and returns nothing for a bad URL", async () => {
    expect(await table.find(call("POST", "https://CALENDAR.example.com/events"))).toBe(
      calendarWrite,
    );
    expect(await table.find(call("POST", "not a url"))).toBeUndefined();
  });
});
