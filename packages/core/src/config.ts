import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import type { PipelineOptions } from "./pipeline/pipeline.js";
import { HTTP_METHODS, type Route, type RouteAuth } from "./types.js";

/**
 * `reliability.yaml`: how the gateway treats calls to each API. This is the only place a new API
 * is connected; no gateway code ever names a provider. Parsing works on text, so the core stays
 * free of file access: whoever starts the gateway reads the file and hands the text over.
 *
 * Secrets never appear here, only references ("env:NAME", "ssm:/path").
 */

const positiveInt = z.number().int().positive();

/** Also used by the LLM fallback chain's config (`@arg/llm`), so both check it the same way. */
export const circuitBreakerSchema = z
  .object({ failureThreshold: positiveInt, windowMs: positiveInt, cooldownMs: positiveInt })
  .strict();

const secretRef = z
  .string()
  .regex(/^(env:[A-Za-z_][A-Za-z0-9_]*|ssm:\/\S+)$/, 'must look like "env:NAME" or "ssm:/path"');

/** Which extra fields each scheme needs. `scope` is the only optional one. */
const AUTH_FIELDS = {
  header: ["header"],
  bearer: [],
  basic: ["username"],
  query: ["param"],
  oauth2: ["tokenUrl", "clientId", "scope"],
} as const;
const AUTH_OPTIONAL = new Set(["scope"]);

/** The token request carries the client secret, so it goes over TLS (a local mock may use http). */
const isSafeTokenUrl = (text: string): boolean => {
  const url = URL.parse(text);
  if (!url) return false;
  return url.protocol === "https:" || ["localhost", "127.0.0.1"].includes(url.hostname);
};

const authSchema = z
  .object({
    scheme: z.enum(["header", "bearer", "basic", "query", "oauth2"]).optional(),
    header: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    param: z.string().min(1).optional(),
    tokenUrl: z.string().optional(),
    clientId: z.string().min(1).optional(),
    scope: z.string().min(1).optional(),
    secretRef,
  })
  .strict()
  // One flat shape, checked per scheme, so an error names the field (routes[0].auth.secretRef).
  .superRefine((auth, ctx) => {
    const scheme = auth.scheme ?? "header";
    const allowed: readonly string[] = AUTH_FIELDS[scheme];
    for (const field of new Set(Object.values(AUTH_FIELDS).flat())) {
      const present = (auth as Record<string, unknown>)[field] !== undefined;
      if (present && !allowed.includes(field)) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `not used by the "${scheme}" scheme`,
        });
      } else if (!present && allowed.includes(field) && !AUTH_OPTIONAL.has(field)) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `required by the "${scheme}" scheme`,
        });
      }
    }
    if (auth.tokenUrl !== undefined && !isSafeTokenUrl(auth.tokenUrl)) {
      ctx.addIssue({
        code: "custom",
        path: ["tokenUrl"],
        message: "must be an https:// URL (http only for localhost)",
      });
    }
  })
  .transform((auth): RouteAuth => {
    const { secretRef: ref } = auth;
    switch (auth.scheme ?? "header") {
      case "bearer":
        return { scheme: "bearer", secretRef: ref };
      case "basic":
        return { scheme: "basic", username: auth.username ?? "", secretRef: ref };
      case "query":
        return { scheme: "query", param: auth.param ?? "", secretRef: ref };
      case "oauth2":
        return {
          scheme: "oauth2",
          tokenUrl: auth.tokenUrl ?? "",
          clientId: auth.clientId ?? "",
          ...(auth.scope === undefined ? {} : { scope: auth.scope }),
          secretRef: ref,
        };
      case "header":
        // keep the original shape: a rule without `scheme` stays `{ header, secretRef }`
        return {
          ...(auth.scheme === undefined ? {} : { scheme: "header" as const }),
          header: auth.header ?? "",
          secretRef: ref,
        };
    }
  });

const rateLimitSchema = z
  .object({ capacity: positiveInt, refillPerSecond: z.number().positive() })
  .strict();

const routeSchema = z
  .object({
    id: z.string().min(1),
    match: z
      .object({
        host: z.string().min(1),
        method: z.enum(HTTP_METHODS).optional(),
        path: z.string().startsWith("/", 'must start with "/"'),
      })
      .strict(),
    /** `async`: queue the call and answer with a job id. Needs a queue (local mode has one). */
    mode: z.enum(["sync", "async"]).optional(),
    auth: authSchema.optional(),
    policy: z
      .object({
        idempotency: z
          .object({
            keyFrom: z.array(z.string().min(1)).min(1).optional(),
            header: z.string().optional(),
          })
          .strict()
          .optional(),
        retry: z
          .object({ maxAttempts: positiveInt, baseDelayMs: positiveInt, capDelayMs: positiveInt })
          .strict()
          .refine((r) => r.capDelayMs >= r.baseDelayMs, "capDelayMs must not be below baseDelayMs")
          .optional(),
        rateLimit: rateLimitSchema.optional(),
        circuitBreaker: circuitBreakerSchema.optional(),
        reconcile: z
          .object({
            path: z.string().startsWith("/", 'must start with "/"'),
            itemsField: z.string().min(1).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export const gatewayConfigSchema = z
  .object({
    /** What happens to a call no route matches: only audit it, or deny it. */
    default: z.enum(["audit-only", "deny"]).default("deny"),
    /** When present, calls to any other host are denied, whatever the routes say. */
    allowedHosts: z.array(z.string().min(1)).optional(),
    /** Per-task limits. Without it the pipeline's own defaults apply. */
    budget: z
      .object({ maxCalls: positiveInt, maxCostUsd: z.number().nonnegative() })
      .strict()
      .optional(),
    /**
     * For routes with no `rateLimit`: one bucket per host, learning from 429s. Without it the
     * gateway applies its own conservative default (ADR-016).
     */
    defaultRateLimit: rateLimitSchema.optional(),
    routes: z.array(routeSchema).default([]),
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.routes.forEach((route, i) => {
      if (seen.has(route.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", i, "id"],
          message: `duplicate route id "${route.id}"`,
        });
      }
      seen.add(route.id);
    });
  });

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

/** The config file is wrong. The message names every problem with its place in the file. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid reliability.yaml:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * Text of `reliability.yaml` -> checked config. An empty file is valid: no routes, deny by default.
 * Throws ConfigError listing every problem, so a broken file is fixed in one go at startup.
 */
export function parseGatewayConfig(text: string): GatewayConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text) ?? {};
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const line = error.linePos?.[0]?.line;
      throw new ConfigError([
        `not valid YAML${line === undefined ? "" : ` (line ${String(line)})`}: ${error.message.split("\n")[0] ?? ""}`,
      ]);
    }
    throw error;
  }
  const result = gatewayConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${z.core.toDotPath(i.path) || "(top level)"}: ${i.message}`),
    );
  }
  return result.data;
}

/** The routes in the shape the route table takes. */
export function routesOf(config: GatewayConfig): Route[] {
  return config.routes.map(({ auth, ...route }) => ({ ...route, ...(auth && { auth }) }));
}

/** The config's pipeline settings: unknown hosts, the host allowlist and the task budget. */
export function pipelineOptionsOf(config: GatewayConfig): PipelineOptions {
  return {
    allowUnknownHosts: config.default === "audit-only",
    ...(config.allowedHosts && { allowedHosts: config.allowedHosts }),
    ...(config.budget && { budget: config.budget }),
    ...(config.defaultRateLimit && { defaultRateLimit: config.defaultRateLimit }),
  };
}
