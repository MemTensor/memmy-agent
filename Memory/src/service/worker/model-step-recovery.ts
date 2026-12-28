import { recoveryReferences } from "../../model/credit-checkpoint.js";
import { creditFailure } from "../../model/credit-failure.js";
import { jobBusinessPayload, type EvolutionJobRecord, type Repositories } from "../../storage/repositories.js";
import { stableHash } from "../../utils/id.js";
import { isRecord } from "../../utils/json.js";
import { embeddingTextForMemory, traceActionEmbeddingText, traceSummaryEmbeddingText } from "../embedding/embedding-pipeline.js";
import { episodeGeneration } from "../evolution/episode-revision.js";
import { isObservationMemory, observationMemoryState } from "../observation-memory-state.js";
import { workMemoryJobInput } from "../work-memory/work-memory-pipeline.js";
import { appendEmbeddingRetryChange, appendJobChange, processingJobMatchesMemory, processingStageForJob } from "./job-handlers.js";

// MEMMY-1240. A checkpoint by itself only proves that some call succeeded. Match
// the historical validators, never generic storage, transport or quota errors.
const INVALID_VECTOR = /^(?:\w+ returned \d+ embeddings for \d+ inputs|\w+ embedding row \d+ is missing vector)$/;
const INVALID_COMPLETION = /^(?:invalid JSON:|LLM (?:output does not contain a JSON object|JSON output (?:is not an object|remained truncated))|\w+ response missing |Unexpected (?:token|end of JSON)|Expected .* in JSON at position|Unterminated string in JSON)/;
const OUTPUT_ERRORS: Partial<Record<EvolutionJobRecord["jobType"], RegExp>> = {
  work_memory_extract: /^(?:invalid work memory (?:extraction output|candidate|decision|action|matched_memory_ref)|work_memories must be an array|work memory (?:candidate fields|decision count mismatch|topic must be)|(?:create|discard|merge) decision |merge target is not a candidate)/,
  trace_summary: /^(?:turn (?:judgment|memory decision) (?:requires|allows)|trace summary requires non-empty|user memory correction must change)/,
  import_summary: /^trace summary requires non-empty/,
  observation_extract: /^observation extraction (?:returned invalid|item)/,
  episode_title: /^episode (?:title output|(?:title|summary) language does not match)/,
  span_big_turn: /^span\.big_turn returned /,
  l3_unit_update: /^(?:expected \{reason, ops\[\]\}|ops\[\d+\]:|l3 unit output rejected twice:)/,
  l3_world_model_update: /^(?:output must (?:be a JSON object|contain exactly)|project contract reason|op must be noop|\w+ must be a string|noop must return|create requires|update requires)/,
  project_environment_profile: /^(?:profile (?:output|op) must|noop profile|invalid (?:create|update) profile)/,
  skill_batch_evolve: /^direct skill draft rejected:/,
  skill_crystallization: /^(?:skill (?:revision: )?verification failed|(?:skill revision: )?llm-failed: skill\.crystallize\.invalid:)/
};
const L2_ERROR = /^(?:l2 revision: unchanged content|l2 extraction: (?:operations must|invalid (?!embedding)|unsupported operation|duplicate create|unknown or stale target|repeated target|conflicting support|incomplete L1|ignore overlaps))/;

function hasSteps(value: unknown): boolean {
  return isRecord(value) && Object.entries(value).some(([key, result]) =>
    /^[a-f0-9]{64}_\d+$/.test(key) && isRecord(result));
}

// The first recovery gateway returned this exact 403 for calls after the global cutoff.
// Only revisit attributed recovery work, never generic configuration or credit failures.
function rejectedByOldGateway(marker: unknown, lastError?: string | null): boolean {
  return isRecord(marker) && isRecord(marker.calls) &&
    Object.values(marker.calls).some(id => typeof id === "string" && /^call_[a-f0-9]{32}$/.test(id)) &&
    /^(?:openai_compatible HTTP 403: )?未能核验历史调用，已停止恢复$/.test(lastError ?? "");
}

