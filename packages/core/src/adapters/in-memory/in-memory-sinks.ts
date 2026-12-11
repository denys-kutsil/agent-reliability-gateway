import type { AuditEntry, AuditSink, EventBus, GatewayEvent } from "../../ports.js";

/** Keeps every audit line in an array so a test can read it back. */
export class InMemoryAuditSink implements AuditSink {
  readonly entries: AuditEntry[] = [];

  record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
    return Promise.resolve();
  }
}

/** Keeps every published event in an array. */
export class InMemoryEventBus implements EventBus {
  readonly events: GatewayEvent[] = [];

  publish(event: GatewayEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }
}
