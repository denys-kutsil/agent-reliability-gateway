import { mkdir, appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AuditEntry, AuditSink } from "@arg/core";

/** Local mode: one JSON line per call. In AWS the same port writes batches to S3. */
export class FileAuditSink implements AuditSink {
  readonly #path: string;
  #ready: Promise<unknown> | undefined;

  constructor(path: string) {
    this.#path = path;
  }

  async record(entry: AuditEntry): Promise<void> {
    this.#ready ??= mkdir(dirname(this.#path), { recursive: true });
    await this.#ready;
    await appendFile(this.#path, `${JSON.stringify(entry)}\n`);
  }
}