function matchesFailure(job: EvolutionJobRecord): boolean {
  const { jobType, payload, lastError } = job;
  if (payload?.modelStepsRecovery && !payload.creditState && rejectedByOldGateway(payload.modelStepsRecovery, lastError)) {
    return (job.status === "failed" && job.blockedReason === "configuration") ||
      (job.status === "dead_letter" && !job.blockedReason);
  }
  if (job.status !== "dead_letter" || job.blockedReason || !lastError || creditFailure(undefined, lastError)
      || !isRecord(payload) || payload.creditState || payload.modelStepsRecovery || !hasSteps(payload.modelSteps)) return false;
  // Strict payload parsers rejected the queue's own field before reading the cached result.
  if (jobType === "work_memory_extract" && lastError === `invalid work memory job payload: ${job.id}`) return true;
  if (jobType === "l3_world_model_update" && lastError === "invalid L3 World Model job payload keys") return true;
  if (Math.max(job.attempts, job.failureCount ?? 0) < 2) return false;
  if (jobType === "embedding" || jobType === "user_memory_embedding") return INVALID_VECTOR.test(lastError);
  if (jobType === "l2_induction" || jobType === "l2_association") {
    return L2_ERROR.test(lastError) || INVALID_COMPLETION.test(lastError) || INVALID_VECTOR.test(lastError);
  }
  const validator = OUTPUT_ERRORS[jobType];
  return !!validator && (validator.test(lastError) || INVALID_COMPLETION.test(lastError));
}

function currentInput(repos: Repositories, job: EvolutionJobRecord): boolean {
  const { runtime } = repos;
  const { targetMemoryId: id, jobType, payload } = job;
  if (job.dedupeKey && repos.db.prepare(`SELECT 1 FROM evolution_jobs WHERE dedupe_key=? AND id<>?
      AND (status IN ('queued','leased','failed') OR rowid > (SELECT rowid FROM evolution_jobs WHERE id=?))
      LIMIT 1`).get(job.dedupeKey, job.id, job.id)) return false;
  if (jobType === "work_memory_extract") {
    const session = job.sessionId ? runtime.getSession(job.sessionId) : undefined;
    if (!session || session.meta.work_memory_disabled === true || !job.scopeSeq) return false;
    try {
      return workMemoryJobInput({ ...job, payload: jobBusinessPayload(payload) }, session).qa.length > 0;
    } catch {
      return false;
    }
  }
  if (job.episodeId && (jobType === "episode_title" || payload.episodeGeneration !== undefined)) {
    const episode = runtime.getEpisode(job.episodeId);
    if (!episode || episode.userId !== job.userId ||
        (payload.episodeGeneration !== undefined && episodeGeneration(episode) !== payload.episodeGeneration)) return false;
  }
  if (jobType === "project_environment_profile") {
    if (typeof payload.unitKey === "string") {
      const unit = repos.l3Field.getUnit(payload.unitKey);
      return unit?.userId === job.userId && payload.userId === job.userId &&
        (!unit.deletedAt || job.createdAt > unit.deletedAt) && !repos.db.prepare(`SELECT 1 FROM evolution_jobs
          WHERE job_type='project_environment_profile' AND rowid > (SELECT rowid FROM evolution_jobs WHERE id=?)
            AND json_extract(payload_json,'$.unitKey')=? LIMIT 1`).get(job.id, payload.unitKey);
    }
    return typeof payload.projectId === "string" && typeof payload.scanId === "string" &&
      payload.userId === job.userId && repos.projectEnvironments.isCurrentScan(job.userId, payload.projectId, payload.scanId);
  }
  if (id && (runtime.latestJobForTarget(id, jobType)?.id !== job.id || repos.db.prepare(`SELECT 1 FROM evolution_jobs
      WHERE target_memory_id=? AND job_type=? AND id<>? AND status IN ('queued','leased','failed') LIMIT 1`).get(id, jobType, job.id))) return false;
  if (jobType === "user_memory_embedding") {
    const userMemory = id && repos.userMemories.get(id);
    return !!userMemory && userMemory.userId === job.userId && !userMemory.deletedAt && !userMemory.archivedAt &&
      !userMemory.embedding?.length && payload.contentHash === stableHash(userMemory.content);
  }
  const stage = processingStageForJob(jobType);
  if (stage && !id) return false;
  if (id) {
    const memory = repos.memories.getWithoutVectors(id);
    if (!memory || memory.userId !== job.userId || memory.deletedAt || memory.status === "archived" ||
        (job.sessionId && memory.sessionId !== job.sessionId) || !processingJobMatchesMemory(job, memory)) return false;
    if (jobType === "trace_summary" && typeof payload.rawTurnId === "string") {
      const turn = runtime.getRawTurn(payload.rawTurnId);
      if (!turn || turn.deletedAt || turn.redactedAt || turn.userId !== job.userId || turn.sessionId !== job.sessionId) return false;
      const assignment = turn.messagePayload?.episode_assignment;
      if (payload.assignmentGeneration && (!isRecord(assignment) || assignment.generation !== payload.assignmentGeneration)) return false;
    }
    if (jobType === "observation_extract" && observationMemoryState(memory)?.status !== "pending") return false;
    if (jobType === "embedding" && repos.memories.hasVector(id, memory.memoryLayer === "L1" ? "vec_summary" : "vec")) return false;
    if (stage) {
      const state = repos.processing.get(id);
      if (!state) return stage === "embedding";
      if (state.stage !== stage || state.state !== "failed" || state.retryAction === "none" ||
          (state.activeJobId && state.activeJobId !== job.id) || creditFailure(state.errorCode, state.errorMessage)) return false;
    }
  }
  return true;
}

