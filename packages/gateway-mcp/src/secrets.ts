import type { Route } from "@arg/core";

/**
 * Secret references in route rules: `env:NAME` reads an environment variable. `ssm:/path` is for
 * AWS and not available in local mode yet. The value never goes into config, audit or logs.
 */
export function resolveSecret(
  ref: string,
  env: Record<string, string | undefined>,
): string | undefined {
  if (ref.startsWith("env:")) return env[ref.slice("env:".length)] || undefined;
  return undefined;
}

/** Problems to fix before the gateway starts: a rule whose key cannot be read would fail every call. */
export function missingSecrets(
  routes: readonly Route[],
  env: Record<string, string | undefined>,
): string[] {
  const problems: string[] = [];
  for (const route of routes) {
    if (!route.auth) continue;
    const { secretRef } = route.auth;
    if (secretRef.startsWith("ssm:")) {
      problems.push(`route "${route.id}": ${secretRef} (SSM) is not supported in local mode yet`);
    } else if (resolveSecret(secretRef, env) === undefined) {
      problems.push(`route "${route.id}": environment variable ${secretRef.slice(4)} is not set`);
    }
  }
  return problems;
}
