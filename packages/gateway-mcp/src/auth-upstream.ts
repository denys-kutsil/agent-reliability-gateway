import {
  authSchemeOf,
  systemClock,
  type Clock,
  type RouteAuth,
  type RouteTable,
  type Upstream,
  type UpstreamRequest,
  type UpstreamResult,
} from "@arg/core";
import { OAuth2TokenProvider, TokenError } from "./oauth2-token.js";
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
 * A token we could not get is the provider's login being down, not a network failure of a call:
 * nothing was sent, so even a write may be repeated. A 503 says exactly that to the pipeline.
 */
const TOKEN_UNAVAILABLE: UpstreamResult = {
  kind: "response",
  status: 503,
  headers: {},
  body: JSON.stringify({ error: "token_unavailable" }),
};

type OAuth2Auth = Extract<RouteAuth, { scheme: "oauth2" }>;

/** The request with the secret added, in the way the route's scheme says. */
function sign(
  request: UpstreamRequest,
  headers: Record<string, string>,
  auth: Exclude<RouteAuth, OAuth2Auth>,
  secret: string,
): UpstreamRequest {
  switch (auth.scheme) {
    case "bearer":
      return { ...request, headers: { ...headers, Authorization: `Bearer ${secret}` } };
    case "basic": {
      const value = Buffer.from(`${auth.username}:${secret}`).toString("base64");
      return { ...request, headers: { ...headers, Authorization: `Basic ${value}` } };
    }
    case "query": {
      const url = new URL(request.url);
      // `set`, not `append`: a value the agent put in this parameter is replaced
      url.searchParams.set(auth.param, secret);
      return { ...request, url: url.toString(), headers };
    }
    case "header":
    case undefined:
      return { ...request, headers: { ...headers, [auth.header]: secret } };
  }
}

/** The header this route's scheme sets itself; the agent's own copy is dropped too. */
function ownHeader(auth: RouteAuth): string | undefined {
  switch (authSchemeOf(auth)) {
    case "header":
      return "header" in auth ? auth.header : undefined;
    case "query":
      return undefined;
    default:
      return "authorization";
  }
}

/**
 * Wraps the real upstream: removes any credentials the agent sent and signs the call the way the
 * matching route says, with a key read from its secret reference. The key exists only here,
 * after the pipeline, so it reaches neither the idempotency key, nor the audit, nor the agent.
 *
 * OAuth2: one 401 means the token may have expired or been revoked, so the token is replaced and
 * the call is sent once more. A 401 means the provider refused before doing anything, so even a
 * write is safe to send again. A second 401 goes back to the pipeline, which raises the alert
 * and does not try again: a loop here would hammer the provider with a key that is wrong.
 */
export function withRouteAuth(
  inner: Upstream,
  routes: RouteTable,
  env: Record<string, string | undefined>,
  options: { clock?: Clock } = {},
): Upstream {
  const tokens = new OAuth2TokenProvider(inner, options.clock ?? systemClock);

  return {
    async send(request: UpstreamRequest): Promise<UpstreamResult> {
      const route = await routes.find({
        method: request.method,
        url: request.url,
        headers: request.headers,
        taskId: "",
      });
      const own = route?.auth ? ownHeader(route.auth)?.toLowerCase() : undefined;
      const headers = Object.fromEntries(
        Object.entries(request.headers).filter(([name]) => {
          const lower = name.toLowerCase();
          return !CREDENTIAL_HEADERS.has(lower) && lower !== own;
        }),
      );
      const auth = route?.auth;
      if (!route || !auth) return inner.send({ ...request, headers });

      const secret = resolveSecret(auth.secretRef, env);
      if (secret === undefined) {
        return { kind: "network_error", message: `no key available for route ${route.id}` };
      }
      if (auth.scheme !== "oauth2") return inner.send(sign(request, headers, auth, secret));

      const send = async (token: string): Promise<UpstreamResult> =>
        inner.send({ ...request, headers: { ...headers, Authorization: `Bearer ${token}` } });
      try {
        const token = await tokens.token(auth, secret);
        const result = await send(token);
        if (result.kind !== "response" || result.status !== 401) return result;
        tokens.invalidate(auth, token);
        return await send(await tokens.token(auth, secret));
      } catch (error) {
        if (error instanceof TokenError) return TOKEN_UNAVAILABLE;
        throw error;
      }
    },
  };
}
