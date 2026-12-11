import type { Route } from "@arg/core";

/** Gateway configurations of the experiment. A has no gateway at all. */
export type GatewayConfig = "B" | "C";

/** Virtual host the agent talks to; the upstream adapter maps it to the real mock server. */
export const MOCK_HOST = "mock.local";

const RETRY = { maxAttempts: 3, baseDelayMs: 50, capDelayMs: 200 };

/**
 * B: retries only (429 / 503 on any method, timeouts on reads); no idempotency, no reconcile.
 * C: the same retries, plus idempotency and reconcile where the provider allows it.
 * The CRM mock has no search and no idempotency header, so it gets the same rules in B and C.
 */
export function routesFor(config: GatewayConfig): Route[] {
  const c = config === "C";
  return [
    {
      id: "calendar",
      match: { host: MOCK_HOST, path: "/calendar/*" },
      policy: {
        retry: RETRY,
        ...(c && {
          idempotency: { keyFrom: ["clientRef"] },
          reconcile: { path: "/calendar/events?clientRef={body.clientRef}" },
        }),
      },
    },
    {
      id: "email",
      match: { host: MOCK_HOST, path: "/email/*" },
      policy: { retry: RETRY, ...(c && { idempotency: { header: "Idempotency-Key" } }) },
    },
    { id: "crm", match: { host: MOCK_HOST, path: "/crm/*" }, policy: { retry: RETRY } },
  ];
}
