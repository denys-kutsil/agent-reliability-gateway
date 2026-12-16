import type { CallOutcome } from "../../types.js";
import type { Clock, Job, JobClaim, JobStore } from "../../ports.js";

interface Stored {
  job: Job;
  /** While RUNNING: when another worker may take the job over. */
  leaseUntil: number;
}

/** Jobs in a Map. No `await` inside a method, so parallel callers cannot interleave in one step. */
export class InMemoryJobStore implements JobStore {
  readonly #jobs = new Map<string, Stored>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  create(job: Job): Promise<{ created: true } | { created: false; job: Job }> {
    const existing = this.#jobs.get(job.jobId);
    if (existing) return Promise.resolve({ created: false, job: { ...existing.job } });
    this.#jobs.set(job.jobId, { job: { ...job }, leaseUntil: 0 });
    return Promise.resolve({ created: true });
  }

  get(jobId: string): Promise<Job | undefined> {
    const stored = this.#jobs.get(jobId);
    return Promise.resolve(stored && { ...stored.job });
  }

  claim(jobId: string, leaseMs: number): Promise<JobClaim> {
    const stored = this.#jobs.get(jobId);
    if (!stored) return Promise.resolve({ state: "missing" });
    const { job } = stored;
    if (job.status === "COMPLETED" || job.status === "FAILED") {
      return Promise.resolve({ state: "finished", job: { ...job } });
    }
    const now = this.#clock.now();
    if (job.status === "RUNNING" && stored.leaseUntil >= now) {
      return Promise.resolve({ state: "busy" });
    }
    stored.job = { ...job, status: "RUNNING" };
    stored.leaseUntil = now + leaseMs;
    return Promise.resolve({ state: "claimed", job: { ...stored.job } });
  }

  finish(jobId: string, status: "COMPLETED" | "FAILED", result: CallOutcome): Promise<void> {
    const stored = this.#jobs.get(jobId);
    if (stored && stored.job.status !== "COMPLETED" && stored.job.status !== "FAILED") {
      stored.job = { ...stored.job, status, result };
    }
    return Promise.resolve();
  }
}
