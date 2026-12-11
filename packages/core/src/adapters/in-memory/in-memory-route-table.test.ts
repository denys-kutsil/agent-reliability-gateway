import { describe, expect, it } from "vitest";
import type { HttpCall, Route } from "../../types.js";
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

  it("the most specific rule wins, whatever the order in the file", async () => {
    const any = { id: "any", match: { host: "a.com", path: "/*" }, policy: {} };
    const events = { id: "events", match: { host: "a.com", path: "/events/*" }, policy: {} };
    const exact = { id: "exact", match: { host: "a.com", path: "/events/new" }, policy: {} };
    const post = {
      id: "post",
      match: { host: "a.com", method: "POST", path: "/events/*" },
      policy: {},
    } as const;
    const call = (method: "GET" | "POST", path: string) => ({
      method,
      url: `https://a.com${path}`,
      headers: {},
      taskId: "t",
    });
    const table = new InMemoryRouteTable([any, events, exact, post]);
    expect((await table.find(call("GET", "/other")))?.id).toBe("any");
    expect((await table.find(call("GET", "/events/1")))?.id).toBe("events");
    expect((await table.find(call("GET", "/events/new")))?.id).toBe("exact");
    expect((await table.find(call("POST", "/events/1")))?.id).toBe("post");
  });
});
