import { randomUUID } from "node:crypto";
import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { AuditEntry, AuditSink } from "@arg/core";

export interface S3AuditSinkOptions {
  bucket: string;
  /** Key prefix; objects land in `<prefix>/date=YYYY-MM-DD/`. */
  prefix?: string;
  /** A full buffer is written in the background. Not a limit: `flush()` writes the rest. */
  batchSize?: number;
  /** If S3 stays down, the oldest entries are dropped past this many (and counted). */
  maxBuffered?: number;
}

/**
 * Audit to S3 as JSONL batches. One object per call would cost one PUT per call, so entries are
 * buffered and written together, grouped by UTC day (`date=YYYY-MM-DD/`, easy to query by day and
 * to expire with a lifecycle rule).
 *
 * `record` never throws and never waits for S3: a failed audit write must not break a call that
 * already happened. The cost is that a Lambda must `await flush()` before it returns, or the
 * buffered entries die with the sandbox. A failed flush keeps the entries for the next one.
 */
export class S3AuditSink implements AuditSink {
  readonly #s3: Pick<S3Client, "send">;
  readonly #bucket: string;
  readonly #prefix: string;
  readonly #batchSize: number;
  readonly #maxBuffered: number;
  #buffer: AuditEntry[] = [];
  #dropped = 0;

  constructor(s3: Pick<S3Client, "send">, options: S3AuditSinkOptions) {
    this.#s3 = s3;
    this.#bucket = options.bucket;
    this.#prefix = (options.prefix ?? "audit").replace(/\/+$/, "");
    this.#batchSize = options.batchSize ?? 500;
    this.#maxBuffered = options.maxBuffered ?? 10_000;
  }

  /** Entries lost because S3 was unreachable for too long. Should stay 0. */
  get dropped(): number {
    return this.#dropped;
  }

  record(entry: AuditEntry): Promise<void> {
    this.#buffer.push(entry);
    if (this.#buffer.length > this.#maxBuffered) {
      this.#buffer.shift();
      this.#dropped++;
    }
    if (this.#buffer.length >= this.#batchSize) {
      // Background write; a failure leaves the entries in the buffer for the next flush.
      this.flush().catch(() => undefined);
    }
    return Promise.resolve();
  }

  /** Writes everything buffered. Throws if any object failed; those entries stay buffered. */
  async flush(): Promise<void> {
    const taken = this.#buffer;
    this.#buffer = [];
    if (taken.length === 0) return;

    const byDay = new Map<string, AuditEntry[]>();
    for (const entry of taken) {
      const day = new Date(entry.at).toISOString().slice(0, 10);
      byDay.set(day, [...(byDay.get(day) ?? []), entry]);
    }

    const results = await Promise.allSettled(
      [...byDay].map(async ([day, entries]) => {
        try {
          await this.#s3.send(
            new PutObjectCommand({
              Bucket: this.#bucket,
              Key: `${this.#prefix}/date=${day}/${String(Date.now())}-${randomUUID()}.jsonl`,
              Body: entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
              ContentType: "application/x-ndjson",
            }),
          );
        } catch (error) {
          // Put the entries back in front of anything recorded meanwhile, so order is kept.
          this.#buffer = [...entries, ...this.#buffer];
          throw error;
        }
      }),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}
