import type { Upstream, UpstreamRequest, UpstreamResult } from "@arg/core";

/** The real network: one HTTP request, failures as values (the pipeline decides what to do). */
export class FetchUpstream implements Upstream {
  async send(request: UpstreamRequest): Promise<UpstreamResult> {
    try {
      const res = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
      return {
        kind: "response",
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: await res.text(),
      };
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") return { kind: "timeout" };
      return {
        kind: "network_error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