// Reset the target and its job in one transaction. A terminal L3 target rejects even a valid leased job.
function reopenBatch(repos: Repositories, job: EvolutionJobRecord, at: string): boolean {
  const { batchId, targetField } = job.payload;
  if (typeof batchId !== "string") return false;
  if (job.jobType === "l3_unit_update") {
    const batch = repos.l3Field.getBatch(batchId);
    if (batch?.status !== "failed" || batch.userId !== job.userId || batch.sessionId !== job.sessionId ||
        batch.machineUnitKey !== job.scopeKey || batch.scopeSeq !== job.scopeSeq) return false;
    repos.l3Field.setBatchStatus(batchId, "queued", at);
    return true;
  }
  if (Object.keys(jobBusinessPayload(job.payload)).length !== 2 ||
      (targetField !== "project_contract" && targetField !== "domain_knowledge" &&
       targetField !== "general_rules_and_safety_constraints")) return false;
  const batch = repos.l3WorldModels.getBatch(batchId);
  const target = repos.l3WorldModels.getTarget(batchId, targetField);
  if (!batch || batch.sessionId !== job.sessionId || batch.userId !== job.userId || target?.status !== "dead_letter" ||
      target.fieldScopeKey !== job.scopeKey || target.scopeSeq !== job.scopeSeq || target.scopeSeq !== batch.scopeSeq) return false;
  repos.db.prepare(`UPDATE l3_world_model_batch_targets SET status='queued', updated_at=?
    WHERE batch_id=? AND target_field=? AND status='dead_letter'`).run(at, batchId, targetField);
  repos.db.prepare(`UPDATE l3_world_model_evidence_batches SET terminal_outcome=NULL, completed_at=NULL, updated_at=?
    WHERE id=?`).run(at, batchId);
  return true;
}

function restoreJob(repos: Repositories, id: string, at: string, due: number): boolean {
  const job = repos.runtime.getJob(id);
  if (!job || !matchesFailure(job) || !currentInput(repos, job)) return false;
  if ((job.jobType === "l3_unit_update" || job.jobType === "l3_world_model_update") && !reopenBatch(repos, job, at)) return false;
  const payload: Record<string, unknown> = {
    ...job.payload,
    modelStepsRecovery: job.payload.modelStepsRecovery ?? recoveryReferences(job.payload.modelSteps, job.jobType === "work_memory_extract")
  };
  if (job.jobType === "l3_unit_update") payload.autoRequeued = 1;
  const runAfter = due > Date.parse(at) ? new Date(due).toISOString() : null;
  if (runAfter) payload.runAfter = runAfter;
  else delete payload.runAfter;
  repos.db.prepare(`UPDATE evolution_jobs SET status='queued', attempts=0, failure_count=0, leased_until=NULL,
    lease_owner=NULL, lease_token=NULL, available_at=?, last_error=NULL, payload_json=?, updated_at=?,
    blocked_reason=NULL WHERE id=? AND status=?`).run(runAfter, JSON.stringify(payload), at, id, job.status);
  const stage = processingStageForJob(job.jobType);
  if (stage && job.targetMemoryId) {
    repos.processing.update(job.targetMemoryId, {
      state: stage === "summary" ? "summary_pending" : "embedding_pending", activeJobId: id,
      attemptCount: 0, failedAt: null, errorCode: null, errorMessage: null, retryAction: "retry", updatedAt: at
    }, ["failed"]);
  }
  appendJobChange({ repos }, repos.runtime.getJob(id)!, "queued", job);
  return true;
}

