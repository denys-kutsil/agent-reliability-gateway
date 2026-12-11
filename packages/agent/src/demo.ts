import { formatMetricsTable, RouteMetrics } from "@arg/core";
import { DEFAULT_RUN, runConfig, type RunConfig } from "./runner.js";
import { summarize, type Summary } from "./metrics.js";

// Usage: tsx src/demo.ts [--tasks=30] [--profile=high]
// A small illustration, not an experiment: the real numbers come from `pnpm experiment:*`.
const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k = "", v = ""] = a.replace(/^--/, "").split("=");
    return [k, v] as const;
  }),
);
const tasks = Number(args.get("tasks") ?? 30);
const profile = args.get("profile") ?? "high";
if (profile !== "low" && profile !== "high") throw new Error(`unknown profile: ${profile}`);

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
const label: Record<RunConfig, string> = { A: "A  no gateway", B: "B", C: "C  gateway" };

console.log(
  `Demo: ${String(tasks)} tasks (calendar + email + CRM each), fault profile "${profile}".`,
);
console.log("Mock providers run inside this process: no Docker, no AWS, no keys.\n");

const metrics = new RouteMetrics();
const summaries: [RunConfig, Summary][] = [];
for (const config of ["A", "C"] as const) {
  console.log(`running ${label[config]} ...`);
  const records = await runConfig(config, {
    ...DEFAULT_RUN,
    tasks,
    profile,
    ...(config === "C" ? { metrics } : {}),
  });
  summaries.push([config, summarize(profile, records)]);
}

console.log("\nResult (duplicates are counted from the providers' own state):");
console.table(
  summaries.map(([config, s]) => ({
    config: label[config],
    "tasks done": pct(s.successRate),
    "tasks with duplicate": `${String(s.tasksWithDuplicates)} of ${String(s.tasks)}`,
    "duplicate records": s.totalDuplicates,
    "p95 ms": Math.round(s.p95LatencyMs),
    "calls/task": s.callsPerTask.toFixed(2),
  })),
);
console.log("\nGateway (C), per route:");
console.log(formatMetricsTable(metrics.snapshot()));
console.log("\nSmall sample, so read it as an illustration. Full runs: pnpm experiment:a / :c.");
