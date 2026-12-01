import { z } from "zod";

/** Works with the local docker-compose Postgres, so the app starts without a .env. */
const LOCAL_DATABASE_URL = "postgresql://arg:arg@127.0.0.1:5432/arg";

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    HOST: z.string().min(1).default("127.0.0.1"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  })
  .superRefine((env, ctx) => {
    // The local default is a convenience for development only; production must be explicit.
    if (env.NODE_ENV === "production" && env.DATABASE_URL === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["DATABASE_URL"],
        message: "is required in production",
      });
    }
  })
  .transform((env) => ({ ...env, DATABASE_URL: env.DATABASE_URL ?? LOCAL_DATABASE_URL }));

export type Env = z.infer<typeof schema>;

/**
 * Fail fast: called once at startup. A bad or missing variable stops the app and names the
 * variable. The message never contains the value, because DATABASE_URL holds a password.
 */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => `  - ${i.path.join(".") || "(env)"}: ${i.message}`);
  throw new Error(`Invalid environment:\n${lines.join("\n")}`);
}
