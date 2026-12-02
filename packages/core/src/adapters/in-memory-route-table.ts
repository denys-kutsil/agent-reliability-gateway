import type { RouteTable } from "../ports.js";
import { parseUrl } from "../url.js";
import type { HttpCall, Route } from "../types.js";

/** A fixed list of rules; the first one that matches wins. */
export class InMemoryRouteTable implements RouteTable {
  readonly #routes: readonly Route[];

  constructor(routes: readonly Route[]) {
    this.#routes = routes;
  }

  find(call: HttpCall): Promise<Route | undefined> {
    const target = parseUrl(call.url);
    if (target === undefined) return Promise.resolve(undefined);
    const route = this.#routes.find(
      ({ match }) =>
        match.host.toLowerCase() === target.host &&
        (match.method === undefined || match.method === call.method) &&
        pathMatches(match.path, target.path),
    );
    return Promise.resolve(route);
  }
}

/** Exact path, or a prefix when the pattern ends with `*`. */
function pathMatches(pattern: string, path: string): boolean {
  return pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern === path;
}
