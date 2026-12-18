import {
  authSchemeOf,
  type AuthScheme,
  type LearnedRate,
  type Route,
  type RouteMetrics,
  type RouteStats,
} from "@arg/core";

export interface GatewayStatus {
  /** The rules the gateway enforces, without secrets (only the scheme and the auth header name). */
  routes: {
    id: string;
    match: Route["match"];
    authScheme?: AuthScheme;
    authHeader?: string;
    policy: Route["policy"];
  }[];
  /** Counters per route, busiest first. Calls with no matching rule are under "(no route)". */
  stats: RouteStats[];
  /**
   * What the gateway learned about each rate-limit bucket (a route, or `host:<name>`). A
   * suggestion is only text for the operator: the gateway never applies it by itself, because a
   * wrong limit could break somebody's integration.
   */
  rateLimits: (LearnedRate & { suggestion?: string })[];
}

const perSecond = (n: number): string => `${String(Math.round(n * 10) / 10)}/s`;

/** What `gateway://status` returns. Read-only: the agent can look, not change anything. */
export function buildStatus(
  routes: readonly Route[],
  metrics: RouteMetrics,
  learned: readonly LearnedRate[] = [],
): GatewayStatus {
  return {
    routes: routes.map((r) => {
      const header = r.auth ? ownHeaderName(r.auth) : undefined;
      return {
        id: r.id,
        match: r.match,
        ...(r.auth ? { authScheme: authSchemeOf(r.auth) } : {}),
        ...(header ? { authHeader: header } : {}),
        policy: r.policy,
      };
    }),
    stats: metrics.snapshot(),
    rateLimits: learned.map((l) => ({
      ...l,
      ...(l.hint && {
        suggestion:
          `429s started at ~${perSecond(l.hint.observedPerSecond)}, ` +
          `suggest a limit of ${perSecond(l.hint.suggestedPerSecond)}`,
      }),
    })),
  };
}

function ownHeaderName(auth: NonNullable<Route["auth"]>): string | undefined {
  if ("header" in auth) return auth.header;
  return auth.scheme === "query" ? undefined : "Authorization";
}
