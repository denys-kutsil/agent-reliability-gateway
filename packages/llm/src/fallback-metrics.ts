export interface ProviderStats {
  /** Requests this provider answered. */
  answered: number;
  /** Calls to this provider that ended in an error. */
  failed: number;
  /** Times the chain skipped it because its circuit was open. */
  skipped: number;
}

export interface FallbackStats {
  requests: number;
  answered: number;
  /** Answers that came from a provider other than the first one in the chain. */
  fallbackAnswers: number;
  /** `fallbackAnswers / answered`; 0 while nothing was answered. */
  fallbackShare: number;
  /** Requests that ended in an error: a wrong request, or no provider could answer. */
  failed: number;
  providers: Record<string, ProviderStats>;
}

/** Counters of one fallback chain, in memory. */
export class FallbackMetrics {
  #requests = 0;
  #answered = 0;
  #fallbackAnswers = 0;
  #failed = 0;
  readonly #providers = new Map<string, ProviderStats>();

  request(): void {
    this.#requests++;
  }

  answered(provider: string, viaFallback: boolean): void {
    this.#answered++;
    if (viaFallback) this.#fallbackAnswers++;
    this.#provider(provider).answered++;
  }

  providerFailed(provider: string): void {
    this.#provider(provider).failed++;
  }

  skipped(provider: string): void {
    this.#provider(provider).skipped++;
  }

  failed(): void {
    this.#failed++;
  }

  snapshot(): FallbackStats {
    return {
      requests: this.#requests,
      answered: this.#answered,
      fallbackAnswers: this.#fallbackAnswers,
      fallbackShare: this.#answered === 0 ? 0 : this.#fallbackAnswers / this.#answered,
      failed: this.#failed,
      providers: Object.fromEntries([...this.#providers].map(([name, s]) => [name, { ...s }])),
    };
  }

  #provider(name: string): ProviderStats {
    let stats = this.#providers.get(name);
    if (!stats) {
      stats = { answered: 0, failed: 0, skipped: 0 };
      this.#providers.set(name, stats);
    }
    return stats;
  }
}
