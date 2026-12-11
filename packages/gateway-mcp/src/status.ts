import type { Route, RouteMetrics, RouteStats } from "@arg/core";

export interface GatewayStatus {
  /** The rules the gateway enforces, without secrets (only the name of the auth header). */
  routes: {
    id: string;
    match: Route["match"];
    authHeader?: string;
    policy: Route["policy"];
  }[];
  /** Counters per route, busiest first. Calls with no matching rule are under "(no route)". */
  stats: RouteStats[];
}

/** What `gateway://status` returns. Read-only: the agent can look, not change anything. */
export function buildStatus(routes: readonly Route[], metrics: RouteMetrics): GatewayStatus {
  return {
    routes: routes.map((r) => ({
      id: r.id,
      match: r.match,
      ...(r.auth ? { authHeader: r.auth.header } : {}),
      policy: r.policy,
    })),
    stats: metrics.snapshot(),
  };
}
