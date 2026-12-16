import type { Logger } from "@aws-lambda-powertools/logger";
import type { AuditEntry, AuditSink } from "@arg/core";

/**
 * One structured log line per call, with `taskId` in the line. `requestId` comes from the Lambda
 * context (`logger.addContext(context)` in the handler), so every line has both. Logs are for
 * debugging; the audit trail is the S3 sink. The entry has no keys and no bodies, so neither do
 * these lines.
 */
export class LoggingAuditSink implements AuditSink {
  readonly #logger: Pick<Logger, "info">;

  constructor(logger: Pick<Logger, "info">) {
    this.#logger = logger;
  }

  record(entry: AuditEntry): Promise<void> {
    this.#logger.info("gateway call", { ...entry });
    return Promise.resolve();
  }
}
