import { describe, expect, it } from "vitest";
import {
  createPipeline,
  FakeClock,
  InMemoryAuditSink,
  InMemoryBudgetStore,
  InMemoryCircuitStore,
  InMemoryEventBus,
  InMemoryIdempotencyStore,
  InMemoryRateLimitStore,
  InMemoryRouteTable,
  type CallOutcome,
  type HttpCall,
  type Route,
  type Upstream,
  type UpstreamRequest,
  type UpstreamResult,
} from "@arg/core";
import { createMockApp, defaultDeps, type EntityKind, type MockHandler } from "@arg/providers-mock";

/**
 * Acceptance test of ARG-10: the provider does the work but the answer is lost
 * ("lost_response", the mode that creates duplicates). The real mock providers run in process.
 */

/** The first POST is executed by the provider, then its answer is lost. */
function losingFirstAnswer(inner: MockHandler): MockHandler {
  let lost = false;
  return async (req) => {
    const res = await inner(req);
    if (req.method === "POST" && !lost) {
      lost = true;
      return { ...res, abortAfterMs: 1000 };
    }
    return res;
  };
}

/** Plays the network: hands the request to the mock app; a dropped answer becomes a timeout. */
function mockUpstream(app: MockHandler): Upstream {
  return {
    async send(request: UpstreamRequest): Promise<UpstreamResult> {
      const url = new URL(request.url);
      const res = await app({
        method: request.method,
        path: url.pathname,
        query: url.searchParams,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]),
        ),
        body: request.body ?? "",
      });
      if (res.abortAfterMs !== undefined) return { kind: "timeout" };
      return { kind: "response", status: res.status, headers: res.headers, body: res.body };
    },
  };
}

const RETRY = { maxAttempts: 3, baseDelayMs: 10, capDelayMs: 50 };
const routes: Route[] = [
  {
    id: "calendar",
    match: { host: "mock.local", path: "/calendar/*" },
    policy: {
      retry: RETRY,
      idempotency: { keyFrom: ["clientRef"] },
      reconcile: { path: "/calendar/events?clientRef={body.clientRef}" },
    },
  },
  {
    id: "email",
    match: { host: "mock.local", path: "/email/*" },
    policy: { retry: RETRY, idempotency: { header: "Idempotency-Key" } },
  },
  // CRM has no search and no idempotency key: nothing can tell whether the create happened.
  { id: "crm", match: { host: "mock.local", path: "/crm/*" }, policy: { retry: RETRY } },
];

function setup() {
  const deps = defaultDeps();
  const clock = new FakeClock(1000);
  const handle = createPipeline({
    clock,
    routes: new InMemoryRouteTable(routes),
    upstream: mockUpstream(losingFirstAnswer(createMockApp(deps))),
    idempotency: new InMemoryIdempotencyStore(clock),
    rateLimits: new InMemoryRateLimitStore(clock),
    circuits: new InMemoryCircuitStore(clock),
    budgets: new InMemoryBudgetStore(),
    audit: new InMemoryAuditSink(),
    events: new InMemoryEventBus(),
    random: () => 0.5,
  });
  const run = async (call: HttpCall): Promise<CallOutcome> => {
    let done = false;
    const promise = handle(call).finally(() => (done = true));
    while (!done) {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      if (!done) await clock.advance(50);
    }
    return promise;
  };
  const count = async (kind: EntityKind, ref: string) =>
    (await deps.store.findByClientRef(kind, ref)).length;
  return { run, count };
}

const base = { headers: {}, taskId: "t1" } as const;

describe("response lost after the provider did the work", () => {
  it("Calendar: reconcile finds the event, 0 duplicates", async () => {
    const { run, count } = setup();
    const out = await run({
      ...base,
      method: "POST",
      url: "https://mock.local/calendar/events",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Sync",
        start: "2026-01-01T10:00:00Z",
        end: "2026-01-01T11:00:00Z",
        clientRef: "cal-1",
      }),
    });
    expect(out).toMatchObject({ kind: "response", status: 200 });
    expect(await count("calendar_event", "cal-1")).toBe(1);
  });

  it("Email: the repeat carries the same Idempotency-Key, the provider drops it, 0 duplicates", async () => {
    const { run, count } = setup();
    const out = await run({
      ...base,
      method: "POST",
      url: "https://mock.local/email/messages",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        to: "a@example.com",
        subject: "Hi",
        body: "Hello",
        client_ref: "mail-1",
      }).toString(),
    });
    expect(out.kind).toBe("response");
    expect(await count("email_message", "mail-1")).toBe(1);
  });

  it("CRM (limitation): no way to check, so the result is unknown and nothing is repeated", async () => {
    const { run, count } = setup();
    const out = await run({
      ...base,
      method: "POST",
      url: "https://mock.local/crm/rpc",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        method: "contacts.create",
        params: { name: "Ann", email: "ann@example.com", clientRef: "crm-1" },
      }),
    });
    expect(out.kind).toBe("unknown");
    // the contact exists once; the agent is told "unknown" instead of repeating blindly
    expect(await count("crm_contact", "crm-1")).toBe(1);
  });
});
