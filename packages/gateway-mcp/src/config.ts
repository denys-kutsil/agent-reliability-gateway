import { readFile } from "node:fs/promises";
import {
  parseGatewayConfig,
  pipelineOptionsOf,
  routesOf,
  type PipelineOptions,
  type Route,
} from "@arg/core";

export interface GatewayConfig {
  routes: Route[];
  options: PipelineOptions;
}

/**
 * Parses the text of `reliability.yaml` with the core's schema, the only one: `default`,
 * `allowedHosts`, `budget` and the routes are read and checked there. Throws a ConfigError that
 * names every bad field.
 */
export function parseConfig(text: string): GatewayConfig {
  const config = parseGatewayConfig(text);
  return { routes: routesOf(config), options: pipelineOptionsOf(config) };
}

/** No file means no rules: with the default settings every call is denied, which is the safe start. */
export async function loadConfig(path: string): Promise<GatewayConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseConfig("");
    throw error;
  }
  return parseConfig(text);
}
