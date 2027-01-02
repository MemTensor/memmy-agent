import { episodeGeneration } from "../evolution/episode-revision.js";
/**
 * Worker job routing and durable write-back helpers.
 *
 * This module deliberately does not import MemoryService.  Callers bind the
 * concrete evolution, feedback, import, and embedding implementations through
 * WorkerJobHandlerDeps, keeping the worker orchestration independently testable.
 */
import type {
  EmbeddingRetryRecord,
  EmbeddingRetryVectorField,
  EpisodeRecord,
  EvolutionJobRecord,
  Repositories,
  SessionRecord
} from "../../storage/repositories.js";
import { accountFailureReason, isProviderInputLimit, modelCreditFailure, ModelHttpError, ModelInputLimitError, ModelRequestTimeoutError } from "../../model/http.js";
import type { JobType,MemoryRow,RuntimeNamespace } from "../../types.js";
import { newId,stableHash } from "../../utils/id.js";
import { isRecord } from "../../utils/json.js";
import {
  embeddingRetryTargetKindForMemory,
  embeddingRetryVectorFieldForMemory
} from "../embedding/embedding-pipeline.js";
import { memoryHasImportPipeline } from "../import/import-job-processor.js";
import { observationMemoryState } from "../observation-memory-state.js";
import { isTerminalL3WorldModelError } from "../evolution/l3-world-model-pipeline.js";
import { isNeutralFeedback, turnJudgeJobFlags } from "../evolution/turn-judge.js";
import {
  namespaceForMemory,
  namespaceForSession
} from "../namespace/namespace-scope.js";

export type ProcessingStage = "summary" | "embedding";
export const EPISODE_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export type JobChangeOperation = "queued" | "leased" | "succeeded" | "failed" | "dead_letter";
export type EmbeddingRetryChangeOperation = "queued" | "retry" | "succeeded" | "failed";
export type ClosedEpisodeTrigger = "topic_boundary" | "session_closed" | "episode_rewarded" | "idle_timeout" | "end_topic" | "capture_decided";

export interface EnqueueJobInput {
  jobType: JobType;
  userId: string;
  sessionId?: string;
  episodeId?: string;
  targetMemoryId?: string;
  dedupeKey?: string;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  createdAt?: string;
}

type MaybePromise<T> = T | Promise<T>;

/**
 * Job-specific work stays outside this module.  Supplying these callbacks makes
 * the former MemoryService method calls explicit and prevents a service import
 * cycle while retaining the exact job-type dispatch contract.
 */
export interface WorkerJobProcessors {
  import: {
    summarizeCapturedTrace(job: EvolutionJobRecord): MaybePromise<void>;
    summarizeImportedTrace(job: EvolutionJobRecord): MaybePromise<void>;
    processObservation?(job: EvolutionJobRecord): MaybePromise<void>;
  };
  evolution: {
    induceL2(job: EvolutionJobRecord): MaybePromise<void>;
    materializeNegativeExperience(job: EvolutionJobRecord): MaybePromise<void>;
    abstractL3(job: EvolutionJobRecord): MaybePromise<void>;
    updateL3WorldModel(job: EvolutionJobRecord): MaybePromise<void>;
    updateProjectEnvironment(job: EvolutionJobRecord): MaybePromise<void>;
    updateL3Unit(job: EvolutionJobRecord): MaybePromise<void>;
    crystallizeSkill(job: EvolutionJobRecord): MaybePromise<void>;
    assignSkillCluster(job: EvolutionJobRecord): MaybePromise<void>;
    evolveSkillCluster(job: EvolutionJobRecord): MaybePromise<void>;
    associateL2(job: EvolutionJobRecord): MaybePromise<void>;
    splitBigTurn(job: EvolutionJobRecord): MaybePromise<void>;
  };
  feedback: {
    applyReward(job: EvolutionJobRecord): MaybePromise<void>;
    reflectTrace(job: EvolutionJobRecord): MaybePromise<void>;
    resolveSkillTrial(job: EvolutionJobRecord): MaybePromise<void>;
    createDecisionRepair(job: EvolutionJobRecord): MaybePromise<void>;
    synthesizeDecisionRepair(job: EvolutionJobRecord): MaybePromise<void>;
    refineFeedbackExperience(job: EvolutionJobRecord): MaybePromise<void>;
  };
  embedding: {
    embedMemory(job: EvolutionJobRecord): MaybePromise<void>;
    embedUserMemory(job: EvolutionJobRecord): MaybePromise<void>;
  };
  workMemory: {
    extract(job: EvolutionJobRecord): MaybePromise<void>;
    flushIdle(job: EvolutionJobRecord): MaybePromise<void>;
  };
  fieldDisplay?: (job: EvolutionJobRecord) => Promise<void>;
  skillMaintenance?: (job: EvolutionJobRecord) => Promise<void>;
  episodeTitle: {
    generate(job: EvolutionJobRecord): MaybePromise<void>;
  };
}

export interface WorkerJobHandlerDeps {
  repos: Pick<Repositories, "transaction" | "memories" | "userMemories" | "processing" | "runtime" | "l3WorldModels">;
  episodeTitleIsCurrent(episode: EpisodeRecord): boolean;
  capture: { synthReflection: boolean };
  reward: { feedbackWindowSec: number };
  nowIso(): string;
  requireSession(id: string): SessionRecord;
  feedbackTargetFromEpisode(episode: EpisodeRecord): MemoryRow | undefined;
  traceReflectionWasScored(memory: MemoryRow): boolean;
  traceSortKey(memory: MemoryRow): number;
  processors: WorkerJobProcessors;
}

