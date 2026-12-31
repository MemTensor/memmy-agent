import { createHash } from "node:crypto";
import { embeddingRetryTargetKindForMemory, embeddingRetryVectorFieldForMemory, primaryEmbeddingText } from "./embedding-pipeline.js";
import { processingJobMatchesMemory } from "../worker/job-handlers.js";
import { isL3FieldSnapshotMemory } from "../l3-field/snapshot-memory.js";
import { retrievalDocumentSourceHash } from "../../algorithm/plugin-algorithms.js";
import type { EmbeddingConfig } from "../../config/index.js";
import { creditFailure } from "../../model/credit-failure.js";
import { accountKey } from "../../model/account-gate.js";
import { EmbeddingInputLimitError, embeddingInputPolicy, planEmbeddingInputs } from "../../model/openai-embedding-inputs.js";
import type { EmbeddingRetryRecord, EmbeddingRetryVectorField, EvolutionJobRecord, Repositories } from "../../storage/repositories.js";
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
  return { owner, modelKey, requestKey: stableHash(identity), dimension, ...embeddingInputPolicy(config) };
}

export type RetrievalEmbeddingScope = ReturnType<typeof retrievalEmbeddingScope>;

function acceptsRejectedInput(scope: RetrievalEmbeddingScope, text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    planEmbeddingInputs([text || "(empty)"], scope);
    return true;
  } catch (error) {
    if (!(error instanceof EmbeddingInputLimitError)) throw error;
    return false;
  }
}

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
  if (key !== scope.modelKey && acceptsRejectedInput(scope, retry.sourceText)) return key;
}

// A main embedding job owns exactly one channel: L1 summary/document or
// L2, L3 and Skill vec/query. The independent action channel never joins it.
export function isPrimaryVector(memory: MemoryRow, field: EmbeddingRetryVectorField, text: string, role?: string) {
  if (field !== embeddingRetryVectorFieldForMemory(memory) || isL3FieldSnapshotMemory(memory)) return false;
  if (role && role !== (memory.memoryLayer === "L1" ? "document" : "query")) return false;
  const source = primaryEmbeddingText(memory);
  return source !== undefined && (source || "(empty)") === (text || "(empty)");
}

// Keep the existing Skill digest and L3 index format. For ordinary work,
// fingerprint the actual rendered input, including bytes beyond stableHash's cap.
export function vectorSourceHash(memory: MemoryRow, text?: string) {
  return memory.memoryLayer === "Skill" ? retrievalDocumentSourceHash(memory)
    : createHash("sha256").update(JSON.stringify((text ?? primaryEmbeddingText(memory)) || "(empty)")).digest("hex");
}

export function vectorVersion(memory: MemoryRow) {
  return memory.memoryLayer === "Skill" ? undefined : memory.version;
}

export function retrievalJobSourceCurrent(job: EvolutionJobRecord, memory: MemoryRow): boolean {
  if (job.jobType !== "embedding" || job.targetMemoryId !== memory.id || job.userId !== memory.userId ||
      !processingJobMatchesMemory(job, memory)) return false;
  if (job.payload.retrievalVersion !== undefined && job.payload.retrievalVersion !== vectorVersion(memory)) return false;
  if (job.payload.retrievalSourceHash !== undefined) return job.payload.retrievalSourceHash === vectorSourceHash(memory);
  return Boolean(memory.contentHash && job.payload.contentHash === memory.contentHash);
}

function retainedRetrievalJob(
  runtime: Repositories["runtime"], memory: MemoryRow, scope?: RetrievalEmbeddingScope,
  sourceHash = vectorSourceHash(memory), generation = externalSkillGeneration(memory), excludeId?: string
) {
  const lookup = {
    target: memory.id, user: memory.userId, hash: sourceHash, generation, excludeId,
    modelKey: scope?.modelKey, requestKey: scope?.requestKey, dimension: scope?.dimension,
    version: vectorVersion(memory),
    legacyContentHash: generation || memory.memoryLayer !== "Skill" ? memory.contentHash : undefined,
    legacyUnboundSince: memory.memoryLayer === "Skill" ? undefined : memory.updatedAt
  };
  let previous = runtime.retrievalEmbeddingOutcome(lookup);
  if (previous?.local_limit_key && scope && previous.local_limit_key !== scope.modelKey &&
      acceptsRejectedInput(scope, primaryEmbeddingText(memory))) {
    // A more recent local rejection on B must not hide an earlier paid outcome on A.
    previous = runtime.retrievalEmbeddingOutcome({ ...lookup, skipLocalLimits: true });
  }
  if (!previous || previous.status === "succeeded") return;
  // Import processing can explicitly reopen a failed L1 stage after a
  // transient outage. Only that recovery job may pass its own old failure.
  if (excludeId && memory.memoryLayer === "L1" && previous.status === "dead_letter" && !previous.blocked_reason) {
    const recovery = runtime.getJob(excludeId)?.payload;
    if ((recovery?.source === "memory.processing.manual_retry" || recovery?.source === "memory.processing.lifecycle_retry") &&
        !creditFailure(String(recovery.previousErrorCode ?? ""))) return;
  }
  // Only a confirmed risk rejection is cleared by a later healthy probe.
  if (previous.status === "dead_letter" && previous.blocked_reason === "credit_risk" && scope?.owner) {
    const recovery = runtime.getKv(scope.owner)?.value as { recoveredAt?: number } | undefined;
    if ((recovery?.recoveredAt ?? 0) > Date.parse(previous.updated_at)) return;
  }
  return { id: previous.id, status: previous.status, blockedReason: previous.blocked_reason };
}

