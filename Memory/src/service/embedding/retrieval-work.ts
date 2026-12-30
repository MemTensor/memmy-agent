import { retrievalDocumentForMemory, retrievalDocumentSourceHash } from "../../algorithm/plugin-algorithms.js";
import type { EmbeddingConfig } from "../../config/index.js";
import { accountKey } from "../../model/account-gate.js";
import { EmbeddingInputLimitError, planOpenAiEmbeddingInputs } from "../../model/openai-embedding-inputs.js";
import type { EmbeddingRetryRecord, Repositories } from "../../storage/repositories.js";
import type { MemoryRow } from "../../types.js";
import { stableHash } from "../../utils/id.js";
import { externalSkillGeneration } from "../evidence/history-skill-policy.js";

/** Safe to pass to the maintenance thread. Credential rotation alone never
 * creates a new paid operation for an unchanged document. */
export function retrievalEmbeddingScope(config: EmbeddingConfig) {
  const owner = accountKey(config);
  const identity = [owner, config.provider, config.model, config.endpoint, config.actualModelContext?.presetId];
  // Changing a local input budget can make an unsent input eligible. It
  // cannot settle a previously dispatched request for the very same model.
  const modelKey = stableHash([...identity, config.maxInputTokens, config.maxInputBytes]);
  return { owner, modelKey, requestKey: stableHash(identity),
    model: config.model, maxInputTokens: config.maxInputTokens, maxInputBytes: config.maxInputBytes };
}

export type RetrievalEmbeddingScope = ReturnType<typeof retrievalEmbeddingScope>;

/** Only a proven rejection is recoverable. Missing provenance, uncertain
 * dispatches and exhausted attempts stay closed even after another success. */
export function embeddingRecoveryKey(
  runtime: Repositories["runtime"], retry: EmbeddingRetryRecord, scope?: RetrievalEmbeddingScope
): string | undefined {
  if (!scope || retry.status !== "failed" ||
      (retry.blockedReason !== "credit_risk" && retry.blockedReason !== "input_limit")) return;
  const key = runtime.getEmbeddingRetryModelSteps(retry.id)?.recoveryKey;
  if (typeof key !== "string" || !key) return;
  if (retry.blockedReason === "credit_risk") {
    if (key !== scope.owner) return;
    const recovery = runtime.getKv(key)?.value as { recoveredAt?: number } | undefined;
    return (recovery?.recoveredAt ?? 0) > retry.updatedAt ? key : undefined;
  }
  if (key === scope.modelKey) return;
  try {
    planOpenAiEmbeddingInputs([retry.sourceText || "(empty)"], scope.model, scope.maxInputTokens, scope.maxInputBytes, true);
    return key;
  } catch (error) {
    if (!(error instanceof EmbeddingInputLimitError)) throw error;
    return;
  }
}

/** The scan, cold upgrade and worker startup must consult the same history,
 * even if an older build used different dedupe keys for the same work. */
export function retrievalEmbeddingWork(
  runtime: Repositories["runtime"], memory: MemoryRow, scope?: RetrievalEmbeddingScope, leased = false
) {
  const generation = externalSkillGeneration(memory);
  if (!leased && runtime.getPendingJob(memory.id, "embedding", undefined, undefined, generation)) return;
  const sourceHash = retrievalDocumentSourceHash(memory);
  const recovery = scope?.owner ? runtime.getKv(scope.owner)?.value as { recoveredAt?: number } | undefined : undefined;
  const recoveredAt = recovery?.recoveredAt ?? 0;
  if (memory.memoryLayer === "Skill") {
    const retry = runtime.getEmbeddingRetryByTarget("skill", memory.id, "vec");
    if (retry && retry.status !== "succeeded" && retry.sourceText === retrievalDocumentForMemory(memory)
      && !embeddingRecoveryKey(runtime, retry, scope)) return;
  }
  const previous = runtime.retrievalEmbeddingOutcome(memory.id, memory.userId, sourceHash, generation,
    scope?.modelKey, scope?.requestKey, generation ? memory.contentHash : undefined);
  if (previous?.status === "failed") return;
  if (previous?.status === "dead_letter") {
    // A healthy probe only clears a confirmed rejection. It says nothing
    // about the outcome of an earlier paid call or its remaining attempts.
    if (previous.blocked_reason !== "credit_risk" || recoveredAt <= Date.parse(previous.updated_at)) return;
  }
  return {
    dedupeKey: `embedding:retrieval-v2:${memory.id}:${sourceHash}${generation ? `:${generation}` : ""}`,
    payload: {
      retrievalSourceHash: sourceHash,
      ...(generation ? { externalSkillGeneration: generation } : {}),
      ...(scope ? { retrievalModelKey: scope.modelKey, retrievalRequestKey: scope.requestKey } : {})
    }
  };
}
