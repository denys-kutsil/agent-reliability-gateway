import { resolve } from "node:path";
import { RouteMetrics } from "@arg/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { FetchUpstream } from "./fetch-upstream.js";
import { FileAuditSink } from "./file-audit-sink.js";
import { buildGateway } from "./gateway.js";
import { missingSecrets } from "./secrets.js";
import { createGatewayServer } from "./server.js";
import { buildStatus } from "./status.js";

// stdout belongs to the MCP protocol: every message for a human goes to stderr.
// pnpm runs scripts inside the package directory; INIT_CWD is where the user ran the command.
const base = process.env["INIT_CWD"] ?? process.cwd();
const configPath = process.env["ARG_CONFIG"] ?? resolve(base, "reliability.yaml");
const auditPath = process.env["ARG_AUDIT_FILE"] ?? resolve(base, "audit/audit.jsonl");

const config = await loadConfig(configPath);
const problems = missingSecrets(config.routes, process.env);
if (problems.length > 0) {
  console.error(`Cannot start:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}

const metrics = new RouteMetrics();
const { handle, getJob, learnedLimits } = buildGateway({
  config,
  upstream: new FetchUpstream(),
  audit: new FileAuditSink(auditPath),
  env: process.env,
  metrics,
});
const server = createGatewayServer({
  handle,
  // The tool is offered only when some route is async, so other setups see no extra tool.
  ...(config.routes.some((route) => route.mode === "async") && { getJob }),
  defaultTaskId: "default",
  status: () => buildStatus(config.routes, metrics, learnedLimits()),
});
await server.connect(new StdioServerTransport());
console.error(`gateway-mcp ready: ${config.routes.length} route(s), audit -> ${auditPath}`);
