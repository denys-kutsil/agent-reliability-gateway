# ADR-016: Access schemes in the route rule, and rate limits that learn (AIMD)

Status: accepted.

## Context

A route could only put one raw value into one header. Real APIs also use bearer tokens, basic auth,
a key in the query and OAuth2 client credentials. Rate limits were whatever the rule said; a route
with no `rateLimit` had none, and the provider's `Retry-After` was the only thing read from an
answer.

## Decision

- **Schemes.** `auth` takes an optional `scheme`: `header` (the default, the old
  `{ header, secretRef }` form is unchanged), `bearer`, `basic` (`username`), `query` (`param`) and
  `oauth2` (`tokenUrl`, `clientId`, `scope`). All of them have `secretRef`, so the startup check for
  unreadable secrets still sees every one. Fields a scheme does not use are an error. A token URL
  must be `https` (`http` only for localhost), because the client secret travels in it.
- **OAuth2** lives in `gateway-mcp`, next to the code that adds keys, not in the core. The token is
  cached until `expires_in` minus 30 s; parallel calls share one token request. A token we cannot
  get becomes a synthetic 503: nothing was sent, so even a write can be repeated.
- **401.** `withRouteAuth` replaces the token once and sends the call again; a 401 means the
  provider refused before doing anything, so this is safe for writes too. A second 401 goes to the
  pipeline: no retry (a 401 is never retryable), the event `KeyInvalid` is raised, the agent gets
  `failed / unauthorized`. A route with a static key gets the alert on its first 401.
- **Learning.** `RateLimitStore` gets two optional methods, `observe(key, limit, signal)` and
  `learned()`. After every answer the pipeline reads the headers (`Retry-After`, `RateLimit`,
  `RateLimit-Policy`, `RateLimit-*`, `X-RateLimit-*`) and tells the bucket. In the in-memory store:
  - a 429 halves the refill rate (floor 0.2/s) and empties the bucket; `Retry-After` blocks every
    caller of that bucket until then; `remaining: 0` with a reset time does the same;
  - 10 successes in a row add 10 % of the ceiling, never above it (AIMD);
  - the ceiling is the configured rate. It goes down when the headers name a lower rate
    (`limit / window`), and after a 429 that came with at least 3 calls in the last second, to 75 %
    of that call rate. Without this, AIMD climbs back and hits the same wall every few seconds; a
    test showed it. Only a restart or a new config raises the ceiling again.
- **Defaults.** `PipelineOptions.defaultRateLimit`: a route with no `rateLimit` shares one bucket
  per host (`host:<name>`) built from it, and that bucket learns. The core sets no default, so runs
  A, B and C are unchanged. `gateway-mcp` sets 5 requests a second (burst 5), changeable with
  `defaultRateLimit` in `reliability.yaml`.
- **Operator view.** `gateway://status` lists every bucket with its current and top rate, the number
  of 429s, and a text like "429s started at ~8/s, suggest a limit of 6/s". The gateway never applies
  a suggestion itself: a wrong limit could break somebody's integration.

## Consequences

- An API with no published limits and no headers is found only from its first 429s. The first few
  calls can be refused by the provider.
- A busy host with no rule now waits or is refused above 5 requests a second. Set `defaultRateLimit`
  or a `rateLimit` on the route for more.
- Not done: `DynamoRateLimitStore` does not implement `observe`, so on AWS the configured rate stays
  (the methods are optional; nothing breaks). The "2 at once" cap per host from the plan is not
  built, only the rate. Learned state is lost on restart. `pnpm routes:suggest` (optional) is not
  built. SSM secrets are still unsupported in local mode.
