import type { LlmAuditEntry, LlmAuditSink } from "./types.js";

/** Keeps entries in memory: for tests and local mode. */
export class InMemoryLlmAudit implements LlmAuditSink {
  readonly entries: LlmAuditEntry[] = [];

  async record(entry: LlmAuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}
