import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";
import type { PipelineOptions, Route } from "@arg/core";

const methods = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const;

const routeSchema = z.object({
  id: z.string().min(1),
  match: z.object({
    host: z.string().min(1),
    method: z.enum(methods).optional(),
    path: z.string().startsWith("/"),
  }),
  auth: z.object({ header: z.string().min(1), secretRef: z.string().min(1) }).optional(),
  policy: z
    .object({
      idempotency: z
        .object({ keyFrom: z.array(z.string()).optional(), header: z.string().optional() })
        .optional(),
      retry: z
        .object({
          maxAttempts: z.number().int().min(1),
          baseDelayMs: z.number().min(0),
          capDelayMs: z.number().min(0),
        })
        .optional(),
      rateLimit: z
        .object({ capacity: z.number().positive(), refillPerSecond: z.number().positive() })
        .optional(),
      circuitBreaker: z
        .object({
          failureThreshold: z.number().int().min(1),
          windowMs: z.number().positive(),
          cooldownMs: z.number().positive(),
        })
        .optional(),
      reconcile: z.object({ path: z.string(), itemsField: z.string().optional() }).optional(),
    })
    .default({}),
});

const configSchema = z.object({
  /** false (default): a call with no matching rule is denied. true: passed through, audit only. */
  allowUnknownHosts: z.boolean().default(false),
  budget: z.object({ maxCalls: z.number().int().min(1), maxCostUsd: z.number().min(0) }).optional(),
  routes: z.array(routeSchema).default([]),
});

export interface GatewayConfig {
  routes: Route[];
  options: PipelineOptions;
}

/** Parses the text of `reliability.yaml`. Throws one readable error naming the bad field. */
export function parseConfig(text: string): GatewayConfig {
  const result = configSchema.safeParse(parse(text) ?? {});
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid reliability.yaml:\n  ${issues.join("\n  ")}`);
  }
  const { routes, allowUnknownHosts, budget } = result.data;
  const ids = new Set<string>();
  for (const route of routes) {
    if (ids.has(route.id))
      throw new Error(`Invalid reliability.yaml: duplicate route id "${route.id}"`);
    ids.add(route.id);
  }
  return {
    // The schema has exactly the fields of Route; optional ones are simply absent.
    routes: routes as unknown as Route[],
    options: { allowUnknownHosts, ...(budget ? { budget } : {}) },
  };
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