/** Directly append the same change-log record previously written by MemoryService. */
export function appendJobChange(
  deps: Pick<WorkerJobHandlerDeps, "repos">,
  job: EvolutionJobRecord,
  op: JobChangeOperation,
  before?: EvolutionJobRecord
): void {
  const session = job.sessionId ? deps.repos.runtime.getSession(job.sessionId) : undefined;
  deps.repos.runtime.appendChange({
    memoryId: job.id,
    namespaceId: session ? namespaceIdFromSession(session) : undefined,
    userId: job.userId,
    kind: "job",
    op,
    entityId: job.id,
    changeType: `job_${op}`,
    before,
    after: job,
    source: "worker.evolution_jobs",
    createdAt: job.updatedAt
  });
}

/** Directly append an embedding-retry queue change, including optional model error metadata. */
export function appendEmbeddingRetryChange(
  deps: WorkerJobHandlerDeps,
  retry: EmbeddingRetryRecord,
  op: EmbeddingRetryChangeOperation,
  before?: EmbeddingRetryRecord,
  error?: { code: string; message: string }
): void {
  const memory = deps.repos.memories.get(retry.targetId);
  deps.repos.runtime.appendChange({
    memoryId: retry.id,
    namespaceId: memory ? namespaceIdFromMemory(memory) : undefined,
    userId: memory?.userId ?? "system",
    kind: "job",
    op: `embedding_${op}`,
    entityId: retry.id,
    changeType: `embedding_retry_${op}`,
    before,
    after: error ? { ...retry, error } : retry,
    source: "worker.embedding_retry",
    createdAt: new Date(retry.updatedAt).toISOString()
  });
}

/** Directly append an episode lifecycle change. */
export function appendEpisodeChange(
  deps: WorkerJobHandlerDeps,
  episode: EpisodeRecord,
  input: {
    before?: EpisodeRecord;
    session?: SessionRecord;
    source: string;
    createdAt: string;
    changeType?: string;
    op?: string;
  }
): void {
  const session = input.session ?? deps.requireSession(episode.sessionId);
  deps.repos.runtime.appendChange({
    memoryId: episode.id,
    namespaceId: namespaceIdFromSession(session),
    kind: "episode",
    op: input.op ?? "updated",
    entityId: episode.id,
    userId: episode.userId,
    changeType: input.changeType ?? "episode_closed",
    before: input.before,
    after: episode,
    source: input.source,
    createdAt: input.createdAt
  });
}

/** Queue (or refresh) the durable retry record used after an asynchronous embedding failure. */
export function enqueueEmbeddingRetry(
  deps: WorkerJobHandlerDeps,
  memory: MemoryRow,
  sourceText: string,
  at: string,
  vectorField = embeddingRetryVectorFieldForMemory(memory)
): EmbeddingRetryRecord {
  return deps.repos.runtime.enqueueEmbeddingRetry({
    targetKind: embeddingRetryTargetKindForMemory(memory),
    targetId: memory.id,
    vectorField,
    sourceText,
    embedRole: memory.memoryLayer === "L1" ? "document" : "query",
    now: Date.parse(at)
  });
}

/** Queue a worker job and immediately publish its queued change record. */
export function enqueueJob(
  deps: Pick<WorkerJobHandlerDeps, "repos" | "nowIso">,
  input: EnqueueJobInput
): EvolutionJobRecord {
  const at = input.createdAt ?? deps.nowIso();
  const payload = { ...input.payload };
  const revisionScoped = ["reflection", "reward", "negative_experience", "span_big_turn", "skill_cluster_assign"].includes(input.jobType);
  const currentEpisode = revisionScoped && input.episodeId ? deps.repos.runtime.getEpisode(input.episodeId) : undefined;
  if (currentEpisode) payload.episodeGeneration = episodeGeneration(currentEpisode);
  const baseDedupeKey = input.dedupeKey ?? evolutionJobDedupeKey(input);
  const generation = currentEpisode ? episodeGeneration(currentEpisode) : 0;
  if (input.jobType === "episode_title") {
    // Title jobs have no target memory. Only a wholly historical episode can
    // inherit the historical lane; mixed or incomplete episodes stay interactive.
    // An explicit undefined also clears stale import provenance when a queued job is merged.
    payload.captureOrigin = undefined;
    const episode = input.episodeId ? deps.repos.runtime.getEpisode(input.episodeId) : undefined;
    if (episode && deps.repos.memories.areAllHistoricalCaptureMemories(episode.l1MemoryIds)) {
      payload.captureOrigin = "agent_source_scan";
    }
  }
  const job = deps.repos.runtime.enqueueJob({
    id: newId("job"),
    jobType: input.jobType,
    status: "queued",
    dedupeKey: baseDedupeKey && generation > 0 ? `${baseDedupeKey}:generation:${generation}` : baseDedupeKey,
    userId: input.userId,
    sessionId: input.sessionId,
    episodeId: input.episodeId,
    targetMemoryId: input.targetMemoryId,
    payload,
    attempts: 0,
    maxAttempts: input.maxAttempts ?? 3,
    createdAt: at,
    updatedAt: at
  });
  appendJobChange(deps, job, "queued");
  return job;
}

