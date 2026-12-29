import { creditFailure, reservationDelay } from "../../model/credit-failure.js";
import type { EvolutionJobRecord, Repositories } from "../../storage/repositories.js";
import { isRecord } from "../../utils/json.js";
import type { EnqueueWorkerJobInput } from "../embedding/embedding-job-processor.js";
import { rawTurnIdFromMemory } from "../evolution/trace-meta-with-source.js";
import { memoryNeedsImportSummary, summaryProcessingJobType } from "../import/import-job-processor.js";
import { isComputerHistoryObservation, observationMemoryState } from "../observation-memory-state.js";
import { processingJobMatchesMemory } from "./job-handlers.js";

interface RecoveryDeps {
  repos: Repositories;
  enqueueJob(input: EnqueueWorkerJobInput): EvolutionJobRecord;
  markTurnJudgeFailed(job: EvolutionJobRecord): void;
  reconcileObservation(job: EvolutionJobRecord, at: string): void;
}

/** Reconcile durable outcomes only. No model calls, no synthetic judgments. */
export class DependencyRecovery {
  constructor(private readonly deps: RecoveryDeps) {}

  *startup(at: string): Generator<void> {
    const { repos } = this.deps;
    // Restore billing holds before deciding whether a turn has exhausted its attempts.
    yield* this.pages(`SELECT memory_id AS id FROM memory_processing_state
      WHERE stage='summary' AND state='failed' AND error_code='invalid_model_request'
        AND memory_id > ? ORDER BY memory_id LIMIT ?`, id => this.restoreCreditHold(id, at));
    yield* this.pages(`SELECT id FROM evolution_jobs INDEXED BY idx_turn_recovery
      WHERE ((job_type='episode_finalize' AND status='queued')
        OR (job_type IN ('episode_assignment','episode_finalize') AND status='dead_letter'))
        AND id > ? ORDER BY id LIMIT ?`, id => {
      const confirmation = repos.runtime.getJob(id);
      if (!confirmation) return;
      if (confirmation.status === "dead_letter") return this.settle(confirmation, at, true);
      const rawId = confirmation.payload.rawTurnId;
      if (typeof rawId !== "string") return;
      const turn = repos.runtime.getRawTurn(rawId);
      const state = turn?.messagePayload?.episode_assignment;
      if (!isRecord(state) || state.generation !== confirmation.payload.generation || state.status === "assigned") return;
      if (!state.turnJudge || state.judgment || state.judgmentTerminal) return;
      const latest = repos.db.prepare(`SELECT id FROM evolution_jobs WHERE job_type='trace_summary'
        AND json_extract(payload_json,'$.turnJudge')=1 AND json_extract(payload_json,'$.rawTurnId')=?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(rawId) as { id: string } | undefined;
      const job = latest && repos.runtime.getJob(latest.id);
      if (job) this.settle(job, at);
    });
    yield* this.pages(`SELECT id FROM evolution_jobs INDEXED BY idx_pending_observations WHERE job_type='observation_extract' AND status IN ('queued','failed')
      AND id > ? ORDER BY id LIMIT ?`, id => {
      const job = repos.runtime.getJob(id);
      if (job) this.deps.reconcileObservation(job, at);
    });
  }

  private *pages(sql: string, visit: (id: string) => void): Generator<void> {
    const { repos } = this.deps;
    const select = repos.db.prepare(sql);
    const size = 32;
    let cursor = "";
    for (;;) {
      const page = select.all(cursor, size) as { id: string }[];
      if (!page.length) return;
      repos.transaction(() => { for (const row of page) visit(row.id); }, "immediate");
      cursor = page[page.length - 1]!.id;
      yield;
      if (page.length < size) return;
    }
  }

  settle(job: EvolutionJobRecord, at: string, recoverLegacyCredit = false): void {
    if (job.status !== "dead_letter" && job.status !== "succeeded") return;
    const { repos } = this.deps;
    const rawId = job.payload.rawTurnId;
    if (typeof rawId !== "string") return;
    const turn = repos.runtime.getRawTurn(rawId);
    const state = turn?.messagePayload?.episode_assignment;
    if (!turn || turn.deletedAt || turn.redactedAt || turn.userId !== job.userId || !isRecord(state) || !state.generation
        || job.sessionId !== turn.sessionId || (job.payload.turnAt && job.payload.turnAt !== turn.createdAt)) return;
    if (job.jobType === "episode_assignment" || job.jobType === "episode_finalize") {
      if (job.status !== "dead_letter" || state.generation !== job.payload.generation || state.status === "assigned") return;
      if (job.jobType === "episode_assignment") {
        if (state.selection) return;
        const code = recoverLegacyCredit && creditFailure(job.blockedReason, job.lastError);
        if (!job.blockedReason && (code === "PAUSED_CREDIT" ||
            (code === "CREDIT_BALANCE_RESERVED" && legacyReservationDelay(job) !== undefined))) {
          // Older releases left the turn pending. An intervening startup may
          // already have failed it and blocked its confirmation.
          if ((state.status !== "pending" && state.status !== "failed") || (state.failedJobId && state.failedJobId !== job.id)) return;
          const key = `episode_assignment:${rawId}:${state.generation}`;
          if ((job.dedupeKey && job.dedupeKey !== key) || repos.runtime.getActiveJobByDedupeKey(key)) return;
          if (repos.runtime.hasLaterAssignment(job)) return;
          this.enqueueCreditRetry(job, code, at, key);
          if (state.status === "failed" && !state.failedJobId) {
            repos.runtime.updateRawTurn({ ...turn, messagePayload: { ...turn.messagePayload,
              episode_assignment: { ...state, failedJobId: job.id } } });
          }
          return;
        }
      }
      if (state.status === "failed") return;
      if (job.jobType === "episode_assignment") repos.runtime.setConfirmationBlocked(rawId, String(state.generation), true, at);
      repos.runtime.updateRawTurn({ ...turn, messagePayload: { ...turn.messagePayload,
        episode_assignment: { ...state, status: "failed", failedJobId: job.id } } });
      return;
    }
    if (job.jobType !== "trace_summary" || !job.payload.turnJudge || !job.targetMemoryId ||
        (job.payload.assignmentGeneration && state.generation !== job.payload.assignmentGeneration)) return;
    if (job.status === "succeeded" && state.judgment && repos.processing.get(job.targetMemoryId)?.stage !== "summary") return;
    const memory = repos.memories.getWithoutVectors(job.targetMemoryId);
    if (!memory || rawTurnIdFromMemory(memory) !== rawId || memory.status === "deleted") return;
    const capture = memory.properties.internal_info.capture_decision;
    const recorded = isRecord(capture) && (capture.status === "accepted" || capture.status === "rejected");
    if (!recorded && !processingJobMatchesMemory(job, memory)) return;
    if (repos.runtime.latestJobForTarget(memory.id, "trace_summary")?.id !== job.id ||
        repos.runtime.getPendingJob(memory.id, "trace_summary")) return;
    const processing = repos.processing.get(memory.id);
    if (processing?.stage === "summary" && processing.activeJobId && processing.activeJobId !== job.id) return;
    if (processing?.state === "summary_pending" || processing?.state === "summarizing") {
      // A crash between a terminal job and its processing write must never
      // turn into another paid attempt via the generic orphan repair.
      repos.processing.update(memory.id, recorded ? {
        state: repos.memories.hasVector(memory.id, "vec_summary") ? "ready" : "ready_text_only",
        stage: null, activeJobId: null, updatedAt: at
      } : {
        state: "failed", stage: "summary", activeJobId: null, retryAction: "none",
        errorCode: job.blockedReason === "credit_uncertain" ? "CREDIT_CALL_UNCERTAIN" : "missing_turn_result",
        errorMessage: job.lastError ?? "Turn extraction completed without a stored result", failedAt: job.updatedAt, updatedAt: at
      }, ["summary_pending", "summarizing"]);
    }
    if (!recorded && isRecord(capture) && capture.status === "pending") this.deps.markTurnJudgeFailed(job);
    if (!state.turnJudge || state.status === "assigned" || state.judgment || state.judgmentTerminal) return;
    const current = repos.runtime.getRawTurn(rawId)!;
    const judge = current.messagePayload?.turn_judge;
    if (isRecord(judge) && judge.status === "skipped") return;
    const status = recorded ? "recorded" : job.status === "dead_letter" ? "failed" : "inconsistent";
    // Only the real selection may finalize the turn. The failure itself stays
    // observable and a subsequent explicit retry still has its original input.
    repos.runtime.updateRawTurn({ ...current, messagePayload: { ...current.messagePayload,
      episode_assignment: { ...state, judgmentTerminal: { generation: state.generation, jobId: job.id, memoryId: memory.id, status } }
    } });
  }

  private restoreCreditHold(id: string, at: string): void {
    const { repos } = this.deps;
    const processing = repos.processing.get(id);
    if (processing?.state !== "failed" || processing.errorCode !== "invalid_model_request" || processing.stage !== "summary") return;
    const memory = repos.memories.getWithoutVectors(id);
    if (!memory || memory.deletedAt || (memory.status !== "resolving" && memory.status !== "activated") || !memory.memoryValue.trim()) return;
    const type = summaryProcessingJobType(memory);
    const old = repos.runtime.latestJobForTarget(id, type);
    if (!old || old.userId !== memory.userId || old.status !== "dead_letter"
      || typeof old.payload.contentHash !== "string" || !old.payload.contentHash || !processingJobMatchesMemory(old, memory)
      || (processing.activeJobId && processing.activeJobId !== old.id)) return;
    // A failed job with a future retry is still live, even if created before the dead letter.
    if (repos.db.prepare(`SELECT 1 FROM evolution_jobs WHERE target_memory_id=? AND job_type=?
      AND status IN ('queued','leased','failed') LIMIT 1`).get(id, type)) return;
    const code = creditFailure(old.lastError, processing.errorMessage);
    if (old.blockedReason === "credit_uncertain" || code === "CREDIT_CALL_UNCERTAIN") {
      // Scan recovery also consults this field. Keep both original error texts.
      repos.processing.update(id, { retryAction: "none", errorCode: "CREDIT_CALL_UNCERTAIN", updatedAt: at }, ["failed"]);
      return;
    }
    if (!code || old.blockedReason || (code === "CREDIT_BALANCE_RESERVED" && legacyReservationDelay(old) === undefined)) return;
    if (type === "import_summary") {
      if (!memoryNeedsImportSummary(memory)) return;
    } else if (type === "observation_extract") {
      if (!isComputerHistoryObservation(memory) || memory.status !== "activated" || !old.payload.observationGeneration || observationMemoryState(memory)?.status !== "pending") return;
    } else {
      const rawId = rawTurnIdFromMemory(memory);
      const raw = rawId && repos.runtime.getRawTurn(rawId);
      const capture = memory.properties.internal_info.capture_decision;
      if (!old.payload.turnJudge || !raw || raw.deletedAt || raw.redactedAt || raw.id !== old.payload.rawTurnId
        || !isRecord(capture) || capture.status !== "failed") return;
      const state = raw.messagePayload?.episode_assignment;
      if (old.payload.assignmentGeneration && (!isRecord(state) || state.generation !== old.payload.assignmentGeneration)) return;
    }
    const job = this.enqueueCreditRetry(old, code, at);
    const paused = code === "PAUSED_CREDIT";
    repos.processing.save({ ...processing, state: "summary_pending", activeJobId: job.id, retryAction: "retry",
      errorCode: paused ? code : null, errorMessage: paused ? processing.errorMessage : null,
      attemptCount: 0, failedAt: null, updatedAt: at });
  }

  /** Preserve the original failure and let the normal worker resume the successor. */
  private enqueueCreditRetry(old: EvolutionJobRecord, code: "PAUSED_CREDIT" | "CREDIT_BALANCE_RESERVED", at: string, dedupeKey?: string) {
    const paused = code === "PAUSED_CREDIT";
    const runAfter = paused ? "9999-12-31T00:00:00.000Z" : new Date(Date.parse(at) + legacyReservationDelay(old)!).toISOString();
    const job = this.deps.enqueueJob({ jobType: old.jobType, userId: old.userId, sessionId: old.sessionId, episodeId: old.episodeId,
      targetMemoryId: old.targetMemoryId, dedupeKey, createdAt: at, maxAttempts: old.maxAttempts,
      payload: { ...old.payload, previousJobId: old.id, runAfter, ...(paused ? { creditState: code } : {}) } });
    this.deps.repos.db.prepare(`UPDATE evolution_jobs SET available_at=?, blocked_reason=?, last_error=?,
      failure_count=? WHERE id=? AND status='queued'`)
      .run(runAfter, paused ? "credits" : null, code, paused ? 0 : Math.max(1, old.failureCount ?? 0), job.id);
    return job;
  }
}

function legacyReservationDelay(job: EvolutionJobRecord): number | undefined {
  // Legacy dead letters already made at least one request.
  return reservationDelay("CREDIT_BALANCE_RESERVED", Math.max(0, (job.failureCount ?? 0) - 1), job.maxAttempts);
}
