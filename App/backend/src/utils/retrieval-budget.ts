export const RETRIEVAL_BUDGET_HEADER = "x-memmy-retrieval-budget-ms";
export const RETRIEVAL_TIMEOUT_MS = 8_000;

/** Match the Memory HTTP parser. Zero is an expired request, never a default. */
export function retrievalDeadlineAt(header: string | string[] | undefined, elapsedMs: number): number {
  const budget = typeof header === "string" && /^\d{1,10}$/.test(header)
    ? Math.min(Number(header), RETRIEVAL_TIMEOUT_MS) : RETRIEVAL_TIMEOUT_MS;
  return performance.now() + budget - elapsedMs;
}