function restoreEmbedding(repos: Repositories, id: string, at: string, due: number): boolean {
  const retry = repos.runtime.getEmbeddingRetry(id);
  if (retry?.status !== "failed") return false;
  const steps = repos.runtime.getEmbeddingRetryModelSteps(id);
  const rejected = retry.blockedReason === "configuration" && rejectedByOldGateway(steps?.modelStepsRecovery, retry.lastError);
  if (!rejected && (retry.blockedReason || steps?.modelStepsRecovery || retry.attempts < 2 ||
      !INVALID_VECTOR.test(retry.lastError ?? "") || !hasSteps(steps))) return false;
  const memory = repos.memories.getWithoutVectors(retry.targetId);
  if (!memory || memory.deletedAt || memory.status === "archived" || repos.memories.hasVector(memory.id, retry.vectorField) ||
      (retry.vectorField !== "vec_action" && (repos.processing.get(memory.id) || repos.runtime.getPendingJob(memory.id, "embedding")))) return false;
  const text = retry.vectorField === "vec_action" ? traceActionEmbeddingText(memory)
    : memory.memoryLayer === "L1" && !isObservationMemory(memory) && retry.vectorField === "vec_summary" ? traceSummaryEmbeddingText(memory) : embeddingTextForMemory(memory);
  if (!text || text !== retry.sourceText) return false;
  const refs = steps?.modelStepsRecovery ?? recoveryReferences(steps);
  const now = Date.parse(at);
  repos.db.prepare(`UPDATE embedding_retry_queue SET status='pending', attempts=0, next_attempt_at=?, last_error=NULL, blocked_reason=NULL,
    model_steps_json=json_set(model_steps_json,'$.modelStepsRecovery',json(?)),
    claimed_by=NULL, lease_until=NULL, lease_token=NULL, updated_at=? WHERE id=? AND status='failed'`)
    .run(due, JSON.stringify(refs), now, id);
  appendEmbeddingRetryChange({ repos }, repos.runtime.getEmbeddingRetry(id)!, "queued", retry);
  return true;
}

/** Commit each cursor with its repairs, including pages of excluded rows. A cancelled startup
 * can resume without granting the same jobs another budget. Pace large backlogs through the
 * normal scheduler; startup itself must never issue model requests. */
export function* recoverModelStepDeadLetters(repos: Repositories, at: string, enabled: () => boolean) {
  const counts = { jobs: 0, embeddings: 0 };
  const pageSize = 32;
  for (const [table, status, restore, counter] of [
    ["evolution_jobs", "dead_letter", restoreJob, "jobs"],
    ["embedding_retry_queue", "failed", restoreEmbedding, "embeddings"]
  ] as const) {
    const key = `upgrade.model_steps.v2:${table}`;
    while (enabled()) {
      const done = repos.transaction(() => {
        const progress = repos.runtime.getKv(key)?.value;
        if (progress === "done") return true;
        const cursor = isRecord(progress) ? progress.cursor : 0;
        const end = isRecord(progress) ? progress.end : repos.db.prepare(`SELECT COALESCE(MAX(rowid),0) FROM ${table}`).pluck().get();
        const rows = repos.db.prepare(`SELECT rowid AS seq, id FROM ${table} WHERE
          ((status=? AND blocked_reason IS NULL) OR (status='failed' AND blocked_reason='configuration'
            AND last_error LIKE '%未能核验历史调用，已停止恢复'))
          AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`).all(status, cursor, end, pageSize) as { seq: number; id: string }[];
        let restored = isRecord(progress) && typeof progress.restored === "number" ? progress.restored : 0;
        for (const row of rows) {
          const due = Date.parse(at) + Math.floor(restored / pageSize) * 30_000;
          if (restore(repos, row.id, at, due)) {
            restored++;
            counts[counter]++;
          }
        }
        const finished = rows.length < pageSize;
        repos.runtime.setKv(key, finished ? "done" : { cursor: rows.at(-1)!.seq, end, restored }, at);
        return finished;
      }, "immediate");
      if (done) break;
      yield;
    }
  }
  return counts;
}