// Ordinary producers need not know the final text or model when enqueueing.
// Only a still-unsent job can bind to today's input without a persisted hash.
export function vectorMaintenanceJob(runtime: Repositories["runtime"], memory: MemoryRow, scope: RetrievalEmbeddingScope) {
  const original = retainedRetrievalJob(runtime, memory, scope);
  if (original) return original;
  const pending = runtime.getPendingJob(memory.id, "embedding", undefined, undefined, externalSkillGeneration(memory));
  if (!pending || pending.payload.modelSteps || pending.blockedReason === "embedding_dispatch") return;
  if (retrievalJobSourceCurrent(pending, memory) || (memory.memoryLayer !== "Skill" && pending.userId === memory.userId &&
      pending.payload.retrievalSourceHash === undefined && processingJobMatchesMemory(pending, memory))) return pending;
}

// The retry queue already stores the target, vector field, role and full text.
// Save just the missing destination and generation with its paid dispatch.
export function vectorRetryKey(scope: RetrievalEmbeddingScope, memory: MemoryRow) {
  if (memory.memoryLayer !== "Skill") {
    return stableHash([scope.requestKey, scope.dimension, memory.memoryLayer, memory.version]);
  }
  return stableHash([scope.requestKey, externalSkillGeneration(memory), scope.dimension]);
}

export function sameVectorRetry(
  runtime: Repositories["runtime"], retry: EmbeddingRetryRecord, memory: MemoryRow, scope?: RetrievalEmbeddingScope
): boolean {
  if (retry.blockedReason === "skill_covered") return false;
  if (!isPrimaryVector(memory, retry.vectorField, retry.sourceText, retry.embedRole)) return false;
  if (!scope || retry.status !== "failed") return true;
  const key = runtime.getEmbeddingRetryModelSteps(retry.id)?.skillRetryKey;
  // Legacy rows have no proof that the destination was different.
  return typeof key !== "string" || key === vectorRetryKey(scope, memory) ||
    (memory.memoryLayer === "Skill" && key === stableHash([scope.requestKey, externalSkillGeneration(memory)]));
}

type Runtime = Repositories["runtime"];
export type VectorOwner = { queue: "main" | "embedding_retry"; jobId: string };
export type VectorRequest = { key: string; failures: number; destination: string; pendingRetry?: string };
type Protection = { failures: number; retryAt?: number; stopped?: string };

// This is a decision about the current lease, never a new model failure.
export class VectorWorkCovered extends Error {
  constructor(reason: string, readonly follow?: VectorOwner, readonly retryAt?: number) {
    super(reason);
  }
}

function protection(runtime: Runtime, memory: MemoryRow, scope: RetrievalEmbeddingScope, hash: string) {
  const prefix = memory.memoryLayer === "Skill" ? "skill-vec" : "memory-vec";
  const destination = vectorRetryKey(scope, memory);
  const key = `${prefix}:${stableHash(memory.id)}:${stableHash([hash, destination])}`;
  return { key, destination, previous: runtime.getKv(key)?.value as Protection | undefined };
}

export function vectorRequestStopped(runtime: Runtime, memory: MemoryRow, scope: RetrievalEmbeddingScope,
  hash = vectorSourceHash(memory)) {
  return protection(runtime, memory, scope, hash).previous?.stopped;
}

