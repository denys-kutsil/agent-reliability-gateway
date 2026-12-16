import type { AuditSink } from "@arg/core";

/**
 * Sends each entry to every sink. One sink failing must not stop the others or break the call, so
 * errors are reported on stderr and swallowed. (The S3 sink never throws from `record` anyway.)
 */
export function fanOutAuditSink(...sinks: AuditSink[]): AuditSink {
  return {
    record: async (entry) => {
      const results = await Promise.allSettled(sinks.map((sink) => sink.record(entry)));
      for (const result of results) {
        if (result.status === "rejected") console.error("audit sink failed", result.reason);
      }
    },
  };
}