/** Route one leased worker job to a host-provided implementation. */
export async function processJob(
  deps: WorkerJobHandlerDeps,
  job: EvolutionJobRecord
): Promise<void> {
  switch (job.jobType) {
    case "episode_idle_close":
      closeIdleEpisodesForMemoryWrite(deps, job);
      return;
    case "trace_summary":
      await deps.processors.import.summarizeCapturedTrace(job);
      return;
    case "import_summary":
      await deps.processors.import.summarizeImportedTrace(job);
      return;
    case "observation_extract":
      if (!deps.processors.import.processObservation) throw new Error("observation processor is unavailable");
      await deps.processors.import.processObservation(job);
      return;
    case "l2_induction":
      await deps.processors.evolution.induceL2(job);
      return;
    case "negative_experience":
      await deps.processors.evolution.materializeNegativeExperience(job);
      return;
    case "l3_abstraction":
      await deps.processors.evolution.abstractL3(job);
      return;
    case "l3_world_model_update":
      await deps.processors.evolution.updateL3WorldModel(job);
      return;
    case "project_environment_profile":
      await deps.processors.evolution.updateProjectEnvironment(job);
      return;
    case "l3_unit_update":
      // A terminal error goes straight to dead letter in failLeasedWorkerJob.
      await deps.processors.evolution.updateL3Unit(job);
      return;
    case "skill_crystallization":
      await deps.processors.evolution.crystallizeSkill(job);
      return;
    case "skill_cluster_assign":
      await deps.processors.evolution.assignSkillCluster(job);
      return;
    case "skill_batch_evolve":
      await deps.processors.evolution.evolveSkillCluster(job);
      return;
    case "reward":
      await deps.processors.feedback.applyReward(job);
      return;
    case "span_big_turn":
      await deps.processors.evolution.splitBigTurn(job);
      return;
    case "embedding":
      await deps.processors.embedding.embedMemory(job);
      return;
    case "user_memory_embedding":
      await deps.processors.embedding.embedUserMemory(job);
      return;
    case "reflection":
      await deps.processors.feedback.reflectTrace(job);
      return;
    case "field_display":
      if (!deps.processors.fieldDisplay) throw new Error("Field processor is unavailable");
      await deps.processors.fieldDisplay(job);
      return;
    case "skill_display":
    case "skill_guide_upgrade":
      if (!deps.processors.skillMaintenance) throw new Error("Skill maintenance processor is unavailable");
      await deps.processors.skillMaintenance(job);
      return;
    case "skill_trial_resolve":
      await deps.processors.feedback.resolveSkillTrial(job);
      return;
    case "decision_repair":
      if (typeof job.payload.repairId === "string" && job.payload.repairId.trim()) {
        await deps.processors.feedback.synthesizeDecisionRepair(job);
      } else {
        await deps.processors.feedback.createDecisionRepair(job);
      }
      return;
    case "l2_association":
      await deps.processors.evolution.associateL2(job);
      return;
    case "work_memory_extract":
      await deps.processors.workMemory.extract(job);
      return;
    case "work_memory_idle_flush":
      await deps.processors.workMemory.flushIdle(job);
      return;
    case "episode_title":
      await deps.processors.episodeTitle.generate(job);
      return;
    case "feedback_experience":
      await deps.processors.feedback.refineFeedbackExperience(job);
      return;
    default:
      throw new Error(`unsupported job type: ${job.jobType}`);
  }
}

/** Close every other inactive episode, publish its change, and finalize its follow-on work. */
export function closeIdleEpisodesForMemoryWrite(
  deps: WorkerJobHandlerDeps,
  job: EvolutionJobRecord
): void {
  const triggerEpisodeId = typeof job.payload.triggerEpisodeId === "string"
    ? job.payload.triggerEpisodeId
    : job.episodeId;
  const triggerMemoryId = typeof job.payload.triggerMemoryId === "string"
    ? job.payload.triggerMemoryId
    : undefined;
  const triggerSource = typeof job.payload.triggerSource === "string"
    ? job.payload.triggerSource
    : "turn.complete";
  const triggeredAt = typeof job.payload.triggeredAt === "string"
    ? job.payload.triggeredAt
    : job.createdAt;
  const triggeredAtMs = Date.parse(triggeredAt);
  if ((!triggerEpisodeId && !triggerMemoryId) || !Number.isFinite(triggeredAtMs)) {
    throw new Error(`invalid episode idle close job: ${job.id}`);
  }

  const inactiveBefore = new Date(triggeredAtMs - EPISODE_IDLE_TIMEOUT_MS).toISOString();
  const closedAt = deps.nowIso();
  deps.repos.transaction(() => {
    const episodes = deps.repos.runtime.listIdleEpisodes(triggerEpisodeId, inactiveBefore);
    for (const episode of episodes) {
      // Keep the original ordering: a missing session prevents the close.
      const session = deps.requireSession(episode.sessionId);
      const closed = deps.repos.runtime.closeEpisode(episode.id, {
        closeReason: "idle_timeout",
        closedBy: "worker.episode_idle_close",
        idleTimeoutMs: EPISODE_IDLE_TIMEOUT_MS,
        triggeredAt,
        triggerSource,
        ...(triggerEpisodeId ? { triggerEpisodeId } : {}),
        ...(triggerMemoryId ? { triggerMemoryId } : {})
      }, closedAt);
      if (!closed) continue;
      appendEpisodeChange(deps, closed, {
        before: episode,
        session,
        source: "worker.episode_idle_close",
        createdAt: closedAt
      });
      finalizeClosedEpisode(deps, closed, closedAt, "idle_timeout");
    }
  });
}

