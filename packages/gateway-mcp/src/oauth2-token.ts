import type { Clock, Upstream } from "@arg/core";

/** What the rule says about where the token comes from. The client secret is passed apart. */
export interface TokenSource {
  tokenUrl: string;
  clientId: string;
  scope?: string;
}

interface Cached {
  token: string;
  expiresAt: number;
}

/** The token endpoint did not give us a token. Nothing was sent to the real API. */
export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenError";
  }
}

const cacheKey = (source: TokenSource): string =>
  [source.tokenUrl, source.clientId, source.scope ?? ""].join("|");

/**
 * OAuth2 client credentials: fetches an access token and keeps it until shortly before it
 * expires. Ten parallel calls with no token wait for one request, not ten (single flight).
 * The token request goes through the plain upstream, so tests script it like any provider.
 */
export class OAuth2TokenProvider {
  readonly #cache = new Map<string, Cached>();
  readonly #inflight = new Map<string, Promise<string>>();

  constructor(
    private readonly upstream: Upstream,
    private readonly clock: Clock,
    private readonly options: { skewMs?: number; timeoutMs?: number } = {},
  ) {}

  async token(source: TokenSource, clientSecret: string): Promise<string> {
    const key = cacheKey(source);
    const cached = this.#cache.get(key);
    if (cached && this.clock.now() < cached.expiresAt) return cached.token;

    const running = this.#inflight.get(key);
    if (running) return running;
    const request = this.#fetch(source, clientSecret).finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, request);
    return request;
  }

  /**
   * The provider rejected this token: forget it. Only if it is still the cached one, so ten calls
   * that all got a 401 with the same old token cause one refresh, not ten.
   */
  invalidate(source: TokenSource, rejected: string): void {
    const key = cacheKey(source);
    if (this.#cache.get(key)?.token === rejected) this.#cache.delete(key);
  }

  async #fetch(source: TokenSource, clientSecret: string): Promise<string> {
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (source.scope !== undefined) form.set("scope", source.scope);
    // RFC 6749 2.3.1: the client authenticates with HTTP Basic, both parts form-encoded first
    const basic = Buffer.from(
      `${encodeURIComponent(source.clientId)}:${encodeURIComponent(clientSecret)}`,
    ).toString("base64");

    const result = await this.upstream.send({
      method: "POST",
      url: source.tokenUrl,
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      timeoutMs: this.options.timeoutMs ?? 10_000,
    });
    if (result.kind !== "response") throw new TokenError("the token endpoint did not answer");
    if (result.status !== 200) {
      throw new TokenError(`the token endpoint answered ${String(result.status)}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.body);
    } catch {
      throw new TokenError("the token endpoint did not answer with JSON");
    }
    const { access_token: token, expires_in: expiresIn } = (parsed ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof token !== "string" || token === "") {
      throw new TokenError("the token answer has no access_token");
    }
    // No `expires_in` is allowed by the spec; assume a short life rather than a forever token.
    const lifetimeMs = (typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : 300) * 1000;
    const skewMs = this.options.skewMs ?? 30_000;
    this.#cache.set(cacheKey(source), {
      token,
      expiresAt: this.clock.now() + Math.max(0, lifetimeMs - skewMs),
    });
    return token;
  }
}
