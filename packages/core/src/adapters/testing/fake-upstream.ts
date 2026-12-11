import type { Upstream } from "../../ports.js";
import type { UpstreamRequest, UpstreamResult } from "../../types.js";

const OK: UpstreamResult = { kind: "response", status: 200, headers: {}, body: "{}" };

/**
 * A provider you script. Queue the answers you want with `enqueue`; when the queue is empty it
 * answers `fallback` (200 by default). Every request it receives is kept in `requests`.
 */
export class FakeUpstream implements Upstream {
  readonly requests: UpstreamRequest[] = [];
  readonly #queue: (UpstreamResult | ((request: UpstreamRequest) => UpstreamResult))[] = [];
  fallback: UpstreamResult | ((request: UpstreamRequest) => UpstreamResult) = OK;

  enqueue(...answers: (UpstreamResult | ((request: UpstreamRequest) => UpstreamResult))[]): this {
    this.#queue.push(...answers);
    return this;
  }

  send(request: UpstreamRequest): Promise<UpstreamResult> {
    this.requests.push(request);
    const answer = this.#queue.shift() ?? this.fallback;
    return Promise.resolve(typeof answer === "function" ? answer(request) : answer);
  }
}
