import {
  createMockApp,
  defaultDeps,
  InMemoryMockState,
  startMockServer,
  type EntityKind,
  type FaultProfileName,
} from "@arg/providers-mock";
import type { RouteMetrics } from "@arg/core";
import { createGatewayClient, type CountingUpstream } from "./gateway-client.js";
import { createHttpClient, type HttpClient } from "./http-client.js";
import { duplicatesOf, type TaskRecord } from "./metrics.js";
import { runNaiveTask } from "./naive-agent.js";

export interface RunOptions {
  profile: FaultProfileName;
  tasks: number;
  /** Tasks in flight at once. */
  concurrency: number;
  maxAttempts: number;
  /** The agent gives up on one HTTP attempt after this long. */
  timeoutMs: number;
  /** How long the provider hangs on a simulated timeout. Must be longer than `timeoutMs`. */
  hangMs: number;
  /** B and C only: when given, the gateway counts every call per route here. */
  metrics?: RouteMetrics;
}

export const DEFAULT_RUN: Omit<RunOptions, "profile"> = {
  tasks: 200,
  concurrency: 10,
  maxAttempts: 3,
  timeoutMs: 300,
  hangMs: 1000,
};

export type RunConfig = "A" | "B" | "C";
const STEPS = ["calendar", "email", "crm"] as const;

const KINDS: [keyof TaskRecord["created"], EntityKind][] = [
  ["calendar", "calendar_event"],
  ["email", "email_message"],
  ["crm", "crm_contact"],
];

/** Task ids do not depend on the profile or config, so every run sees the same fault draws. */
export const taskIdFor = (index: number) => `task-${String(index + 1).padStart(4, "0")}`;

/** Config A: no gateway. */
export const runConfigA = (options: RunOptions): Promise<TaskRecord[]> => runConfig("A", options);

/**
 * Starts the mock providers in this process, runs the tasks and counts from their state.
 * A: the agent calls the providers directly. B and C: the same naive agent, but every request goes
 * through the gateway pipeline (B retries only, C retries + idempotency + reconcile).
 */
export async function runConfig(config: RunConfig, options: RunOptions): Promise<TaskRecord[]> {
  if (options.hangMs <= options.timeoutMs) {
    throw new Error("hangMs must be longer than timeoutMs, or no request would ever time out");
  }
  const store = new InMemoryMockState();
  const app = createMockApp(defaultDeps({ store }), {
    profile: options.profile,
    hangMs: options.hangMs,
  });
  const { server, port, close } = await startMockServer(app, { port: 0 });
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  let client: HttpClient;
  let upstream: CountingUpstream | undefined;
  if (config === "A") {
    client = createHttpClient(baseUrl, options.timeoutMs);
  } else {
    ({ client, upstream } = createGatewayClient(
      config,
      baseUrl,
      options.timeoutMs,
      options.metrics,
    ));
  }

  try {
    const outcomes = new Array<Awaited<ReturnType<typeof runNaiveTask>>>(options.tasks);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < options.tasks; i = next++) {
        outcomes[i] = await runNaiveTask(client, taskIdFor(i), {
          maxAttempts: options.maxAttempts,
        });
      }
    };
    await Promise.all(Array.from({ length: options.concurrency }, worker));

    // Truth comes from the provider state, not from what the agent saw.
    const records: TaskRecord[] = [];
    for (const outcome of outcomes) {
      const created = { calendar: 0, email: 0, crm: 0 };
      for (const [name, kind] of KINDS) {
        created[name] = (await store.findByClientRef(kind, outcome.taskId)).length;
      }
      // With a gateway, "calls" is the traffic the provider really received (repeats by the agent
      // and by the gateway, reconcile checks), so it compares with A, where the agent is the caller.
      const calls =
        upstream === undefined
          ? outcome.calls
          : STEPS.reduce(
              (n, step) => n + (upstream.requests.get(`${outcome.taskId}-${step}`) ?? 0),
              0,
            );
      records.push({
        config,
        profile: options.profile,
        taskId: outcome.taskId,
        success: outcome.success,
        calls,
        durationMs: Math.round(outcome.durationMs),
        ...(outcome.failedStep === undefined ? {} : { failedStep: outcome.failedStep }),
        created,
        duplicates: KINDS.reduce((acc, [name]) => acc + duplicatesOf(created[name]), 0),
      });
    }
    return records;
  } finally {
    server.closeAllConnections();
    await close();
  }
}
