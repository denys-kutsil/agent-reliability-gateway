import type { RouteTable, Upstream, UpstreamRequest, UpstreamResult } from "@arg/core";
import { resolveSecret } from "./secrets.js";

/** Headers that carry credentials. The agent has no keys, so whatever it sends here is dropped. */
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
]);

/**
 * Wraps the real upstream: removes any credentials the agent sent and adds the key of the matching
 * route from its secret reference. The key exists only here, after the pipeline, so it reaches
 * neither the idempotency key, nor the audit, nor the agent.
 */
export function withRouteAuth(
  inner: Upstream,
  routes: RouteTable,
  env: Record<string, string | undefined>,
): Upstream {
  return {
    async send(request: UpstreamRequest): Promise<UpstreamResult> {
      const route = await routes.find({
        method: request.method,
        url: request.url,
        headers: request.headers,
        taskId: "",
      });
      const own = route?.auth?.header.toLowerCase();
      const headers = Object.fromEntries(
        Object.entries(request.headers).filter(([name]) => {
          const lower = name.toLowerCase();
          return !CREDENTIAL_HEADERS.has(lower) && lower !== own;
        }),
      );
      if (route?.auth) {
        const key = resolveSecret(route.auth.secretRef, env);
        if (key === undefined) {
          return { kind: "network_error", message: `no key available for route ${route.id}` };
        }
        headers[route.auth.header] = key;
      }
      return inner.send({ ...request, headers });
    },
  };
}
