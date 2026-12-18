/**
 * Import boundaries of the monorepo (ports and adapters). CI runs `pnpm deps:check`.
 * A rule is code, not a convention: breaking it turns CI red.
 */

// Where the sources live; test files are held to the same rules.
const CORE = "^packages/core/";
const GATEWAY_MCP = "^packages/gateway-mcp/";

// Packages that are workspace neighbours (`@arg/...` resolves to their folder) or real npm modules.
const MOCKS_AND_RAG = {
  path: "^packages/(providers-mock|rag)/",
};
const MOCKS_AND_RAG_BY_NAME = { path: "^@arg/(providers-mock|rag)(/|$)" };
// The model client is the agent's side; the gateway guards calls to HTTP APIs and never calls a model.
const LLM = { path: "^packages/llm/" };
const LLM_BY_NAME = { path: "^@arg/llm(/|$)" };

/** Infrastructure the pure core must never touch. */
// pnpm puts packages under node_modules/.pnpm/<name>@<version>/node_modules/<name>, so the pattern
// is matched against the real path or, when a package is not installed, the name in the import.
// dependency-cruiser does not report `@aws-sdk/*` imports at all, so ESLint (`no-restricted-imports`
// in eslint.config.js) is the check for those.
const INFRASTRUCTURE =
  "(^|node_modules/)(@aws-sdk/|@smithy/|@aws-lambda-powertools/|aws-cdk-lib/|@nestjs/|@prisma/|prisma/|express/|fastify/|pg/|ioredis/|redis/)";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "core-not-to-mocks-or-rag",
      comment: "core is pure logic: it must not know the mock providers or the RAG server.",
      severity: "error",
      from: { path: CORE },
      to: MOCKS_AND_RAG,
    },
    {
      name: "core-not-to-mocks-or-rag-by-name",
      comment: "Same rule for an import written as a package name.",
      severity: "error",
      from: { path: CORE },
      to: MOCKS_AND_RAG_BY_NAME,
    },
    {
      name: "gateway-mcp-not-to-mocks-or-rag",
      comment: "The gateway has no code for any specific API, and RAG is a separate server.",
      severity: "error",
      from: { path: GATEWAY_MCP },
      to: MOCKS_AND_RAG,
    },
    {
      name: "gateway-mcp-not-to-mocks-or-rag-by-name",
      comment: "Same rule for an import written as a package name.",
      severity: "error",
      from: { path: GATEWAY_MCP },
      to: MOCKS_AND_RAG_BY_NAME,
    },
    {
      name: "core-and-gateway-not-to-llm",
      comment:
        "The LLM layer belongs to the agent. The core and the gateway must not depend on it.",
      severity: "error",
      from: { path: `${CORE}|${GATEWAY_MCP}` },
      to: { path: `${LLM.path}|${LLM_BY_NAME.path}` },
    },
    {
      name: "core-not-to-infrastructure",
      comment: "core talks to the outside only through ports: no AWS SDK, databases or frameworks.",
      severity: "error",
      from: { path: CORE },
      to: { path: INFRASTRUCTURE },
    },
    {
      name: "core-not-to-other-packages",
      comment: "core depends on nothing else in the monorepo; everything depends on core.",
      severity: "error",
      from: { path: CORE },
      to: { path: "^packages/(?!core/)" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // `import "./x.js"` in TypeScript means ./x.ts
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".js", ".mjs", ".cjs", ".json"],
    },
    exclude: { path: ["dist", "cdk.out", "generated", "coverage"] },
  },
};
