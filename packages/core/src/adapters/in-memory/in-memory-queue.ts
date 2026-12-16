import type { JobMessage, Queue } from "../../ports.js";

export interface InMemoryQueueOptions {
  /** After this many failed deliveries a message goes to `deadLetters`, as SQS does with a DLQ. */
  maxReceiveCount?: number;
  /** On: `send` starts delivery by itself (local mode). Off: tests call `drain()`. */
  auto?: boolean;
}

/**
 * A queue in memory with the SQS behaviour that matters: at-least-once delivery, redelivery when
 * the consumer throws, and a dead-letter list after `maxReceiveCount` failures. It has no
 * visibility timeout: a failed message is delivered again in the next round.
 */
export class InMemoryQueue implements Queue {
  /** Messages that failed `maxReceiveCount` times. In AWS these are in the DLQ and raise an alarm. */
  readonly deadLetters: JobMessage[] = [];
  readonly #maxReceiveCount: number;
  readonly #auto: boolean;
  #pending: { message: JobMessage; receives: number }[] = [];
  #handler: ((message: JobMessage) => Promise<void>) | undefined;
  #draining: Promise<void> | undefined;

  constructor(options: InMemoryQueueOptions = {}) {
    this.#maxReceiveCount = options.maxReceiveCount ?? 3;
    this.#auto = options.auto ?? false;
  }

  /** The consumer. It acknowledges a message by returning and refuses it by throwing. */
  consume(handler: (message: JobMessage) => Promise<void>): void {
    this.#handler = handler;
  }

  send(message: JobMessage): Promise<void> {
    this.#pending.push({ message, receives: 0 });
    if (this.#auto) setTimeout(() => void this.drain(), 0);
    return Promise.resolve();
  }

  /** Delivers until every message is acknowledged or dead-lettered. */
  drain(): Promise<void> {
    // One delivery loop at a time, so a message is never handled by two loops at once.
    this.#draining ??= this.#run().finally(() => {
      this.#draining = undefined;
    });
    return this.#draining;
  }

  async #run(): Promise<void> {
    const handler = this.#handler;
    if (!handler) throw new Error("InMemoryQueue has no consumer: call consume() first");
    while (this.#pending.length > 0) {
      const round = this.#pending;
      this.#pending = [];
      for (const item of round) {
        item.receives++;
        try {
          await handler(item.message);
        } catch {
          if (item.receives >= this.#maxReceiveCount) this.deadLetters.push(item.message);
          else this.#pending.push(item);
        }
      }
    }
  }
}