export function finalizeClosedEpisode(
  deps: WorkerJobHandlerDeps,
  episode: EpisodeRecord,
  at: string,
  trigger: ClosedEpisodeTrigger
): EvolutionJobRecord[] {
  const current = deps.repos.runtime.getEpisode(episode.id) ?? episode;
  if (current.status !== "closed") return [];
  // Every way a task closes ends up here, so this is where its turns go to the new L3.
  deps.repos.l3WorldModels.freezeClosedTask({
    sessionId: current.sessionId,
    episodeId: current.id,
    trigger: trigger === "idle_timeout" ? "episode_idle_close" : trigger === "session_closed" ? "session_close" : "new_task",
    at
  });
  if (current.l1MemoryIds.length === 0) return [];
  if (episodeHasPendingCaptureDecision(deps, current) || deps.repos.runtime.hasUnassignedTurns(current.sessionId)) return [];
  // Titling is independent of reward and reflection, so it must be queued before
  // the mutually exclusive branches below can return.
  const titleJobs = enqueueEpisodeTitle(deps, current, at, "final");
  if (episodeRewardWasSkipped(current)) return titleJobs;
  const reflectionJobs = enqueueEpisodeReflection(deps, current, at, trigger);
  if (reflectionJobs.length > 0) return [...titleJobs, ...reflectionJobs];
  if (episodeHasRewardForReflection(deps, current)) return titleJobs;
  return [...titleJobs, ...enqueueEpisodeRewardAfterReflection(deps, current, at, trigger)];
}

/**
 * Queue one title/summary generation pass for an episode.  Several triggers call
 * finalizeClosedEpisode for the same closed episode, so an already current title
 * is skipped here rather than left to job dedupe, which does not match rows that
 * already succeeded.
 */
export function enqueueEpisodeTitle(
  deps: WorkerJobHandlerDeps,
  episode: EpisodeRecord,
  at: string,
  stage: "provisional" | "final"
): EvolutionJobRecord[] {
  if (deps.episodeTitleIsCurrent(episode)) return [];
  return [enqueueJob(deps, {
    jobType: "episode_title",
    userId: episode.userId,
    sessionId: episode.sessionId,
    episodeId: episode.id,
    payload: { stage },
    createdAt: at
  })];
}

export function enqueueEpisodeRewardAfterReflection(
  deps: WorkerJobHandlerDeps,
  episode: EpisodeRecord,
  at: string,
  trigger: string
): EvolutionJobRecord[] {
  if (
    episode.status !== "closed" ||
    episodeHasPendingCaptureDecision(deps, episode) ||
    episodeHasRewardForReflection(deps, episode) ||
    episodeRewardWasSkipped(episode) ||
    (
      deps.repos.runtime.hasEpisodeJob(episode.id, "reward", ["queued", "leased", "failed"])
      && !episode.meta.rewardDirty
    )
  ) return [];
  const target = deps.feedbackTargetFromEpisode(episode);
  if (!target) return [];
  // The newest reaction with an attitude: neutral ones never displace it.
  const feedback = [...episode.feedbackIds]
    .reverse()
    .map((id) => deps.repos.runtime.getFeedback(id))
    .find((item) => Boolean(item) && !isNeutralFeedback(item!));
  const feedbackWindowSec = Math.max(1, deps.reward.feedbackWindowSec);
  const runAfter = feedback
    ? at
    : new Date(Date.parse(at) + feedbackWindowSec * 1000).toISOString();
  const repair = feedback
    ? [...episode.decisionRepairIds]
        .reverse()
        .map((id) => deps.repos.runtime.getDecisionRepair(id))
        .find((item) => item?.feedbackId === feedback.id)
    : undefined;
  return [enqueueJob(deps, {
    jobType: "reward",
    userId: episode.userId,
    sessionId: episode.sessionId,
    episodeId: episode.id,
    payload: {
      l1MemoryId: target.id,
      trigger,
      targetKind: "episode",
      phase: "final",
      ...(feedback ? {
        feedbackId: feedback.id,
        channel: feedback.channel,
        polarity: feedback.polarity,
        magnitude: feedback.magnitude,
        rationale: feedback.rationale
      } : {}),
      ...(repair ? { repairId: repair.id } : {}),
      runAfter
    },
    createdAt: at
  })];
}

export function enqueueEpisodeReflection(
  deps: WorkerJobHandlerDeps,
  episode: EpisodeRecord,
  at: string,
  trigger: string
): EvolutionJobRecord[] {
  if (
    episode.status !== "closed" ||
    episodeHasPendingCaptureDecision(deps, episode) ||
    deps.repos.runtime.hasEpisodeJob(episode.id, "reflection", ["queued", "leased", "failed"])
  ) return [];
  const target = deps.repos.memories.getMany(episode.l1MemoryIds)
    .filter((memory) => memory.memoryLayer === "L1" && memory.status === "activated" && isRecord(memory.properties.internal_info.trace) && !deps.traceReflectionWasScored(memory))
    .sort((a, b) => deps.traceSortKey(a) - deps.traceSortKey(b))[0];
  if (!target) return [];
  return [enqueueJob(deps, {
    jobType: "reflection",
    userId: episode.userId,
    sessionId: episode.sessionId,
    episodeId: episode.id,
    targetMemoryId: target.id,
    payload: { trigger, targetKind: "episode" },
    createdAt: at
  })];
}

