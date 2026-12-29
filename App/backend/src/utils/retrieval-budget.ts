import { interactiveRetrievalTimeoutMs } from "@memmy/local-api-contracts";

export const RETRIEVAL_BUDGET_HEADER = "x-memmy-retrieval-budget-ms";

/** Match the Memory HTTP parser. Zero is an expired request, never a default. */
export function retrievalDeadlineAt(header: string | string[] | undefined, elapsedMs: number): number {
  return performance.now() + interactiveRetrievalTimeoutMs(process.env, header) - elapsedMs;
}
