import type { RouteTable } from "../../ports.js";
import { parseUrl } from "../../util/url.js";
import type { HttpCall, Route } from "../../types.js";

/**
 * A fixed list of rules. When several match, the most specific wins: an exact path beats a prefix,
 * a longer prefix beats a shorter one, a rule for one method beats one for any method. Ties go to
 * the rule written first.
 */
export class InMemoryRouteTable implements RouteTable {
  readonly #routes: readonly Route[];

  constructor(routes: readonly Route[]) {
    this.#routes = routes;
  }

  find(call: HttpCall): Promise<Route | undefined> {
    const target = parseUrl(call.url);
    if (target === undefined) return Promise.resolve(undefined);
    let best: { route: Route; score: [number, number] } | undefined;
    for (const route of this.#routes) {
      const { match } = route;
      if (
        match.host.toLowerCase() !== target.host ||
        (match.method !== undefined && match.method !== call.method) ||
        !pathMatches(match.path, target.path)
      ) {
        continue;
      }
      const score: [number, number] = [
        pathSpecificity(match.path),
        match.method === undefined ? 0 : 1,
      ];
      if (
        best === undefined ||
        score[0] > best.score[0] ||
        (score[0] === best.score[0] && score[1] > best.score[1])
      ) {
        best = { route, score };
      }
    }
    return Promise.resolve(best?.route);
  }
}

/** Exact path, or a prefix when the pattern ends with `*`. */
function pathMatches(pattern: string, path: string): boolean {
  return pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern === path;
}

/** Exact paths beat any prefix; among prefixes the longer one wins. */
function pathSpecificity(pattern: string): number {
  return pattern.endsWith("*") ? pattern.length - 1 : Number.MAX_SAFE_INTEGER;
}