function episodeHasPendingCaptureDecision(deps: WorkerJobHandlerDeps, episode: EpisodeRecord): boolean {
  return deps.repos.memories.getMany(episode.l1MemoryIds).some((memory) => {
    const decision = memory.properties.internal_info.capture_decision;
    return isRecord(decision) && decision.status === "pending";
  });
}

export function enqueueImportSummaryIfMissing(
  deps: WorkerJobHandlerDeps,
  memory: MemoryRow,
  at: string
): void {
  const jobType = memoryHasImportPipeline(memory) ? "import_summary" : "trace_summary";
  if (deps.repos.runtime.hasPendingJob(memory.id, jobType, memory.contentHash ?? undefined)) return;
  if (deps.repos.processing.get(memory.id)?.state === "failed") return;
  deps.repos.transaction(() => {
    const job = enqueueJob(deps, {
      jobType,
      userId: memory.userId,
      sessionId: memory.sessionId,
      targetMemoryId: memory.id,
      payload: {
        source: "worker.embedding.summary_guard",
        contentHash: memory.contentHash,
        ...(jobType === "trace_summary"
          ? turnJudgeJobFlags(deps.repos.runtime.latestJobForTarget(memory.id, jobType)?.payload)
          : {})
      },
      maxAttempts: 3,
      createdAt: at
    });
    deps.repos.processing.update(memory.id, {
      state: "summary_pending",
      stage: "summary",
      activeJobId: job.id,
      attemptCount: 0,
      retryAction: "retry",
      updatedAt: at
    }, ["embedding_pending", "embedding", "summary_pending", "summarizing"]);
  });
}

export function episodeHasRewardForReflection(deps: WorkerJobHandlerDeps, episode: EpisodeRecord): boolean {
  if (
    episode.status !== "closed" ||
    typeof episode.rTask !== "number" ||
    episode.rewardDetail.phase !== "final" ||
    episodeRewardWasSkipped(episode)
  ) return false;
  const traceIds = Array.isArray(episode.rewardDetail.traceIds)
    ? episode.rewardDetail.traceIds.filter((id): id is string => typeof id === "string")
    : [];
  // Derived spans are also L1 memories, but reward only scores original traces.
  const activeL1MemoryIds = deps.repos.memories.getMany(episode.l1MemoryIds)
    .filter(memory => memory.memoryLayer === "L1" && memory.status === "activated"
      && !memory.deletedAt && isRecord(memory.properties.internal_info.trace))
    .sort((a, b) => deps.traceSortKey(a) - deps.traceSortKey(b))
    .map(memory => memory.id);
  return traceIds.length === activeL1MemoryIds.length &&
    traceIds.every((id, index) => id === activeL1MemoryIds[index]);
}

export function episodeRewardWasSkipped(episode: EpisodeRecord): boolean {
  return episode.rewardDetail.skipped === true;
}

export function workerJobCanRunInParallel(job: EvolutionJobRecord): boolean {
  return job.jobType === "episode_assignment" ||
    job.jobType === "trace_summary" ||
    job.jobType === "import_summary" ||
    job.jobType === "observation_extract" ||
    job.jobType === "embedding" ||
    job.jobType === "l3_world_model_update" ||
    job.jobType === "l3_unit_update" ||
    job.jobType === "field_display" ||
    job.jobType === "project_environment_profile";
}

export function processingStageForJob(jobType: JobType): ProcessingStage | undefined {
  if (jobType === "trace_summary" || jobType === "import_summary" || jobType === "observation_extract") return "summary";
  if (jobType === "embedding") return "embedding";
  return undefined;
}

export function processingJobMatchesMemory(job: EvolutionJobRecord, memory: MemoryRow): boolean {
  const contentHash = typeof job.payload.contentHash === "string" ? job.payload.contentHash : undefined;
  const generation = job.payload.observationGeneration;
  const skillOrigin = memory.properties.internal_info.external_evidence_candidate;
  const externalSkillGeneration = isRecord(skillOrigin) ? skillOrigin.content_generation : undefined;
  return (!contentHash || contentHash === memory.contentHash)
    && (generation === undefined || generation === observationMemoryState(memory)?.generation)
    && job.payload.externalSkillGeneration === externalSkillGeneration;
}

