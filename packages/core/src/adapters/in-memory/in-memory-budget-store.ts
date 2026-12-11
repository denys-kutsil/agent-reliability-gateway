import type { BudgetDecision, BudgetLimits, BudgetStore } from "../../ports.js";

/** Counts calls per task. Cost accounting (LLM calls) comes with the budget ticket. */
export class InMemoryBudgetStore implements BudgetStore {
  readonly #calls = new Map<string, number>();

  consume(taskId: string, limits: BudgetLimits): Promise<BudgetDecision> {
    const used = this.#calls.get(taskId) ?? 0;
    if (used + 1 > limits.maxCalls) return Promise.resolve({ allowed: false, exceeded: "calls" });
    this.#calls.set(taskId, used + 1);
    return Promise.resolve({ allowed: true, callsLeft: limits.maxCalls - used - 1 });
  }
}
