import { retrievalDocumentForMemory, retrievalDocumentSourceHash } from "../../algorithm/plugin-algorithms.js";
import type { EmbeddingConfig } from "../../config/index.js";
import { accountKey } from "../../model/account-gate.js";
import { EmbeddingInputLimitError, planOpenAiEmbeddingInputs } from "../../model/openai-embedding-inputs.js";
import type { EmbeddingRetryRecord, EvolutionJobRecord, Repositories } from "../../storage/repositories.js";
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
  // Keep both old hashes comparable. Zero means no explicit dimension was sent,
  // unlike an absent field on an older job, whose request shape is unknown.
  const requested = config.extraBody?.dimensions;
  const dimension = config.provider !== "local" && typeof requested === "number" &&
    Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  return { owner, modelKey, requestKey: stableHash(identity), dimension,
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

/** A maintenance run may follow the scan job, but never count a stale
 * completion (including an external Skill from an earlier generation). */
export function retrievalJobSourceCurrent(job: EvolutionJobRecord, memory: MemoryRow): boolean {
  return job.jobType === "embedding" && job.targetMemoryId === memory.id && job.userId === memory.userId &&
    job.payload.externalSkillGeneration === externalSkillGeneration(memory) &&
    (job.payload.retrievalSourceHash !== undefined
      ? job.payload.retrievalSourceHash === retrievalDocumentSourceHash(memory)
      : Boolean(memory.contentHash && job.payload.contentHash === memory.contentHash));
}

function retainedRetrievalJob(
  runtime: Repositories["runtime"], memory: MemoryRow, scope?: RetrievalEmbeddingScope,
  sourceHash = retrievalDocumentSourceHash(memory), generation = externalSkillGeneration(memory)
) {
  const previous = runtime.retrievalEmbeddingOutcome(memory.id, memory.userId, sourceHash, generation,
    scope?.modelKey, scope?.requestKey, generation ? memory.contentHash : undefined, scope?.dimension);
  if (!previous || previous.status === "succeeded") return;
  // Only a confirmed risk rejection is cleared by a later healthy probe.
  if (previous.status === "dead_letter" && previous.blocked_reason === "credit_risk" && scope?.owner) {
    const recovery = runtime.getKv(scope.owner)?.value as { recoveredAt?: number } | undefined;
    if ((recovery?.recoveredAt ?? 0) > Date.parse(previous.updated_at)) return;
  }
  return previous;
}

/** An unsent scan follows the effective model when the worker claims it.
 * Never reset its lease, scheduled retry or accumulated failure count. */
export function skillMaintenanceJob(runtime: Repositories["runtime"], memory: MemoryRow, scope: RetrievalEmbeddingScope) {
  const original = retainedRetrievalJob(runtime, memory, scope);
  if (original) return original;
  const pending = runtime.getPendingJob(memory.id, "embedding", undefined, undefined, externalSkillGeneration(memory));
  if (pending && !pending.payload.modelSteps && pending.blockedReason !== "embedding_dispatch" &&
      retrievalJobSourceCurrent(pending, memory)) return pending;
}

// The retry queue already stores the target, vector field, role and full text.
// Save just the missing destination and generation with its paid dispatch.
export function skillRetryKey(scope: RetrievalEmbeddingScope, memory: MemoryRow) {
  return stableHash([scope.requestKey, externalSkillGeneration(memory), scope.dimension]);
}

export function sameSkillRetry(
  runtime: Repositories["runtime"], retry: EmbeddingRetryRecord, memory: MemoryRow, scope?: RetrievalEmbeddingScope
): boolean {
  if (retry.embedRole !== "query" || retry.sourceText !== retrievalDocumentForMemory(memory)) return false;
  if (!scope || retry.status !== "failed") return true;
  const key = runtime.getEmbeddingRetryModelSteps(retry.id)?.skillRetryKey;
  // Legacy rows have no proof that the destination was different.
  return typeof key !== "string" || key === skillRetryKey(scope, memory) ||
    key === stableHash([scope.requestKey, externalSkillGeneration(memory)]);
}

/** The scan, cold upgrade and worker startup must consult the same history,
 * even if an older build used different dedupe keys for the same work. */
export function retrievalEmbeddingWork(
  runtime: Repositories["runtime"], memory: MemoryRow, scope?: RetrievalEmbeddingScope, leased = false
) {
  const generation = externalSkillGeneration(memory);
  if (!leased && runtime.getPendingJob(memory.id, "embedding", undefined, undefined, generation)) return;
  const sourceHash = retrievalDocumentSourceHash(memory);
  if (memory.memoryLayer === "Skill") {
    const retry = runtime.getEmbeddingRetryByTarget("skill", memory.id, "vec");
    if (retry && retry.status !== "succeeded" && sameSkillRetry(runtime, retry, memory, scope)
      && !embeddingRecoveryKey(runtime, retry, scope)) return;
  }
  const previous = retainedRetrievalJob(runtime, memory, scope, sourceHash, generation);
  if (previous?.status === "failed" || previous?.status === "dead_letter") return;
  return {
    dedupeKey: `embedding:retrieval-v2:${memory.id}:${sourceHash}${generation ? `:${generation}` : ""}`,
    payload: {
      retrievalSourceHash: sourceHash,
      ...(generation ? { externalSkillGeneration: generation } : {}),
      ...(scope && memory.memoryLayer === "Skill" ? { retrievalDimension: scope.dimension } : {}),
      ...(scope ? { retrievalModelKey: scope.modelKey, retrievalRequestKey: scope.requestKey } : {})
    }
  };
}