export function sanitizeProcessingError(error: unknown): string {
  if (error instanceof ModelRequestTimeoutError) {
    return `Model request timed out after ${error.timeoutMs}ms while waiting for ${error.phase}`;
  }
  const detail = error instanceof ModelHttpError
    ? error.detail
    : error instanceof Error ? error.message : String(error);
  const message = detail
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b(api[_-]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  return message.trim() ? message : "Unknown processing error";
}

export function classifyProcessingError(error: unknown): {
  code: string;
  retryAction: "retry" | "open_settings" | "none";
} {
  if (error instanceof ModelRequestTimeoutError) {
    return { code: "transient_provider_error", retryAction: "retry" };
  }
  if (error instanceof ModelInputLimitError) {
    return { code: "model_input_too_long", retryAction: "none" };
  }
  const creditCode = error instanceof ModelHttpError ? error.errorCode?.toUpperCase() : undefined;
  if (error instanceof ModelHttpError && isProviderInputLimit(error)) {
    return { code: "model_input_too_long", retryAction: "none" };
  }
  const account = error instanceof ModelHttpError && accountFailureReason(error);
  if (account === "input_limit") return { code: "model_input_too_long", retryAction: "none" };
  if (account === "risk") return { code: "credit_risk_limit", retryAction: "none" };
  if (account === "login") return { code: "authentication_required", retryAction: "open_settings" };
  const billing = modelCreditFailure(error);
  if (billing) return { code: billing, retryAction: billing === "CREDIT_CALL_UNCERTAIN" ? "none" : "retry" };
  if (error instanceof ModelHttpError && (creditCode === "40308" || creditCode === "40309") &&
      (error.actualModelContext?.source === "account" || /memory_evolution/i.test(error.detail))) {
    return { code: "PAUSED_CREDIT", retryAction: "retry" };
  }
  const providerCode = error instanceof ModelHttpError ? error.errorCode?.toLowerCase().replace(/[\s_-]/g, "") : undefined;
  const providerType = error instanceof ModelHttpError ? error.errorType?.toLowerCase().replace(/[\s_-]/g, "") : undefined;
  if (error instanceof ModelHttpError) {
    if (error.errorCategory === "quota_exhausted" || providerCode === "40308" || providerCode === "40309" ||
      providerCode === "insufficientquota" || providerType === "insufficientquota") {
      return { code: QUOTA_PROCESSING_ERROR_CODE, retryAction: "open_settings" };
    }
    if (error.errorCategory === "authentication_required" || providerCode === "40100") {
      return { code: "authentication_required", retryAction: "open_settings" };
    }
    if (error.errorCategory === "permission_denied" || providerCode === "40101") {
      return { code: "permission_denied", retryAction: "open_settings" };
    }
    if (error.errorCategory === "invalid_model_request" || providerCode === "40000") {
      return { code: "invalid_model_request", retryAction: "none" };
    }
    if (error.errorCategory === "rate_limited" || providerCode === "40300" || providerType === "ratelimiterror") {
      return { code: "transient_provider_error", retryAction: "retry" };
    }
    if (error.errorCategory === "provider_server_error" || providerCode === "50000" || providerCode === "50001") {
      return { code: "transient_provider_error", retryAction: "retry" };
    }
  }
  const hasStructuredCode = error instanceof ModelHttpError && error.errorCode !== undefined;
  const message = error instanceof ModelHttpError
    ? `${error.message}\n${error.detail}`
    : error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  if (!hasStructuredCode && /\b(?:40308|40309)\b/.test(normalized)) {
    return { code: QUOTA_PROCESSING_ERROR_CODE, retryAction: "open_settings" };
  }
  // Temporary HTTP failures can mention API keys; keep their retry semantics.
  if (error instanceof ModelHttpError && (error.httpStatus === 408 || error.httpStatus === 429 ||
    (error.httpStatus >= 500 && error.httpStatus < 600))) {
    return { code: "transient_provider_error", retryAction: "retry" };
  }
  // Shared HTTP 400 configuration/quota failures must not fan out into one
  // request per item when an embedding batch is rejected.
  if (error instanceof ModelHttpError) {
    if (providerCode === "missingsessionid" || providerType === "missingsessionid" ||
      /(?:missing|required|absent).{0,100}x-opencode-session|x-opencode-session.{0,100}(?:missing|required|absent)/s.test(normalized)) {
      return { code: "model_configuration", retryAction: "open_settings" };
    }
    if (providerCode === "insufficientquota" || /insufficient[\s_-]+(?:quota|balance)/.test(normalized)) {
      return { code: QUOTA_PROCESSING_ERROR_CODE, retryAction: "open_settings" };
    }
    if (providerCode === "operationnotsupported" ||
      /operation.{0,80}(?:does not work|not supported)/.test(normalized)) {
      return { code: "model_configuration", retryAction: "open_settings" };
    }
    if (providerCode === "ratelimitexceeded" || /rate[\s_-]*limit/.test(normalized)) {
      return { code: "transient_provider_error", retryAction: "retry" };
    }

  }
  if (/api.?key|unauthorized|forbidden|\b401\b|\b403\b|\b404\b|model.+not configured|missing.+model|expected json|html instead of json|configured model endpoint/.test(normalized)) {
    return { code: "model_configuration", retryAction: "open_settings" };
  }
  if (/trace payload is missing|memory content is missing|corrupt|malformed memory/.test(normalized)) {
    return { code: "memory_corrupt", retryAction: "none" };
  }
  if (error instanceof ModelHttpError && error.httpStatus >= 400 && error.httpStatus < 500 &&
    error.httpStatus !== 408 && error.httpStatus !== 429) {
    return { code: "invalid_model_request", retryAction: "none" };
  }
  if (/timeout|timed out|network|connect|temporar|rate.?limit|\b429\b|\b5\d\d\b/.test(normalized)) {
    return { code: "transient_provider_error", retryAction: "retry" };
  }
  if (/vector|embedding|dimension|finite values/.test(normalized)) {
    return { code: "embedding_failed", retryAction: "retry" };
  }
  return { code: "processing_failed", retryAction: "retry" };
}

export const QUOTA_PROCESSING_ERROR_CODE = "quota_exhausted";

export function isQuotaProcessingErrorCode(code: string): boolean {
  return code === QUOTA_PROCESSING_ERROR_CODE || code === "40308" || code === "40309";
}

/** L3 jobs whose failures are retried later instead of right away. */
export const L3_RETRY_JOB_TYPES: readonly string[] = ["l3_world_model_update", "l3_unit_update", "project_environment_profile"];
/** Waits before retries 1-5 of a temporary failure; the sixth run that fails goes to dead letter. */
export const L3_RETRY_DELAYS_MINUTES = [1, 5, 15, 30, 60] as const;
/** Used-up quota or no connection is tried again this often, without using up an attempt. */
export const L3_SUSPEND_MINUTES = 30;

export type L3FailureHandling =
  | { kind: "retry_later"; delayMinutes: number; maxAttempts: number }
  | { kind: "suspend" }
  | { kind: "dead_letter" }
  | { kind: "default" };

/** Connection errors that mean the model endpoint cannot be reached at all, as when the computer is offline. */
const CANNOT_CONNECT_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"
]);

