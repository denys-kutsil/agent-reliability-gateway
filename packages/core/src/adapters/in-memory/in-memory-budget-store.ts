import type { BudgetDecision, BudgetLimits, BudgetStore } from "../../ports.js";

interface Used {
  calls: number;
  costUsd: number;
}

/** Calls and money per task. No `await` inside a method, so parallel callers cannot interleave. */
export class InMemoryBudgetStore implements BudgetStore {
  readonly #used = new Map<string, Used>();

  consume(taskId: string, limits: BudgetLimits): Promise<BudgetDecision> {
    const used = this.#used.get(taskId) ?? { calls: 0, costUsd: 0 };
    // The cost check comes first: a task that has spent its money stops, whatever its call count.
    if (used.costUsd >= limits.maxCostUsd) {
      return Promise.resolve({ allowed: false, exceeded: "cost", ...used });
    }
    if (used.calls + 1 > limits.maxCalls) {
      return Promise.resolve({ allowed: false, exceeded: "calls", ...used });
    }
    this.#used.set(taskId, { ...used, calls: used.calls + 1 });
    return Promise.resolve({ allowed: true, callsLeft: limits.maxCalls - used.calls - 1 });
  }

  addCost(taskId: string, costUsd: number): Promise<void> {
    if (!Number.isFinite(costUsd) || costUsd < 0) {
      return Promise.reject(new RangeError(`costUsd must be a finite number >= 0, got ${costUsd}`));
    }
    const used = this.#used.get(taskId) ?? { calls: 0, costUsd: 0 };
    this.#used.set(taskId, { ...used, costUsd: used.costUsd + costUsd });
    return Promise.resolve();
  }
}
