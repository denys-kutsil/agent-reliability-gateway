/** US dollars per million tokens. Input and output are priced apart. */
export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

/** Model name (as sent in the request) to its price. Lives in config: prices change. */
export type PriceTable = Readonly<Record<string, ModelPrice>>;

/** Null when the model is not in the table; the caller must not treat that as free. */
export function costUsd(
  prices: PriceTable,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const price = Object.hasOwn(prices, model) ? prices[model] : undefined;
  if (!price) return null;
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}
