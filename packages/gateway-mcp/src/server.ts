import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HTTP_METHODS, type CallOutcome, type HttpMethod, type Job } from "@arg/core";

export const INSTRUCTIONS =
  "Call external HTTP APIs only through the http_request tool. The gateway adds API keys, " +
  "retries safe failures, and will not run the same write twice. Do not send credentials " +
  "(they are removed) and do not try other ways to reach these APIs.";

const TOOL_DESCRIPTION =
  "Make an HTTP request to an external API. Use it for every call to a provider API. " +
  "The gateway adds the API key itself, enforces rate limits and per-task budgets, retries 429/503, " +
  "and after a timed-out write checks whether the action happened instead of repeating it blindly. " +
  "Send the same body again if a result says in_progress or unknown: it will not run twice. " +
  "Pass a stable taskId in _meta so repeated actions of one task are recognised. " +
  "If the result has a jobId, the call runs in the background: use get_job_result.";

const JOB_TOOL_DESCRIPTION =
  "Read the result of a call that returned a jobId. While the status is QUEUED or RUNNING, wait a " +
  "few seconds and call again. COMPLETED and FAILED are final and carry the provider's answer or " +
  "the reason it failed.";

const inputShape = {
  method: z.enum(HTTP_METHODS),
  url: z.string().describe("Absolute URL, e.g. https://calendar.example.com/events"),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional().describe("Raw request body, usually JSON text"),
};

export interface ServerDeps {
  handle: (call: {
    method: HttpMethod;
    url: string;
    headers: Record<string, string>;
    body?: string;
    taskId: string;
  }) => Promise<CallOutcome>;
  /** When given, the server also offers `get_job_result` (for routes with `mode: async`). */
  getJob?: (jobId: string) => Promise<Job | undefined>;
  /** Used when the client sends no taskId in _meta. */
  defaultTaskId: string;
  /** When given, the server also offers the read-only resource `gateway://status`. */
  status?: () => unknown;
}

/** What the agent reads: the provider's answer, or a plain explanation with a hint what to do. */
export function outcomeToResult(outcome: CallOutcome): {
  content: { type: "text"; text: string }[];
  isError?: boolean;
} {
  const text = (value: unknown) => ({
    type: "text" as const,
    text: JSON.stringify(value, null, 2),
  });
  switch (outcome.kind) {
    case "response":
      return {
        content: [text({ status: outcome.status, body: outcome.body, replayed: outcome.replayed })],
        ...(outcome.status >= 400 ? { isError: true } : {}),
      };
    case "denied":
      return {
        content: [text({ error: outcome.reason, message: outcome.message, hint: outcome.hint })],
        isError: true,
      };
    case "queued":
      return {
        content: [
          text({
            jobId: outcome.jobId,
            status: "QUEUED",
            hint: "The call runs in the background. Call get_job_result with this jobId until the status is COMPLETED or FAILED.",
          }),
        ],
      };
    case "in_progress":
      return {
        content: [
          text({
            error: "in_progress",
            message: "The same action is already running.",
            hint: "Wait a few seconds and send the same request again; it will not run twice.",
          }),
        ],
        isError: true,
      };
    case "unknown":
      return {
        content: [
          text({
            error: "unknown",
            message: outcome.message,
            hint: "The action may or may not have happened. Check with a read request before repeating it.",
          }),
        ],
        isError: true,
      };
    case "failed":
      return {
        content: [
          text({
            error: "failed",
            errorClass: outcome.errorClass,
            status: outcome.status,
            message: outcome.message,
            hint:
              outcome.errorClass === "permanent"
                ? "Fix the request (arguments, path or body); repeating it unchanged will fail again."
                : "The provider is failing. Retries are used up; wait a while before trying again.",
          }),
        ],
        isError: true,
      };
  }
}

/** A job's status, and once it is final the same answer a direct call would have given. */
export function jobToResult(job: Job): ReturnType<typeof outcomeToResult> {
  const head = {
    type: "text" as const,
    text: JSON.stringify({ jobId: job.jobId, status: job.status }),
  };
  if (job.result === undefined) {
    return {
      content: [
        head,
        {
          type: "text" as const,
          text: JSON.stringify({ hint: "Not finished yet. Wait a few seconds and call again." }),
        },
      ],
    };
  }
  const result = outcomeToResult(job.result);
  return {
    content: [head, ...result.content],
    ...(job.status === "FAILED" ? { isError: true } : {}),
  };
}

export function createGatewayServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { name: "agent-reliability-gateway", version: "0.0.0" },
    { instructions: INSTRUCTIONS },
  );
  server.registerTool(
    "http_request",
    { description: TOOL_DESCRIPTION, inputSchema: inputShape },
    async (args, extra) => {
      const meta = extra._meta as { taskId?: unknown } | undefined;
      const taskId =
        typeof meta?.taskId === "string" && meta.taskId ? meta.taskId : deps.defaultTaskId;
      const outcome = await deps.handle({
        method: args.method,
        url: args.url,
        headers: args.headers ?? {},
        ...(args.body === undefined ? {} : { body: args.body }),
        taskId,
      });
      return outcomeToResult(outcome);
    },
  );
  const getJob = deps.getJob;
  if (getJob) {
    server.registerTool(
      "get_job_result",
      { description: JOB_TOOL_DESCRIPTION, inputSchema: { jobId: z.string().min(1) } },
      async ({ jobId }) => {
        const job = await getJob(jobId);
        if (!job) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "job_not_found",
                  message: `No job ${jobId}.`,
                  hint: "Use the jobId exactly as returned by the call. Old jobs are removed after a few days.",
                }),
              },
            ],
            isError: true,
          };
        }
        return jobToResult(job);
      },
    );
  }
  const status = deps.status;
  if (status) {
    // A resource is data to read, not an action: no side effects, safe to read any time.
    server.registerResource(
      "status",
      "gateway://status",
      {
        title: "Gateway status",
        description:
          "Route rules and per-route counters: successes, duplicates, failures, denials, p95 latency.",
        mimeType: "application/json",
      },
      (uri) => ({
        contents: [
          { uri: uri.href, mimeType: "application/json", text: JSON.stringify(status(), null, 2) },
        ],
      }),
    );
  }
  return server;
}