// The retry row is unique by target/field and the main job can change its
// destination. Neither is a reliable place for an earlier destination's budget.
export function rememberVectorFailure(runtime: Runtime, request: VectorRequest | undefined,
  code: string, retryAt?: number) {
  if (!request || (code !== "CREDIT_BALANCE_RESERVED" && code !== "CREDIT_CALL_UNCERTAIN")) return;
  const state: Protection = retryAt !== undefined
    ? { failures: request.failures + 1, retryAt }
    : { failures: request.failures, stopped: code === "CREDIT_CALL_UNCERTAIN" ? "credit_uncertain" : "credit_reserved_exhausted" };
  runtime.setKv(request.key, state);
}

/** Use the execution snapshot. An unstarted lease follows the current destination.
 * An existing dispatch takes precedence, otherwise the main queue wins a tie. */
export function checkVectorWork(runtime: Runtime, memory: MemoryRow, scope: RetrievalEmbeddingScope,
  self: VectorOwner, now: number, hash = vectorSourceHash(memory)): VectorRequest {
  const { key, destination, previous } = protection(runtime, memory, scope, hash);
  if (previous?.stopped) throw new VectorWorkCovered(previous.stopped);
  const main = self.queue === "main"
    ? retainedRetrievalJob(runtime, memory, scope, hash, externalSkillGeneration(memory), self.jobId)
    : vectorMaintenanceJob(runtime, memory, scope);
  if (main?.status === "dead_letter") throw new VectorWorkCovered(main.blockedReason ?? "embedding_failed");
  let pendingRetry: string | undefined;
  if (self.queue === "main") {
    const retry = runtime.getEmbeddingRetryByTarget(embeddingRetryTargetKindForMemory(memory), memory.id,
      embeddingRetryVectorFieldForMemory(memory));
    if (retry && sameVectorRetry(runtime, retry, memory, scope)) {
      if (retry.status === "failed" && !embeddingRecoveryKey(runtime, retry, scope)) {
        throw new VectorWorkCovered(retry.blockedReason ?? "embedding_failed");
      }
      // Never replace a live lease, checkpoint or scheduled retry. Only an
      // untouched duplicate can hand maintenance over to this main job.
      if (retry.status === "in_progress" || (retry.status === "pending" &&
          (retry.blockedReason || retry.attempts || retry.nextAttemptAt > now || runtime.getEmbeddingRetryModelSteps(retry.id)))) {
        throw new VectorWorkCovered("embedding_in_progress", { queue: "embedding_retry", jobId: retry.id });
      }
      if (retry.status === "pending") pendingRetry = retry.id;
    }
  }
  if (main && (self.queue !== "main" || main.status !== "leased" || main.blockedReason === "embedding_dispatch" || main.id < self.jobId)) {
    throw new VectorWorkCovered("embedding_in_progress", { queue: "main", jobId: main.id });
  }
  if (previous?.retryAt && previous.retryAt > now) {
    throw new VectorWorkCovered("CREDIT_BALANCE_RESERVED", undefined, previous.retryAt);
  }
  return { key, destination, pendingRetry, failures: previous?.failures ?? 0 };
}

/** The scan, cold upgrade and worker startup must consult the same history,
 * even if an older build used different dedupe keys for the same work. */
export function retrievalEmbeddingWork(
  runtime: Repositories["runtime"], memory: MemoryRow, scope?: RetrievalEmbeddingScope
) {
  const generation = externalSkillGeneration(memory);
  if (runtime.getPendingJob(memory.id, "embedding", undefined, undefined, generation)) return;
  const sourceHash = vectorSourceHash(memory);
  const retry = runtime.getEmbeddingRetryByTarget(embeddingRetryTargetKindForMemory(memory), memory.id,
    embeddingRetryVectorFieldForMemory(memory));
  if (scope && vectorRequestStopped(runtime, memory, scope, sourceHash)) return;
  if (retry && retry.status !== "succeeded" && sameVectorRetry(runtime, retry, memory, scope)
    && !embeddingRecoveryKey(runtime, retry, scope)) return;
  const previous = retainedRetrievalJob(runtime, memory, scope, sourceHash, generation);
  if (previous?.status === "failed" || previous?.status === "dead_letter") return;
  return {
    dedupeKey: `embedding:retrieval-v2:${memory.id}:${sourceHash}${generation ? `:${generation}` : ""}`,
    payload: {
      retrievalSourceHash: sourceHash,
      ...(generation ? { externalSkillGeneration: generation } : {}),
      ...(memory.memoryLayer === "Skill" ? {} : { retrievalVersion: memory.version }),
      ...(scope ? { retrievalDimension: scope.dimension } : {}),
      ...(scope ? { retrievalModelKey: scope.modelKey, retrievalRequestKey: scope.requestKey } : {})
    }
  };
}