/**
 * How a failed L3 job goes back into the queue. Used-up quota or no connection waits without using
 * an attempt, so going offline loses nothing; any other configuration problem (a bad key or endpoint)
 * is left to the queue, which holds the job until the configuration changes. Temporary model trouble
 * retries five times; any other failure (a rejected answer, a bug) would most likely fail the same
 * way, so it gets one more try. Then the job goes to dead letter, never to "failed": a failed L3
 * job left in the queue would hold back every later batch of the same scope until a restart.
 */
export function l3FailureHandling(job: EvolutionJobRecord, error: unknown): L3FailureHandling {
  if (!L3_RETRY_JOB_TYPES.includes(job.jobType) || isTerminalL3WorldModelError(error)) return { kind: "default" };
  const classification = classifyProcessingError(error);
  if (classification.retryAction === "none" || classification.code === "CREDIT_BALANCE_RESERVED") return { kind: "dead_letter" };
  if (cannotConnect(error)) return { kind: "suspend" };
  const message = error instanceof Error ? error.message : String(error);
  // What the model clients really throw (model/http.ts, model/llm.ts): an empty body or missing
  // output, and fetch's TypeError or the timeout's AbortError. Checked before configuration errors,
  // because an empty reply also says "expected JSON".
  const emptyReply = /received an empty response|response missing |unexpected end of json input/i
    .test(message);
  const network = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError" ||
    (error instanceof TypeError && /fetch failed|network|socket/i.test(message)));
  if (!emptyReply && !network && classification.retryAction === "open_settings") {
    return isQuotaProcessingErrorCode(classification.code) ? { kind: "suspend" } : { kind: "default" };
  }
  const temporary = emptyReply || network || classification.code === "transient_provider_error";
  const delay = (temporary ? L3_RETRY_DELAYS_MINUTES : L3_RETRY_DELAYS_MINUTES.slice(0, 1))[job.failureCount ?? 0];
  if (delay === undefined) return { kind: "dead_letter" };
  return { kind: "retry_later", delayMinutes: delay, maxAttempts: L3_RETRY_DELAYS_MINUTES.length + 1 };
}

/** fetch's "fetch failed" whose cause says the host was never reached (no cause: same, nothing was sent). */
function cannotConnect(error: unknown): boolean {
  if (!(error instanceof TypeError) || !/fetch failed/i.test(error.message)) return false;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code !== "string" || CANNOT_CONNECT_CODES.has(code);
}

