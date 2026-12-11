import type { HttpMethod, Upstream, UpstreamResult } from "@arg/core";

/**
 * Sends the gateway's requests to the mock server over HTTP. It also numbers the requests per
 * `x-request-id` (the `x-attempt` header) so that every request, whoever repeats it, draws its own
 * fault, and counts them so the runner can report real provider traffic per task.
 */
export class CountingUpstream implements Upstream {
  readonly requests = new Map<string, number>();
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl;
  }

  async send(request: {
    method: HttpMethod;
    url: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
  }): Promise<UpstreamResult> {
    const id = request.headers["x-request-id"] ?? "";
    const attempt = this.requests.get(id) ?? 0;
    this.requests.set(id, attempt + 1);

    const url = new URL(request.url);
    try {
      const res = await fetch(`${this.#baseUrl}${url.pathname}${url.search}`, {
        method: request.method,
        headers: { ...request.headers, "x-attempt": String(attempt) },
        ...(request.body === undefined ? {} : { body: request.body }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
      return {
        kind: "response",
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: await res.text(),
      };
    } catch {
      // A dropped connection and a read timeout look the same to the caller: no answer.
      return { kind: "timeout" };
    }
  }
}