export function evolutionJobDedupeKey(input: Pick<EnqueueJobInput, "jobType" | "episodeId" | "targetMemoryId" | "payload">): string | undefined {
  const payload = input.payload ?? {};
  const payloadString = (key: string): string | undefined => {
    const value = payload[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const payloadStringArray = (key: string): string[] => {
    const value = payload[key];
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  };
  const target = input.targetMemoryId;
  switch (input.jobType) {
    case "episode_idle_close":
      return input.episodeId
        ? `episode_idle_close:${input.episodeId}:${payloadString("triggerRawTurnId") ?? "turn"}`
        : undefined;
    case "episode_title":
      return input.episodeId
        ? `episode_title:${input.episodeId}:${payloadString("stage") ?? "provisional"}`
        : undefined;
    case "embedding":
      return target ? `embedding:${target}:${payloadString("contentHash") ?? "current"}${payloadString("observationGeneration") ? `:${payloadString("observationGeneration")}` : ""}${payloadString("externalSkillGeneration") ? `:external-skill:${payloadString("externalSkillGeneration")}` : ""}` : undefined;
    case "user_memory_embedding":
      return target ? `user_memory_embedding:${target}:${payloadString("contentHash") ?? "current"}` : undefined;
    case "trace_summary":
      return target ? `trace_summary:${target}:${payloadString("contentHash") ?? "current"}` : undefined;
    case "import_summary":
      return target ? `import_summary:${target}:${payloadString("contentHash") ?? "current"}` : undefined;
    case "observation_extract":
      return target ? `observation_extract:${target}:${payloadString("observationGeneration") ?? payloadString("contentHash") ?? "current"}` : undefined;
    case "reflection":
      return input.episodeId ? `reflection:${input.episodeId}` : target ? `reflection:${target}` : undefined;
    case "reward":
      return input.episodeId ? `reward:${input.episodeId}` : target ? `reward:${target}` : undefined;
    case "span_big_turn":
      return target ? `span_big_turn:${target}` : undefined;
    case "negative_experience": {
      const source = payloadString("source");
      const sourceEventId = payloadString("sourceEventId");
      return source && sourceEventId
        ? `negative_experience:${source}:${sourceEventId}`
        : input.episodeId
          ? `negative_experience:${input.episodeId}`
          : undefined;
    }
    case "decision_repair": {
      const repairId = payloadString("repairId");
      if (repairId) return `decision_repair:${repairId}`;
      const feedbackId = payloadString("feedbackId");
      return feedbackId
        ? `decision_repair:${feedbackId}`
        : input.episodeId
          ? `decision_repair:${input.episodeId}`
          : undefined;
    }
    case "l2_association":
      return target ? `l2_association:${target}` : undefined;
    case "l2_induction": {
      const seed = target ?? payloadString("sourceMemoryId") ?? payloadString("seedMemoryId");
      return seed ? `l2_induction:${seed}` : input.episodeId ? `l2_induction:${input.episodeId}` : undefined;
    }
    case "l3_abstraction": {
      const signature = payloadString("signature");
      const seed = payloadString("seedPolicyId") ?? target;
      const policyIds = payloadStringArray("policyIds").sort();
      const basis = signature ?? seed ?? (policyIds.length ? stableHash(policyIds).slice(0, 24) : undefined);
      return basis ? `l3_abstraction:${basis}` : input.episodeId ? `l3_abstraction:${input.episodeId}` : undefined;
    }
    case "skill_crystallization": {
      const seed = payloadString("skillId") ?? target ?? payloadString("policyId");
      return seed ? `skill_crystallization:${seed}` : input.episodeId ? `skill_crystallization:${input.episodeId}` : undefined;
    }
    case "skill_cluster_assign":
      return input.episodeId ? `skill_cluster_assign:${input.episodeId}` : undefined;
    case "skill_batch_evolve": {
      const clusterId = payloadString("clusterId");
      return clusterId ? `skill_batch_evolve:${clusterId}` : input.episodeId ? `skill_batch_evolve:${input.episodeId}` : undefined;
    }
    case "skill_trial_resolve": {
      const trial = payloadString("trialId") ?? target;
      return trial ? `skill_trial_resolve:${trial}` : input.episodeId ? `skill_trial_resolve:${input.episodeId}` : undefined;
    }
    case "work_memory_extract": {
      const trajectoryHash = payloadString("trajectoryHash");
      return trajectoryHash ? `work_memory_extract:${trajectoryHash}` : undefined;
    }
    case "work_memory_idle_flush": {
      const sessionId = payloadString("sessionId");
      return sessionId ? `work_memory_idle_flush:${sessionId}` : undefined;
    }
    case "feedback_experience": {
      const feedbackId = payloadString("feedbackId");
      return feedbackId ? `feedback_experience:${feedbackId}` : undefined;
    }
  }
}

/** Convenience adapter for hosts that prefer a single injected worker façade. */
export function createWorkerJobHandlers(deps: WorkerJobHandlerDeps) {
  return {
    processJob: (job: EvolutionJobRecord) => processJob(deps, job),
    closeIdleEpisodesForMemoryWrite: (job: EvolutionJobRecord) => closeIdleEpisodesForMemoryWrite(deps, job),
    appendJobChange: (job: EvolutionJobRecord, op: JobChangeOperation, before?: EvolutionJobRecord) => appendJobChange(deps, job, op, before),
    appendEmbeddingRetryChange: (retry: EmbeddingRetryRecord, op: EmbeddingRetryChangeOperation, before?: EmbeddingRetryRecord, error?: { code: string; message: string }) => appendEmbeddingRetryChange(deps, retry, op, before, error),
    appendEpisodeChange: (episode: EpisodeRecord, input: Parameters<typeof appendEpisodeChange>[2]) => appendEpisodeChange(deps, episode, input),
    enqueueEmbeddingRetry: (memory: MemoryRow, sourceText: string, at: string, vectorField?: EmbeddingRetryVectorField) => enqueueEmbeddingRetry(deps, memory, sourceText, at, vectorField),
    enqueueJob: (input: EnqueueJobInput) => enqueueJob(deps, input),
    finalizeClosedEpisode: (episode: EpisodeRecord, at: string, trigger: ClosedEpisodeTrigger) => finalizeClosedEpisode(deps, episode, at, trigger),
    enqueueEpisodeRewardAfterReflection: (episode: EpisodeRecord, at: string, trigger: string) => enqueueEpisodeRewardAfterReflection(deps, episode, at, trigger),
    enqueueEpisodeReflection: (episode: EpisodeRecord, at: string, trigger: string) => enqueueEpisodeReflection(deps, episode, at, trigger),
    enqueueImportSummaryIfMissing: (memory: MemoryRow, at: string) => enqueueImportSummaryIfMissing(deps, memory, at)
  };
}

function namespaceIdFromMemory(memory: MemoryRow): string {
  return namespaceIdFromContext(namespaceForMemory(memory));
}

function namespaceIdFromSession(session: SessionRecord): string {
  return namespaceIdFromContext(namespaceForSession(session));
}

function namespaceIdFromContext(namespace: RuntimeNamespace): string {
  return [
    namespace.tenantId,
    namespace.projectId ?? namespace.workspaceId,
    namespace.source,
    namespace.profileId
  ].filter(Boolean).join(":");
}
