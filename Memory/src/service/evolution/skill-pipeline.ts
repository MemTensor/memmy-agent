import { contentInstruction, displayInstruction, validPresentation, type Presentation } from "../../algorithm/skill-presentation.js";
import { localizeGuide, savedSkillLanguage, generatedSkillTitle } from "../../algorithm/skill-display.js";
import { ModelExecutionInterruptedError } from "../../model/execution-continuity.js";
import { isCreditModelError } from "../../model/http.js";
import { revisionInputHash } from "./episode-revision.js";
import { readPolicyContributions } from "./episode-contributions.js";
import { initialSkillEtaContributions, reviseSkillEtaSource, readSkillEtaContributions, skillEtaBodyRevision } from "./skill-eta-contributions.js";
import { readSkillPolicyBaseline, revisePolicySkillEta, seedPolicySkillEta, readSkillPolicyObservations, reviseObservedPolicySkillEta } from "./skill-policy-contributions.js";
import { l2ContentRevision } from "./l2-content-revision.js";
import {
  L2_SKILL_CRYSTALLIZE_PROMPT,
  SKILL_REBUILD_PROMPT,
  SKILL_VERIFIER_VERSION,
  buildSkillDraft,
  cosine,
  extractToolNamesFromTraces,
  languageSteeringLine,
  skillOutputLanguageFor,
  steeredPromptLanguage,
  policyIsEligibleForDownstream,
  policyMetaFromMemory,
  skillEtaFromPolicy,
  skillMetaFromMemory,
  skillStatusAfterRewardDrift,
  traceMetaFromMemory,
  verifySkillDraft
} from "../../algorithm/plugin-algorithms.js";
import type { MemmyConfig } from "../../config/index.js";
import type { LlmClient } from "../../model/types.js";
import { kindFromMemory,type EpisodeRecord,type EvolutionJobRecord,type Repositories } from "../../storage/repositories.js";
import type { MemoryRow } from "../../types.js";
import { isRecord } from "../../utils/json.js";
import { stableHash } from "../../utils/id.js";
import { formatZonedTime, nowIso } from "../../utils/time.js";
import { elapsedApiLogMs,recordApiLog } from "../model-audit/model-call-audit.js";
import { profileIdFromMemory,projectIdFromMemory } from "../namespace/namespace-scope.js";
import { skillBetaPosterior,skillSuccessRate } from "../read-model/skill.js";
import type { EnqueueJobInput } from "../worker/job-handlers.js";
import { logEvolutionDecision } from "./evolution-logging.js";

type TraceMeta = NonNullable<ReturnType<typeof traceMetaFromMemory>>;
type PolicyMeta = NonNullable<ReturnType<typeof policyMetaFromMemory>>;
type SkillMeta = NonNullable<ReturnType<typeof skillMetaFromMemory>>;
type SkillDraft = NonNullable<ReturnType<typeof buildSkillDraft>> & { presentation?: Presentation; title?: string; contentLanguage?: string };
type SkillFailureKind = "verification" | "llm_invalid" | "llm_refusal" | "llm_transport";
type SkillEnhancementResult =
  | { ok: true; draft: SkillDraft; llmCalled: true }
  | { ok: false; reason: string; llmCalled: boolean; failureKind?: SkillFailureKind; error?: unknown };
type SkillRebuildLevel = "L0" | "L1" | "L2";
type SkillPrompt = typeof L2_SKILL_CRYSTALLIZE_PROMPT | typeof SKILL_REBUILD_PROMPT;
type SkillGenerationContext = {
  outputLanguage: ReturnType<typeof skillOutputLanguageFor>;
  prompt: SkillPrompt;
  rebuild: ReturnType<typeof skillRebuildPlan> | null;
  targetSkillId: string | null;
  inputFingerprint: string;
  promptKey: string;
};
type SkillAttemptStatus = "verified" | "rejected" | "transient_failed";
type SkillCrystallizationAttempt = {
  fingerprint: string;
  promptKey: string;
  status: SkillAttemptStatus;
  failureKind?: SkillFailureKind;
  failureCount: number;
  lastAttemptAt: string;
  nextEligibleAt?: string;
  reason?: string;
};

const SKILL_REFUSAL_PREFIXES = [
  /^i am claude\b/,
  /^i(?:'|’)m claude\b/,
  /^as claude\b/,
  /^as an ai assistant created by anthropic\b/,
  /^as an ai (?:assistant|language model)\b/,
  /^i(?:'|’)m sorry(?:,| but)?\s+(?:i\s+)?(?:can(?:not|(?:'|’)t)|am unable to)\b/,
  /^i apologize(?:,| but)?\s+(?:i\s+)?(?:can(?:not|(?:'|’)t)|am unable to)\b/,
  /^i (?:can(?:not|(?:'|’)t)|am unable to)\s+(?:assist|help|fulfill|process|comply|provide|engage)\b/,
  /^i do not feel comfortable\b/,
  /^i do not actually have the ability\b/
];

export interface SkillPipelineDeps {
 repos: Repositories; config: MemmyConfig; skillLlm: LlmClient;
 traceMeta(memory:MemoryRow|undefined|null):TraceMeta|null;
 buildMemory(input:Record<string,unknown>):MemoryRow;
 upsertEvolutionMemory(memory:MemoryRow):{memory:MemoryRow;created:boolean;previous?:MemoryRow};
 isArchivedEvolutionMemory(memory:MemoryRow):boolean;
 enqueueJob(input:EnqueueJobInput):EvolutionJobRecord;
 namespaceIdFromMemory(memory:MemoryRow):string;
}

export type SkillPolicyDeps = Pick<SkillPipelineDeps, "repos" | "namespaceIdFromMemory" | "enqueueJob"> & {
  config: { algorithm: Pick<MemmyConfig["algorithm"], "capture" | "skill"> };
};

export class SkillPipeline<D extends SkillPolicyDeps = SkillPipelineDeps> {
 private readonly skillCrystallizationRuns=new Map<string,number>();
 constructor(private readonly deps:D){}

  /** A revised source invalidates derived content, but never deletes its steps or provenance. */
  suspendForPolicyRevision(policyId: string, at: string): void {
    const source = this.deps.repos.memories.get(policyId);
    if (!source) return;
    const memories: MemoryRow[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = this.deps.repos.memories.list({ memoryLayer: "Skill", userId: source.userId }, 500, offset);
      memories.push(...page);
      if (page.length < 500) break;
    }
    for (const memory of memories) {
      const skill = skillMetaFromMemory(memory);
      if (!skill?.sourcePolicyIds.includes(policyId) || skill.status === "archived" || isReadOnlySkillMemory(memory)) continue;
      const internal = memory.properties.internal_info;
      const data = isRecord(internal.skill) ? internal.skill : {};
      const pending = isRecord(data.pending_policy_revisions) ? data.pending_policy_revisions : {};
      const fields = { status: "suspended", content_revised_at: at, pending_policy_revisions: { ...pending, [policyId]: l2ContentRevision(source) } };
      const saved = this.deps.repos.memories.updateIfVersion({ ...memory, status: "archived", updatedAt: at,
        info: { ...memory.info, ...fields }, properties: { ...memory.properties,
          status: "archived", internal_info: { ...internal, ...fields, skill: { ...data, ...fields } } } }, memory.version);
      this.deps.repos.runtime.appendChange({ memoryId: saved.id, namespaceId: this.deps.namespaceIdFromMemory(saved),
        kind: "skill", op: "updated", entityId: saved.id, userId: saved.userId, changeType: "skill_policy_revised",
        before: memory, after: saved, source: "worker.l2_revision", createdAt: at });
      this.deps.enqueueJob({ jobType: "skill_crystallization", userId: source.userId, targetMemoryId: source.id,
        sessionId: source.sessionId, dedupeKey: `skill.policy-revision:${source.id}:${l2ContentRevision(source)}:${memory.id}`,
        payload: { reason: "l2.content_revised", skillId: memory.id, contentRevision: l2ContentRevision(source) }, createdAt: at });
    }
  }

  invalidatePolicySource(policyId: string, at: string): void {
    const affected = this.deps.repos.memories
      .list({ memoryLayer: "Skill", status: ["activated", "resolving"] }, 1000)
      .map((memory) => ({ memory, skill: skillMetaFromMemory(memory) }))
      .filter((item): item is {
        memory: MemoryRow;
        skill: NonNullable<ReturnType<typeof skillMetaFromMemory>>;
      } => Boolean(
        item.skill?.sourcePolicyIds.includes(policyId) &&
        !isReadOnlySkillMemory(item.memory)
      ));

    for (const { memory, skill } of affected) {
      const activePolicies = skill.sourcePolicyIds
        .map((id) => this.deps.repos.memories.get(id))
        .map((source) => source ? policyMetaFromMemory(source) : null)
        .filter((policy): policy is PolicyMeta => Boolean(
          policy && policyIsEligibleForDownstream(policy)
        ));
      const activePolicyIds = new Set(activePolicies.map((policy) => policy.id));
      const procedure = skillProcedureJsonFromMemory(memory);
      const originalSteps = Array.isArray(procedure.steps) ? procedure.steps.filter(isRecord) : [];
      let removedRequiredStep = false;
      const steps = originalSteps.flatMap((step) => {
        const declaredSources = stringArray(step.supportingPolicyIds ?? step.supporting_policy_ids);
        const effectiveSources = declaredSources.length > 0 ? declaredSources : skill.sourcePolicyIds;
        const supportingPolicyIds = effectiveSources.filter((id) => activePolicyIds.has(id));
        if (supportingPolicyIds.length === 0) {
          if (step.required === true || step.core === true) removedRequiredStep = true;
          return [];
        }
        return [{ ...step, supportingPolicyIds }];
      });
      const shouldArchive = activePolicies.length === 0 || removedRequiredStep ||
        (originalSteps.length > 0 && steps.length === 0);
      const nextStatus = shouldArchive ? "suspended" : skill.status;
      const nextProcedure = { ...procedure, steps };
      const activeTraceIds = new Set(activePolicies.flatMap((policy) => policy.sourceTraceIds));
      const evidenceAnchorIds = skill.evidenceAnchorIds.filter((id) => activeTraceIds.has(id));
      const sourcePolicyIds = activePolicies.map((policy) => policy.id);
      const sourceWorldModelIds = skill.sourceWorldModelIds.filter((id) => {
        const world = this.deps.repos.memories.get(id);
        return Boolean(world && world.status === "activated");
      });
      const internal = memory.properties.internal_info;
      const internalSkill = isRecord(internal.skill) ? internal.skill : {};
      const policyContentHashes = filterRecordByKeys(
        isRecord(internalSkill.policy_content_hashes)
          ? internalSkill.policy_content_hashes
          : isRecord(internal.policy_content_hashes)
            ? internal.policy_content_hashes
            : {},
        activePolicyIds
      );
      const invocationGuide = shouldArchive
        ? skill.invocationGuide
        : renderSkillInvocationGuide({
            name: skill.name, language: savedSkillLanguage(memory), displayTitle: String(memory.info.title ?? skill.name),
            procedureJson: nextProcedure,
            policy: activePolicies[0]!
          });
      const memoryStatus = shouldArchive
        ? "archived"
        : nextStatus === "active"
        ? "activated"
        : nextStatus === "candidate"
          ? "resolving"
          : "archived";
      const saved = this.deps.repos.memories.update({
        ...memory,
        status: memoryStatus,
        memoryValue: invocationGuide,
        info: {
          ...memory.info,
          status: nextStatus,
          source_memory_ids: sourcePolicyIds,
          source_policy_ids: sourcePolicyIds
        },
        properties: {
          ...memory.properties,
          status: memoryStatus,
          internal_info: {
            ...internal,
            status: nextStatus,
            source_memory_ids: sourcePolicyIds,
            source_policy_ids: sourcePolicyIds,
            source_world_model_ids: sourceWorldModelIds,
            evidence_anchor_ids: evidenceAnchorIds,
            invocation_guide: invocationGuide,
            procedure_json: nextProcedure,
            policy_content_hashes: policyContentHashes,
            skill: {
              ...internalSkill,
              status: nextStatus,
              source_policy_ids: sourcePolicyIds,
              source_world_model_ids: sourceWorldModelIds,
              evidence_anchor_ids: evidenceAnchorIds,
              invocation_guide: invocationGuide,
              procedure_json: nextProcedure,
              policy_content_hashes: policyContentHashes
            }
          }
        },
        updatedAt: at
      });
      this.deps.repos.runtime.appendChange({
        memoryId: saved.id,
        namespaceId: this.deps.namespaceIdFromMemory(saved),
        kind: kindFromMemory(saved),
        op: saved.status === "archived" ? "archived" : "updated",
        entityId: saved.id,
        userId: saved.userId,
        changeType: "skill_policy_source_invalidated",
        before: memory,
        after: saved,
        source: "governance.policy_invalidation",
        createdAt: at
      });
      if (!shouldArchive && this.deps.config.algorithm.capture.embedAfterCapture) {
        this.deps.enqueueJob({
          jobType: "embedding",
          userId: saved.userId,
          sessionId: saved.sessionId,
          targetMemoryId: saved.id,
          payload: { reason: "skill.policy_source_invalidated" },
          createdAt: at
        });
      }
    }
  }

  /** Repair existing text immediately, without claiming the revised workflow has succeeded. */
  private async reviseDependentSkill(this: SkillPipeline, job: EvolutionJobRecord): Promise<void> {
    const source = job.targetMemoryId ? this.deps.repos.memories.get(job.targetMemoryId) : undefined;
    const policy = source ? policyMetaFromMemory(source) : null;
    const row = typeof job.payload.skillId === "string" ? this.deps.repos.memories.get(job.payload.skillId) : undefined;
    const existing = row ? skillMetaFromMemory(row) : null;
    if (!policy || !row || !existing || source!.userId !== job.userId || row.userId !== job.userId
      || isReadOnlySkillMemory(row) || !existing.sourcePolicyIds.includes(policy.id)
      || l2ContentRevision(source!) !== job.payload.contentRevision) return;
    const data = isRecord(row.properties.internal_info.skill) ? row.properties.internal_info.skill : {};
    const pending = isRecord(data.pending_policy_revisions) ? data.pending_policy_revisions : {};
    if (pending[policy.id] !== job.payload.contentRevision || storedSkillPolicyContentHash(row, policy.id) === skillPolicyContentHash(policy)) return;
    const historicalIds = uniq([...existing.evidenceAnchorIds, ...stringArray(data.revision_historical_anchor_ids)]);
    const historicalRows = this.deps.repos.memories.getMany(historicalIds);
    const evidence = historicalRows
      .filter((memory) => !memory.deletedAt && ["activated", "resolving"].includes(memory.status))
      .map((memory) => this.deps.traceMeta(memory))
      .filter((trace): trace is TraceMeta => Boolean(trace && trace.userId === job.userId
        && trace.userText !== "[REDACTED]" && trace.agentText !== "[REDACTED]"
        && (!trace.episodeId || !this.isFailureEpisodeForSkillEvidence(trace.episodeId))))
      .map((trace) => this.capSkillEvidenceTrace(trace));
    // The revised policy is a summary, not a substitute for its correction evidence.
    // Failure/correction traces justify edits without becoming successful workflow anchors.
    const revisionRows = this.deps.repos.memories.getMany(policy.sourceTraceIds)
      .filter((memory) => memory.userId === job.userId && !memory.deletedAt && ["activated", "resolving"].includes(memory.status));
    const revisionEvidence = revisionRows.map((memory) => this.deps.traceMeta(memory))
      .filter((trace): trace is TraceMeta => Boolean(trace && trace.userText !== "[REDACTED]" && trace.agentText !== "[REDACTED]"))
      .map((trace) => this.capSkillEvidenceTrace(trace));
    const validationEvidence = [...new Map([...evidence, ...revisionEvidence].map((trace) => [trace.id, trace])).values()];
    const evidenceVersions = new Map([...historicalRows, ...revisionRows]
      .filter((memory) => validationEvidence.some((trace) => trace.id === memory.id)).map((memory) => [memory.id, memory.version]));
    const fallback: SkillDraft = { key: row.memoryKey ?? row.id, name: existing.name, status: "candidate", eta: 0,
      support: 0, gain: 0, sourcePolicyIds: existing.sourcePolicyIds, sourceWorldModelIds: existing.sourceWorldModelIds,
      sourceTraceIds: policy.sourceTraceIds, evidenceAnchorIds: [], invocationGuide: existing.invocationGuide,
      procedureJson: skillProcedureJsonFromMemory(row), trialsAttempted: 0, trialsPassed: 0, successRate: 0,
      betaPosterior: { alpha: 1, beta: 1, mean: 0.5 }, vec: null, tags: row.tags };
    const result = await this.enhanceSkillDraft(policy, fallback, evidence, [], existing, revisionEvidence);
    if (!result.ok) {
      // A deliberate lack-of-evidence result remains suspended; transport/format failures retry normally.
      if (result.reason === "insufficient_workflow_evidence") {
        this.deps.repos.runtime.appendChange({ memoryId: row.id, namespaceId: this.deps.namespaceIdFromMemory(row),
          kind: "skill", op: "skipped", entityId: row.id, userId: row.userId, changeType: "skill_revision_skipped",
          after: { policyId: policy.id, contentRevision: l2ContentRevision(source!), reason: result.reason },
          source: "worker.l2_revision", createdAt: nowIso() });
        return;
      }
      throw result.error ?? new Error(`skill revision: ${result.reason}`);
    }
    const verdict = verifySkillDraft({ draft: result.draft, evidenceTraces: validationEvidence });
    if (!verdict.ok) throw new Error(`skill revision: verification failed (${verdict.reason})`);
    const at = nowIso();
    this.deps.repos.transaction(() => {
      for (const [id, version] of evidenceVersions) {
        const memory = this.deps.repos.memories.get(id);
        if (!memory || memory.deletedAt || memory.version !== version || !["activated", "resolving"].includes(memory.status)) {
          throw new Error("skill revision: historical evidence changed during generation");
        }
      }
      const current = this.deps.repos.memories.get(policy.id);
      if (!current || current.deletedAt || current.status === "archived" || current.version !== source!.version
        || skillPolicyContentHash(policyMetaFromMemory(current)!) !== skillPolicyContentHash(policy)) {
        throw new Error("skill revision: source changed during generation");
      }
      const hashes = { ...storedSkillPolicyContentHashes(row), [policy.id]: skillPolicyContentHash(policy) };
      const fields = { status: "suspended", eta_contributions: undefined, eta_policy_baseline: undefined, eta_policy_observations: undefined, invocation_guide: result.draft.invocationGuide,
        procedure_json: attachSkillStepPolicySources(result.draft.procedureJson, row, policy.id),
        policy_content_hashes: hashes, policy_content_hash: skillPolicyContentHash(policy),
        trials_attempted: 0, trials_passed: 0, success_rate: 0, beta_posterior: { alpha: 1, beta: 1, mean: 0.5 },
        eta: 0, support: 0, gain: 0, evidence_anchor_ids: [], revision_historical_anchor_ids: historicalIds, verification: verdict };
      const saved = this.deps.repos.memories.updateIfVersion({ ...row, status: "archived",
        memoryValue: result.draft.invocationGuide, updatedAt: at, info: { ...row.info, status: "suspended", eta: 0 },
        properties: { ...row.properties, status: "archived", internal_info: { ...row.properties.internal_info, ...fields,
          skill: { ...data, ...fields } } } }, row.version);
      this.deps.repos.memories.deleteVector(saved.id, "vec");
      this.deps.repos.runtime.appendChange({ memoryId: saved.id, namespaceId: this.deps.namespaceIdFromMemory(saved),
        kind: "skill", op: "updated", entityId: saved.id, userId: saved.userId, changeType: "skill_revision_applied",
        before: row, after: saved, source: "worker.l2_revision", createdAt: at });
      // Re-entry to ordinary crystallization still requires active L2 and success evidence.
      if (policyIsEligibleForDownstream(policy)) this.deps.enqueueJob({ jobType: "skill_crystallization",
        userId: saved.userId, targetMemoryId: policy.id, payload: { skillId: saved.id, reason: "l2.revision_validated" }, createdAt: at });
    });
  }

  async crystallizeSkill(this: SkillPipeline, job: EvolutionJobRecord): Promise<void> {
    if (job.payload.reason === "l2.content_revised") {
      await this.reviseDependentSkill(job);
      return;
    }
    const source = job.targetMemoryId ? this.deps.repos.memories.get(job.targetMemoryId) : undefined;
    const userId = source?.userId ?? job.userId;
    const at = nowIso();
    const policyMemories = source?.memoryLayer === "L2"
      ? [source]
      : this.deps.repos.memories
          .list({ memoryLayer: "L2", status: "activated" }, 1000);

    for (const policyMemory of policyMemories) {
      const startedAt = performance.now();
      const policy = policyMetaFromMemory(policyMemory);
      if (!policy || !policyIsEligibleForDownstream(policy)) continue;
      const evidenceTraces = this.gatherSkillEvidence(policy);
      const counterExamples = this.gatherSkillCounterExamples(policy);
      if (evidenceTraces.length === 0) {
        logEvolutionDecision(job, "skill_crystallization", "no_evidence", {
          policyId: policy.id
        });
        this.deps.repos.runtime.appendChange({
          memoryId: policyMemory.id,
          namespaceId: this.deps.namespaceIdFromMemory(policyMemory),
          kind: "skill",
          op: "skipped",
          entityId: policyMemory.id,
          userId,
          changeType: "skill_crystallization_skipped",
          after: { policyId: policy.id, reason: "no-evidence" },
          source: "worker.skill_crystallization.v7",
          createdAt: at
        });
        continue;
      }
      const requestedSkillId = typeof job.payload.skillId === "string" ? job.payload.skillId : undefined;
      const directSkills = this.mutableSkillsForPolicy(policy)
        .filter((skill) => skill.sourcePolicyIds.includes(policy.id));
      if (!requestedSkillId && directSkills.length > 1) {
        for (const skill of directSkills) {
          this.deps.enqueueJob({
            jobType: "skill_crystallization",
            userId,
            sessionId: policyMemory.sessionId ?? job.sessionId,
            episodeId: job.episodeId,
            targetMemoryId: policy.id,
            payload: {
              ...job.payload,
              reason: "policy.skill_fanout",
              skillId: skill.id
            },
            createdAt: at
          });
        }
        continue;
      }
      const targetSkillId = requestedSkillId ?? directSkills[0]?.id;
      const consolidation = this.consolidateCompatibleSkillsForPolicy(
        policy,
        at,
        targetSkillId,
        job.payload.reason !== "policy.skill_fanout"
      );
      if (consolidation.blocked) {
        logEvolutionDecision(job, "skill_crystallization", "pending_policy_revision", { policyId: policy.id });
        continue;
      }
      const existingSkill = consolidation.skill;
      const fallbackDraft = buildSkillDraft({
        policy,
        existing: existingSkill,
        minEtaForRetrieval: this.deps.config.algorithm.skill.minEtaForRetrieval,
        minSupport: this.deps.config.algorithm.skill.minSupport,
        minGain: this.deps.config.algorithm.skill.minGain
      });
      if (!fallbackDraft) {
        logEvolutionDecision(job, "skill_crystallization", "not-eligible", {
          policyId: policy.id
        });
        continue;
      }
      const generation = this.skillGenerationContext(policy, evidenceTraces, counterExamples, existingSkill);
      const attempt = this.readSkillCrystallizationAttempt(policy.id, generation);
      const attemptSkipReason = skillAttemptSkipReason(attempt, generation, at) ??
        (!attempt && existingSkill && generation.rebuild?.level === "L0" ? "prompt_upgrade_baseline" : undefined);
      if (attemptSkipReason === "prompt_upgrade_baseline") {
        this.rebaseSkillCrystallizationAttempt(policy.id, attempt, generation, at);
      }
      if (attemptSkipReason) {
        logEvolutionDecision(job, "skill_crystallization", attemptSkipReason, {
          policyId: policy.id,
          inputFingerprint: generation.inputFingerprint,
          promptKey: generation.promptKey,
          existingSkillId: existingSkill?.id
        });
        this.deps.repos.runtime.appendChange({
          memoryId: policyMemory.id,
          namespaceId: this.deps.namespaceIdFromMemory(policyMemory),
          kind: "skill",
          op: "skipped",
          entityId: existingSkill?.id ?? policyMemory.id,
          userId,
          changeType: "skill_crystallization_skipped",
          after: {
            policyId: policy.id,
            ...(existingSkill ? { skillId: existingSkill.id } : {}),
            reason: attemptSkipReason,
            inputFingerprint: generation.inputFingerprint,
            promptKey: generation.promptKey,
            ...(attempt?.nextEligibleAt ? { nextEligibleAt: attempt.nextEligibleAt } : {})
          },
          source: "worker.skill_crystallization.v7",
          createdAt: at
        });
        continue;
      }
      if (this.isSkillCrystallizationInCooldown(policy, at, existingSkill?.id)) {
        logEvolutionDecision(job, "skill_crystallization", "cooldown", {
          policyId: policy.id,
          inputFingerprint: generation.inputFingerprint,
          existingSkillId: existingSkill?.id
        });
        this.deps.repos.runtime.appendChange({
          memoryId: policyMemory.id,
          namespaceId: this.deps.namespaceIdFromMemory(policyMemory),
          kind: "skill",
          op: "skipped",
          entityId: existingSkill?.id ?? policyMemory.id,
          userId,
          changeType: "skill_crystallization_skipped",
          after: {
            policyId: policy.id,
            ...(existingSkill ? { skillId: existingSkill.id } : {}),
            reason: "cooldown",
            inputFingerprint: generation.inputFingerprint
          },
          source: "worker.skill_crystallization.v7",
          createdAt: at
        });
        continue;
      }
      const evidenceVersions = new Map(evidenceTraces.map((trace) => [trace.id, trace.memory.version]));
      const dependencyVersions = new Map(uniq([policy.id, ...(existingSkill?.sourcePolicyIds ?? [])])
        .map(id => [id, this.deps.repos.memories.get(id)?.version ?? null] as const));
      const enhancement = await this.enhanceSkillDraft(
        policy,
        fallbackDraft,
        evidenceTraces,
        counterExamples,
        existingSkill,
        [],
        generation
      );
      if (!enhancement.ok) {
        if (enhancement.llmCalled && enhancement.failureKind) {
          this.writeSkillCrystallizationFailure(
            policy.id,
            generation,
            enhancement.failureKind,
            enhancement.reason,
            at
          );
          this.recordSkillCrystallizationFailure(
            startedAt,
            policy,
            existingSkill,
            generation,
            enhancement.failureKind,
            enhancement.reason
          );
        }
        logEvolutionDecision(job, "skill_crystallization", enhancement.reason, {
          policyId: policy.id,
          skillId: existingSkill?.id,
          failureKind: enhancement.failureKind,
          inputFingerprint: generation.inputFingerprint,
          evidenceCount: evidenceTraces.length,
          counterExampleCount: counterExamples.length
        });
        this.deps.repos.runtime.appendChange({
          memoryId: policyMemory.id,
          namespaceId: this.deps.namespaceIdFromMemory(policyMemory),
          kind: "skill",
          op: "skipped",
          entityId: policyMemory.id,
          userId,
          changeType: "skill_crystallization_skipped",
          after: {
            policyId: policy.id,
            ...(existingSkill ? { skillId: existingSkill.id } : {}),
            reason: enhancement.reason,
            ...(enhancement.failureKind ? { failureKind: enhancement.failureKind } : {}),
            outputLanguage: generation.outputLanguage,
            promptVersion: generation.prompt.version,
            inputFingerprint: generation.inputFingerprint
          },
          source: "worker.skill_crystallization.v7",
          createdAt: at
        });
        if (enhancement.reason.startsWith("llm-failed:")) {
          throw enhancement.error ?? new Error(enhancement.reason);
        }
        continue;
      }
      const currentPolicyMemory = this.deps.repos.memories.get(policy.id);
      const currentPolicy = currentPolicyMemory ? policyMetaFromMemory(currentPolicyMemory) : null;
      if (!currentPolicy || currentPolicyMemory?.version !== policyMemory.version || !policyIsEligibleForDownstream(currentPolicy)
        || skillPolicyContentHash(currentPolicy) !== skillPolicyContentHash(policy)) {
        throw new Error("skill source changed during generation; retry current policy");
      }
      if (existingSkill && this.deps.repos.memories.get(existingSkill.id)?.version !== existingSkill.memory.version) {
        throw new Error("skill changed during generation; retry current skill");
      }
      // A content change requires new validation; historical trials cannot validate new steps.
      const sourceChanged = existingSkill && storedSkillPolicyContentHash(existingSkill.memory, policy.id) !== skillPolicyContentHash(policy);
      const contentChanged = Boolean(existingSkill && (sourceChanged || existingSkill.memory.memoryValue !== enhancement.draft.invocationGuide || Boolean(consolidation.aliases?.length)));
      const draft = contentChanged ? { ...enhancement.draft, trialsAttempted: 0, trialsPassed: 0,
        eta: skillEtaFromPolicy({ gain: policy.gain, support: policy.support,
          minEta: this.deps.config.algorithm.skill.minEtaForRetrieval, minSupport: this.deps.config.algorithm.skill.minSupport }),
        successRate: 0, betaPosterior: { alpha: 1, beta: 1, mean: 0.5 }, evidenceAnchorIds: [], vec: null } : enhancement.draft;
      const verdict = verifySkillDraft({ draft, evidenceTraces });
      if (!verdict.ok) {
        this.writeSkillCrystallizationFailure(
          policy.id,
          generation,
          "verification",
          verdict.reason ?? "verification_failed",
          at
        );
        this.recordSkillCrystallizationFailure(
          startedAt,
          policy,
          existingSkill,
          generation,
          "verification",
          verdict.reason ?? "verification_failed",
          verdict
        );
        logEvolutionDecision(job, "skill_crystallization", "verification_failed", {
          policyId: policy.id,
          skillId: existingSkill?.id,
          inputFingerprint: generation.inputFingerprint,
          verdict
        });
        this.deps.repos.runtime.appendChange({
          memoryId: policyMemory.id,
          namespaceId: this.deps.namespaceIdFromMemory(policyMemory),
          kind: "skill",
          op: "skipped",
          entityId: policyMemory.id,
          userId,
          changeType: "skill_verification_failed",
          after: {
            policyId: policy.id,
            ...(existingSkill ? { skillId: existingSkill.id } : {}),
            failureKind: "verification",
            outputLanguage: generation.outputLanguage,
            promptVersion: generation.prompt.version,
            inputFingerprint: generation.inputFingerprint,
            verdict
          },
          source: "worker.skill_crystallization.v7",
          createdAt: at
        });
        throw new Error(`skill verification failed: ${verdict.reason}`);
      }
      const evidenceAnchorIds = evidenceTraces.map((trace) => trace.id).slice(0, 10);
      let verifiedDraft: SkillDraft = {
        ...draft,
        sourceTraceIds: evidenceAnchorIds,
        evidenceAnchorIds: uniq([...evidenceAnchorIds, ...draft.evidenceAnchorIds]).slice(0, 10),
        procedureJson: attachSkillStepPolicySources(
          stripSkillStepEvidenceIds(draft.procedureJson),
          existingSkill?.memory,
          policy.id
        )
      };
      const previousRaw = existingSkill?.memory.properties.internal_info.skill;
      let etaFields: Record<string, unknown> = {};
      if (existingSkill && !contentChanged && existingSkill.memory.memoryValue === verifiedDraft.invocationGuide && isRecord(previousRaw)
        && readSkillEtaContributions(previousRaw.eta_contributions)) {
        // Older skills can have recorded future contributions without a crystallization baseline.
        // Validate optional metadata, but do not require a baseline to preserve the same body.
        readSkillPolicyBaseline(previousRaw.eta_policy_baseline);
        readSkillPolicyObservations(previousRaw.eta_policy_observations);
        etaFields = { eta_contributions: previousRaw.eta_contributions, eta_policy_baseline: previousRaw.eta_policy_baseline,
          eta_policy_observations: previousRaw.eta_policy_observations };
        verifiedDraft = { ...verifiedDraft, eta: existingSkill.eta, trialsAttempted: existingSkill.trialsAttempted,
          trialsPassed: existingSkill.trialsPassed, successRate: existingSkill.successRate, betaPosterior: existingSkill.betaPosterior };
      } else if ((!existingSkill || contentChanged) && verifiedDraft.trialsAttempted === 0) {
        const rawPolicy = policyMemory.properties.internal_info.policy;
        const contributions = readPolicyContributions(isRecord(rawPolicy) ? rawPolicy.gain_contributions : undefined);
        if (contributions) {
          const seeded = seedPolicySkillEta({ bodyRevision: `policy:${revisionInputHash(verifiedDraft.invocationGuide)}`,
            policyId: policy.id, policyRevision: l2ContentRevision(policyMemory), policy: contributions,
            gain: policy.gain, support: policy.support, eta: verifiedDraft.eta,
            minEta: this.deps.config.algorithm.skill.minEtaForRetrieval, minSupport: this.deps.config.algorithm.skill.minSupport });
          if (seeded) etaFields = { eta_contributions: seeded.contributions, eta_policy_baseline: seeded.baseline };
        }
      }
      const policyContentHashes = {
        ...storedSkillPolicyContentHashes(existingSkill?.memory),
        [policy.id]: skillPolicyContentHash(policy)
      };
      const skill = this.deps.buildMemory({
        id: existingSkill?.id,
        userId,
        conversationId: policyMemory.conversationId,
        sessionId: policyMemory.sessionId ?? job.sessionId,
        agentId: policyMemory.agentId,
        appId: policyMemory.appId,
        projectId: projectIdFromMemory(policyMemory),
        profileId: profileIdFromMemory(policyMemory),
        layer: "Skill",
        kind: "skill",
        lifecycleStatus: verifiedDraft.status,
        memoryType: "SkillMemory",
        key: existingSkill?.memory.memoryKey ?? stableSkillKey(verifiedDraft, policyMemory),
        value: verifiedDraft.invocationGuide,
        tags: verifiedDraft.tags,
        info: {
          ...draft.presentation, title: draft.title,
          name: verifiedDraft.name,
          eta: verifiedDraft.eta,
          status: verifiedDraft.status,
          source_memory_ids: verifiedDraft.sourcePolicyIds
        },
        internal: {
          source: "worker.skill_crystallization.v7",
          contentLanguage: draft.contentLanguage, displaySchemaVersion: 1,
          plugin_algorithm: "skill.crystallization.v7",
          read_only: false,
          generated_by_memory_base: true,
          source_memory_ids: verifiedDraft.sourcePolicyIds,
          source_policy_ids: verifiedDraft.sourcePolicyIds,
          source_world_model_ids: verifiedDraft.sourceWorldModelIds,
          evidence_anchor_ids: verifiedDraft.evidenceAnchorIds,
          name: verifiedDraft.name,
          invocation_guide: verifiedDraft.invocationGuide,
          procedure_json: verifiedDraft.procedureJson,
          eta: verifiedDraft.eta,
          support: verifiedDraft.support,
          gain: verifiedDraft.gain,
          policy_content_hash: skillPolicyContentHash(policy),
          policy_content_hashes: policyContentHashes,
          skill: {
            ...etaFields,
            ...(contentChanged ? { content_revised_at: at } : existingSkill && isRecord(existingSkill.memory.properties.internal_info.skill)
              ? { content_revised_at: existingSkill.memory.properties.internal_info.skill.content_revised_at } : {}),
            name: verifiedDraft.name,
            eta: verifiedDraft.eta,
            status: verifiedDraft.status,
            support: verifiedDraft.support,
            gain: verifiedDraft.gain,
            policy_content_hash: skillPolicyContentHash(policy),
            policy_content_hashes: policyContentHashes,
            source_policy_ids: verifiedDraft.sourcePolicyIds,
            source_world_model_ids: verifiedDraft.sourceWorldModelIds,
            evidence_anchor_ids: verifiedDraft.evidenceAnchorIds,
            invocation_guide: verifiedDraft.invocationGuide,
            procedure_json: verifiedDraft.procedureJson,
            trials_attempted: verifiedDraft.trialsAttempted,
            trials_passed: verifiedDraft.trialsPassed,
            success_rate: verifiedDraft.successRate,
            beta_posterior: verifiedDraft.betaPosterior,
            vec: verifiedDraft.vec,
            verification: verdict
          }
        },
        createdAt: at
      });
      const upsert = this.deps.repos.transaction(() => {
        const current = this.deps.repos.memories.get(policy.id);
        const meta = current ? policyMetaFromMemory(current) : null;
        if (!current || current.version !== policyMemory.version || current.deletedAt || !["activated", "resolving"].includes(current.status)
          || !meta || !policyIsEligibleForDownstream(meta) || skillPolicyContentHash(meta) !== skillPolicyContentHash(policy)) {
          throw new Error("skill source changed during generation; retry current policy");
        }
        for (const [id, version] of dependencyVersions) {
          if ((this.deps.repos.memories.get(id)?.version ?? null) !== version) {
            throw new Error("skill dependency changed during generation; retry current sources");
          }
        }
        for (const [id, version] of evidenceVersions) {
          const trace = this.deps.repos.memories.get(id);
          if (!trace || trace.deletedAt || trace.version !== version || !["activated", "resolving"].includes(trace.status)) {
            throw new Error("skill evidence changed during generation; retry current evidence");
          }
        }
        const result = existingSkill
          ? { memory: this.deps.repos.memories.updateIfVersion({ ...skill, createdAt: existingSkill.memory.createdAt,
                version: existingSkill.memory.version }, existingSkill.memory.version),
              created: false, previous: consolidation.original ?? existingSkill.memory }
          : this.deps.upsertEvolutionMemory(skill);
        if (consolidation.aliases) this.commitSkillMergeAliases(result.memory, consolidation.aliases, at);
        this.markSkillCrystallizationRun(policy, at, result.memory.id);
        const persistedSkill = skillMetaFromMemory(result.memory);
        // The next run sees the persisted skill as its rebuild target, so record that context.
        this.writeSkillCrystallizationVerified(
          policy.id,
          persistedSkill
            ? this.skillGenerationContext(policy, evidenceTraces, counterExamples, persistedSkill)
            : generation,
          at
        );
        for (const episodeId of uniq(evidenceTraces.map((trace) => trace.episodeId).filter((id): id is string => Boolean(id)))) {
          this.deps.repos.runtime.appendEpisodeDerivedMemory(episodeId, "Skill", result.memory.id, at);
        }
        this.deps.repos.runtime.appendChange({
          memoryId: result.memory.id,
          namespaceId: this.deps.namespaceIdFromMemory(result.memory),
          kind: kindFromMemory(result.memory),
          op: result.created ? "created" : "updated",
          entityId: result.memory.id,
          userId,
          changeType: result.created ? "create" : "update",
          before: result.previous,
          after: result.memory,
          source: "worker.skill_crystallization.v7",
          createdAt: at
        });
        return result;
      });
      recordApiLog(this.deps.repos.runtime,
        upsert.created ? "skill_generate" : "skill_evolve",
        {
          phase: "done",
          skillId: upsert.memory.id,
          policyId: policy.id,
          outputLanguage: generation.outputLanguage,
          promptVersion: generation.prompt.version,
          inputFingerprint: generation.inputFingerprint
        },
        {
          skillId: upsert.memory.id,
          kind: upsert.created ? "skill.crystallized" : "skill.rebuilt",
          name: verifiedDraft.name,
          status: verifiedDraft.status,
          eta: verifiedDraft.eta,
          sourcePolicyIds: verifiedDraft.sourcePolicyIds,
          verdict,
          outputLanguage: generation.outputLanguage,
          promptVersion: generation.prompt.version,
          inputFingerprint: generation.inputFingerprint
        },
        elapsedApiLogMs(startedAt),
        true,
        nowIso()
      );
      if (this.deps.config.algorithm.capture.embedAfterCapture) {
        this.deps.enqueueJob({
          jobType: "embedding",
          userId,
          sessionId: policyMemory.sessionId ?? job.sessionId,
          episodeId: job.episodeId,
          targetMemoryId: upsert.memory.id,
          payload: { reason: "skill.upserted" },
          createdAt: at
        });
      }
    }
  }

  findExistingSkillForPolicy(
    this: SkillPipeline,
    policy: PolicyMeta
  ): NonNullable<ReturnType<typeof skillMetaFromMemory>> | null {
    const candidates = this.mutableSkillsForPolicy(policy);
    const direct = candidates
      .filter((skill) => skill.sourcePolicyIds.includes(policy.id))
      .sort(compareSkillMergeTargets)[0];
    return direct ?? candidates
      .filter((skill) => skillPolicyCompatibility(skill, policy) >= 0.8)
      .sort(compareSkillMergeTargets)[0] ?? null;
  }

  private mutableSkillsForPolicy(policy: PolicyMeta): SkillMeta[] {
    return this.deps.repos.memories
      .list({ memoryLayer: "Skill" }, 1000)
      .map(skillMetaFromMemory)
      .filter((skill): skill is SkillMeta => Boolean(
        skill &&
        skill.status !== "archived" &&
        !isReadOnlySkillMemory(skill.memory)
      ));
  }

  private hasUnresolvedPolicyRevision(skill: SkillMeta): boolean {
    const data = skill.memory.properties.internal_info.skill;
    const pending = isRecord(data) ? data.pending_policy_revisions : undefined;
    if (!isRecord(pending)) return false;
    const hashes = storedSkillPolicyContentHashes(skill.memory);
    return Object.entries(pending).some(([id, revision]) => {
      const row = this.deps.repos.memories.get(id);
      const policy = row ? policyMetaFromMemory(row) : null;
      // Successful repair keeps the marker until ordinary crystallization, but
      // records the exact source hash. Mere L2 reactivation cannot clear it.
      return !row || row.deletedAt || row.userId !== skill.memory.userId || row.status !== "activated"
        || !policy || !policyIsEligibleForDownstream(policy)
        || revision !== l2ContentRevision(row) || hashes[id] !== skillPolicyContentHash(policy);
    });
  }

  private consolidateCompatibleSkillsForPolicy(
    this: SkillPipeline,
    policy: PolicyMeta,
    at: string,
    targetSkillId?: string,
    allowTargetMerge = true
  ): { blocked: true } | { blocked: false; skill: SkillMeta | null; aliases?: SkillMeta[]; original?: MemoryRow } {
    const mutableSkills = this.mutableSkillsForPolicy(policy);
    const target = targetSkillId
      ? mutableSkills.find((skill) => skill.id === targetSkillId)
      : undefined;
    if (target && !allowTargetMerge) {
      return this.hasUnresolvedPolicyRevision(target) ? { blocked: true } : { blocked: false, skill: target };
    }
    const compatible = mutableSkills
      .filter((skill) => skillPolicyCompatibility(skill, policy) >= 0.8)
      .sort(compareSkillMergeTargets);
    const seed = target ?? compatible[0];
    const mergeable = seed
      ? mutableSkills.filter((skill) =>
          skill.id !== seed.id &&
          skillPolicyCompatibility(skill, policy) >= 0.8 &&
          skillsAreCompatibleForMerge(seed, skill)
        )
      : [];
    const candidates = seed ? [seed, ...mergeable].sort(compareSkillMergeTargets) : [];
    // Check every participant BEFORE saving a canonical or archiving an alias.
    // Returning a distinct blocked result also prevents creating a new Skill.
    if (candidates.some(skill => this.hasUnresolvedPolicyRevision(skill))) return { blocked: true };
    const canonical = candidates[0];
    if (!canonical || candidates.length === 1) return { blocked: false, skill: canonical ?? null };

    const aliases = candidates.slice(1);
    const sourcePolicyIds = uniq(candidates.flatMap((skill) => skill.sourcePolicyIds));
    const sourceWorldModelIds = uniq(candidates.flatMap((skill) => skill.sourceWorldModelIds));
    const evidenceAnchorIds = uniq(candidates.flatMap((skill) => skill.evidenceAnchorIds)).slice(0, 20);
    const procedureJson = mergeCompatibleSkillProcedures(candidates.map((skill) => skill.memory));
    const policyContentHashes = Object.assign(
      {},
      ...candidates.map((skill) => storedSkillPolicyContentHashes(skill.memory))
    ) as Record<string, string>;
    const nextStatus = candidates.some((skill) => skill.status === "active") ? "active" : "candidate";
    const internal = canonical.memory.properties.internal_info;
    const internalSkill = isRecord(internal.skill) ? internal.skill : {};
    const saved: MemoryRow = {
      ...canonical.memory,
      status: nextStatus === "active" ? "activated" : "resolving",
      tags: uniq(candidates.flatMap((skill) => skill.memory.tags)),
      info: {
        ...canonical.memory.info,
        status: nextStatus,
        source_memory_ids: sourcePolicyIds,
        source_policy_ids: sourcePolicyIds
      },
      properties: {
        ...canonical.memory.properties,
        status: nextStatus === "active" ? "activated" : "resolving",
        internal_info: {
          ...internal,
          status: nextStatus,
          source_memory_ids: sourcePolicyIds,
          source_policy_ids: sourcePolicyIds,
          source_world_model_ids: sourceWorldModelIds,
          evidence_anchor_ids: evidenceAnchorIds,
          procedure_json: procedureJson,
          policy_content_hashes: policyContentHashes,
          skill: {
            ...internalSkill,
            status: nextStatus,
            source_policy_ids: sourcePolicyIds,
            source_world_model_ids: sourceWorldModelIds,
            evidence_anchor_ids: evidenceAnchorIds,
            procedure_json: procedureJson,
            policy_content_hashes: policyContentHashes
          }
        }
      },
      updatedAt: at
    };
    return { blocked: false, skill: skillMetaFromMemory(saved), aliases, original: canonical.memory };
  }

  private commitSkillMergeAliases(this: SkillPipeline, saved: MemoryRow, aliases: SkillMeta[], at: string): void {
    for (const alias of aliases) {
      const aliasInternal = alias.memory.properties.internal_info;
      const aliasSkill = isRecord(aliasInternal.skill) ? aliasInternal.skill : {};
      const archived = this.deps.repos.memories.updateIfVersion({
        ...alias.memory,
        status: "archived",
        info: {
          ...alias.memory.info,
          status: "archived",
          merged_into_skill_id: saved.id
        },
        properties: {
          ...alias.memory.properties,
          status: "archived",
          internal_info: {
            ...aliasInternal,
            status: "archived",
            merged_into_skill_id: saved.id,
            skill: {
              ...aliasSkill,
              status: "archived",
              merged_into_skill_id: saved.id
            }
          }
        },
        updatedAt: at
      }, alias.memory.version);
      this.deps.repos.runtime.appendChange({
        memoryId: archived.id,
        namespaceId: this.deps.namespaceIdFromMemory(archived),
        kind: kindFromMemory(archived),
        op: "archived",
        entityId: archived.id,
        userId: archived.userId,
        changeType: "skill_merged_into_canonical",
        before: alias.memory,
        after: archived,
        source: "worker.skill_crystallization.merge.v1",
        createdAt: at
      });
    }
  }

  private skillGenerationContext(
    this: SkillPipeline,
    policy: PolicyMeta,
    evidenceTraces: TraceMeta[],
    counterExamples: TraceMeta[],
    existingSkill?: SkillMeta | null,
    revisionEvidence: TraceMeta[] = []
  ): SkillGenerationContext {
    const languageSamples = [
      policy.title,
      policy.trigger,
      policy.procedure,
      ...[...evidenceTraces, ...revisionEvidence].flatMap((trace) => [trace.userText, trace.agentText, trace.reflection])
    ];
    const steeredLanguage = steeredPromptLanguage(this.deps.config.language, languageSamples);
    const outputLanguage = savedSkillLanguage(existingSkill?.memory) ?? skillOutputLanguageFor(
      this.deps.config.algorithm.skill.outputLanguageMode,
      steeredLanguage
    );
    const rebuild = existingSkill ? skillRebuildPlan(policy, existingSkill, evidenceTraces) : null;
    const prompt: SkillPrompt = rebuild ? SKILL_REBUILD_PROMPT : L2_SKILL_CRYSTALLIZE_PROMPT;
    const traceInput = (trace: TraceMeta) => {
      const episode = skillEvidenceEpisode(this.deps.repos.runtime, trace.episodeId);
      return {
        id: trace.id,
        episodeId: trace.episodeId ?? null,
        capturedAt: formatZonedTime(trace.ts, trace.timeZone),
        episodeOutcome: skillEvidenceEpisodeOutcome(episode),
        episodeRTask: episode?.rTask ?? null,
        user: trace.userText,
        agent: trace.agentText,
        reflection: trace.reflection,
        value: trace.value,
        alpha: trace.alpha,
        tags: [...trace.tags].sort(),
        toolNames: [...extractToolNamesFromTraces([trace])].sort()
      };
    };
    const targetSkillId = existingSkill?.id ?? null;
    // Hash semantic inputs that can change the generated procedure. Deliberately
    // exclude row updatedAt: reward and embedding jobs rewrite rows without
    // necessarily changing anything the model sees.
    const inputFingerprint = revisionInputHash({
      policyHash: skillPolicyContentHash(policy),
      evidence: evidenceTraces.map(traceInput),
      ...(revisionEvidence.length > 0 ? { revisionEvidence: revisionEvidence.map(traceInput) } : {}),
      counterExamples: counterExamples.map(traceInput),
      evidenceTools: [...extractToolNamesFromTraces([...evidenceTraces, ...revisionEvidence])].sort(),
      rebuild: rebuild ? {
        level: rebuild.level,
        snapshot: rebuild.snapshot,
        incrementalEvidence: rebuild.incrementalEvidence.map(traceInput)
      } : null,
      existingSkill: existingSkill ? {
        id: existingSkill.id,
        name: existingSkill.name,
        status: existingSkill.status,
        invocationGuide: existingSkill.invocationGuide,
        procedureJson: skillProcedureJsonFromMemory(existingSkill.memory)
      } : null,
      targetSkillId,
      outputLanguage
    });
    const promptKey = `${prompt.id}.v${prompt.version}/verifier.v${SKILL_VERIFIER_VERSION}`;
    return { outputLanguage, prompt, rebuild, targetSkillId, inputFingerprint, promptKey };
  }

  private readSkillCrystallizationAttempt(
    policyId: string,
    generation: SkillGenerationContext
  ): SkillCrystallizationAttempt | undefined {
    const value = this.deps.repos.runtime.getKv(
      skillAttemptKey(policyId, generation.targetSkillId)
    )?.value;
    if (!isRecord(value)) return undefined;
    const fingerprint = typeof value.fingerprint === "string" ? value.fingerprint : "";
    const promptKey = typeof value.promptKey === "string" ? value.promptKey : "";
    const status = value.status;
    const failureCount = typeof value.failureCount === "number" ? value.failureCount : 0;
    const lastAttemptAt = typeof value.lastAttemptAt === "string" ? value.lastAttemptAt : "";
    if (
      !fingerprint ||
      !promptKey ||
      !lastAttemptAt ||
      (status !== "verified" && status !== "rejected" && status !== "transient_failed")
    ) return undefined;
    const failureKind = value.failureKind;
    return {
      fingerprint,
      promptKey,
      status,
      failureCount: Math.max(0, Math.floor(failureCount)),
      lastAttemptAt,
      ...(failureKind === "verification" || failureKind === "llm_invalid" ||
        failureKind === "llm_refusal" || failureKind === "llm_transport"
        ? { failureKind }
        : {}),
      ...(typeof value.nextEligibleAt === "string" ? { nextEligibleAt: value.nextEligibleAt } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {})
    };
  }

  private writeSkillCrystallizationFailure(
    policyId: string,
    generation: SkillGenerationContext,
    failureKind: SkillFailureKind,
    reason: string,
    at: string
  ): void {
    const previous = this.readSkillCrystallizationAttempt(policyId, generation);
    const failureCount = previous?.fingerprint === generation.inputFingerprint &&
      previous.promptKey === generation.promptKey
      ? previous.failureCount + 1
      : 1;
    const status: SkillAttemptStatus = failureKind === "llm_transport" ? "transient_failed" : "rejected";
    const delayMs = status === "transient_failed"
      ? [5 * 60_000, 15 * 60_000, 60 * 60_000][Math.min(failureCount - 1, 2)]
      : failureCount >= 3
        ? undefined
        : [60 * 60_000, 6 * 60 * 60_000][failureCount - 1];
    const attemptedAt = Date.parse(at);
    const nextEligibleAt = delayMs !== undefined && Number.isFinite(attemptedAt)
      ? new Date(attemptedAt + delayMs).toISOString()
      : undefined;
    this.deps.repos.runtime.setKv(skillAttemptKey(policyId, generation.targetSkillId), {
      fingerprint: generation.inputFingerprint,
      promptKey: generation.promptKey,
      status,
      failureKind,
      failureCount,
      lastAttemptAt: at,
      ...(nextEligibleAt ? { nextEligibleAt } : {}),
      reason
    } satisfies SkillCrystallizationAttempt, at);
  }

/** Record the current prompt/verifier version for an already verified Skill without regenerating it. */
  private rebaseSkillCrystallizationAttempt(
    policyId: string,
    attempt: SkillCrystallizationAttempt | undefined,
    generation: SkillGenerationContext,
    at: string
  ): void {
    if (!attempt) {
      this.writeSkillCrystallizationVerified(policyId, generation, at);
      return;
    }
    this.deps.repos.runtime.setKv(skillAttemptKey(policyId, generation.targetSkillId), {
      ...attempt,
      fingerprint: generation.inputFingerprint,
      promptKey: generation.promptKey
    } satisfies SkillCrystallizationAttempt, at);
  }

  private writeSkillCrystallizationVerified(policyId: string, generation: SkillGenerationContext, at: string): void {
    this.deps.repos.runtime.setKv(skillAttemptKey(policyId, generation.targetSkillId), {
      fingerprint: generation.inputFingerprint,
      promptKey: generation.promptKey,
      status: "verified",
      failureCount: 0,
      lastAttemptAt: at
    } satisfies SkillCrystallizationAttempt, at);
  }

  private recordSkillCrystallizationFailure(
    startedAt: number,
    policy: PolicyMeta,
    existingSkill: SkillMeta | null | undefined,
    generation: SkillGenerationContext,
    failureKind: SkillFailureKind,
    reason: string,
    verdict?: ReturnType<typeof verifySkillDraft>
  ): void {
    recordApiLog(this.deps.repos.runtime,
      existingSkill ? "skill_evolve" : "skill_generate",
      {
        phase: "failed",
        policyId: policy.id,
        ...(existingSkill ? { skillId: existingSkill.id } : {}),
        failureKind,
        reason,
        outputLanguage: generation.outputLanguage,
        promptVersion: generation.prompt.version,
        inputFingerprint: generation.inputFingerprint
      },
      {
        kind: "skill.crystallize.failed",
        policyId: policy.id,
        ...(existingSkill ? { skillId: existingSkill.id } : {}),
        failureKind,
        reason,
        ...(verdict ? { verdict } : {}),
        outputLanguage: generation.outputLanguage,
        promptVersion: generation.prompt.version,
        inputFingerprint: generation.inputFingerprint
      },
      elapsedApiLogMs(startedAt),
      false,
      nowIso()
    );
  }

  private isSkillCrystallizationInCooldown(policy: PolicyMeta, at: string, skillId?: string): boolean {
    const cooldownMs = this.deps.config.algorithm.skill.cooldownMs;
    if (cooldownMs <= 0) return false;
    const lastRunAt = this.skillCrystallizationRuns.get(this.skillCrystallizationCooldownKey(policy, skillId));
    if (!lastRunAt) return false;
    const now = Date.parse(at);
    if (!Number.isFinite(now)) return false;
    return now - lastRunAt < cooldownMs;
  }

  private markSkillCrystallizationRun(policy: PolicyMeta, at: string, skillId?: string): void {
    if (this.deps.config.algorithm.skill.cooldownMs <= 0) return;
    const now = Date.parse(at);
    if (!Number.isFinite(now)) return;
    this.skillCrystallizationRuns.set(this.skillCrystallizationCooldownKey(policy, skillId), now);
  }

  private skillCrystallizationCooldownKey(policy: PolicyMeta, skillId?: string): string {
    return `${policy.id}:${l2ContentRevision(policy.memory)}:${skillId ?? "new"}`;
  }

  private gatherSkillEvidence(this: SkillPipeline, policy: PolicyMeta): TraceMeta[] {
    const byId = new Map<string, TraceMeta>();
    const episodeIds = new Set(policy.sourceEpisodeIds);
    const failureEpisodeIds = new Set(
      policy.sourceEpisodeIds.filter((episodeId) => this.isFailureEpisodeForSkillEvidence(episodeId))
    );
    if (episodeIds.size > 0 && l2ContentRevision(policy.memory) === 1) {
      const candidates = this.deps.repos.memories
        .list({ memoryLayer: "L1", status: "activated" }, 1000)
        .map((memory) => this.deps.traceMeta(memory))
        .filter((trace): trace is TraceMeta =>
          Boolean(trace?.episodeId &&
            episodeIds.has(trace.episodeId) &&
            !failureEpisodeIds.has(trace.episodeId))
        );
      for (const trace of candidates) byId.set(trace.id, trace);
    }
    for (const memory of this.deps.repos.memories.getMany(policy.sourceTraceIds)) {
      const trace = this.deps.traceMeta(memory);
      if (trace && (!trace.episodeId || !failureEpisodeIds.has(trace.episodeId))) byId.set(trace.id, trace);
    }
    const traces = Array.from(byId.values())
      .filter((trace) =>
        trace.userText !== "[REDACTED]" &&
        trace.agentText !== "[REDACTED]" &&
        trace.value > this.deps.config.algorithm.skill.outcomeRTaskFailureThreshold
      )
      .sort((a, b) => {
        const scoreA = this.skillEvidenceScore(a, policy);
        const scoreB = this.skillEvidenceScore(b, policy);
        if (scoreB !== scoreA) return scoreB - scoreA;
        return b.ts - a.ts;
      })
      .slice(0, Math.max(1, this.deps.config.algorithm.skill.evidenceLimit));
    return traces.map((trace) => this.capSkillEvidenceTrace(trace));
  }

  private isFailureEpisodeForSkillEvidence(episodeId: string): boolean {
    const episode = this.deps.repos.runtime.getEpisode(episodeId);
    if (!episode) return false;
    if (typeof episode.rTask === "number") {
      return episode.rTask <= this.deps.config.algorithm.skill.outcomeRTaskFailureThreshold;
    }
    return episode.rewardDetail.skipped === true;
  }

  private gatherSkillCounterExamples(this: SkillPipeline, policy: PolicyMeta): TraceMeta[] {
    if (policy.sourceEpisodeIds.length === 0) return [];
    const episodeIds = new Set(policy.sourceEpisodeIds);
    return this.deps.repos.memories
      .list({ memoryLayer: "L1", status: "activated" }, 1000)
      .map((memory) => this.deps.traceMeta(memory))
      .filter((trace): trace is TraceMeta =>
        Boolean(trace?.episodeId &&
          episodeIds.has(trace.episodeId) &&
          Number.isFinite(trace.value) &&
          trace.value < 0 &&
          trace.userText !== "[REDACTED]" &&
          trace.agentText !== "[REDACTED]")
      )
      .sort((a, b) => a.value - b.value || b.ts - a.ts)
      .slice(0, 5)
      .map((trace) => this.capSkillEvidenceTrace(trace));
  }

  private skillEvidenceScore(trace: TraceMeta, policy: PolicyMeta): number {
    const value = Number.isFinite(trace.value) ? trace.value : 0;
    return value + 0.2 * cosine(trace.vecSummary, policy.vec);
  }

  private capSkillEvidenceTrace(trace: TraceMeta): TraceMeta {
    const cap = Math.max(1, this.deps.config.algorithm.skill.traceCharCap);
    const userText = capSkillPromptText(trace.userText, cap);
    const agentText = capSkillPromptText(trace.agentText, cap);
    if (userText === trace.userText && agentText === trace.agentText) {
      return trace;
    }
    return { ...trace, userText, agentText };
  }

  applySkillRewardDriftForPolicy(policy: PolicyMeta, at: string): void {
    this.deps.repos.transaction(() => this.applySkillRewardDriftForPolicyInTransaction(policy, at));
  }

  private applySkillRewardDriftForPolicyInTransaction(policy: PolicyMeta, at: string): void {
    const skills = this.deps.repos.memories
      .list({ memoryLayer: "Skill" }, 1000)
      .map(skillMetaFromMemory)
      .filter((skill): skill is NonNullable<ReturnType<typeof skillMetaFromMemory>> =>
        Boolean(skill &&
          skill.sourcePolicyIds.includes(policy.id))
      );
    for (const skill of skills) {
      // A user archive must not be undone by stale nested lifecycle metadata.
      if (isReadOnlySkillMemory(skill.memory) || (skill.memory.status === "archived" && skill.status !== "archived")) continue;
      const raw = skill.memory.properties.internal_info.skill;
      if (isRecord(raw) && raw.status === "suspended" && isRecord(raw.pending_policy_revisions)) continue;
      const startedAt = performance.now();
      const baseline = readSkillPolicyBaseline(isRecord(raw) ? raw.eta_policy_baseline : undefined);
      let contributions = readSkillEtaContributions(isRecord(raw) ? raw.eta_contributions : undefined);
      let observations = readSkillPolicyObservations(isRecord(raw) ? raw.eta_policy_observations : undefined);
      if (baseline && !contributions) throw new Error("Recorded skill baseline has no contributions; preserve for review");
      const currentStats = { eta: skill.eta, attempts: skill.trialsAttempted, passes: skill.trialsPassed };
      if (!contributions) {
        const revisedAt = isRecord(raw) && typeof raw.content_revised_at === "string" ? raw.content_revised_at : undefined;
        const settled = this.deps.repos.runtime.listSkillTrials({ skillMemoryId: skill.id, limit: Number.MAX_SAFE_INTEGER })
          .filter(trial => (!revisedAt || trial.createdAt > revisedAt) && trial.outcome !== "unknown")
          .map(trial => ({ id: trial.id, outcome: trial.outcome === "success" ? "success" as const : "failure" as const }));
        contributions = initialSkillEtaContributions(skillEtaBodyRevision(skill.memory), currentStats, settled);
      }
      const rawPolicy = policy.memory.properties.internal_info.policy;
      const policySource = readPolicyContributions(isRecord(rawPolicy) ? rawPolicy.gain_contributions : undefined);
      let eta: number;
      if (policySource) {
        const source = policySource;
        const input = { state: contributions, bodyRevision: skillEtaBodyRevision(skill.memory),
          policyId: policy.id, policyRevision: l2ContentRevision(policy.memory), policy: source,
          current: { eta: skill.eta, attempts: skill.trialsAttempted, passes: skill.trialsPassed } };
        if (baseline?.policyId === policy.id) contributions = revisePolicySkillEta({ ...input, baseline });
        else {
          const observed = reviseObservedPolicySkillEta({ ...input,
            observation: Object.hasOwn(observations, policy.id) ? observations[policy.id] : undefined });
          contributions = observed.state;
          observations = { ...observations, [policy.id]: observed.observation };
        }
        eta = contributions.last.eta;
      } else {
        if (baseline) throw new Error("Recorded skill source contributions missing; preserve for review");
        // Preserve the opaque past; record this known future notification once and replace it on revision.
        contributions = reviseSkillEtaSource(contributions, skillEtaBodyRevision(skill.memory),
          JSON.stringify([policy.id, l2ContentRevision(policy.memory), "observed_aggregate"]), policy.gain, currentStats);
        eta = contributions.last.eta;
      }
      const status = skillStatusAfterRewardDrift({
        currentStatus: skill.status,
        eta,
        archiveEta: this.deps.config.algorithm.skill.archiveEta
      });
      const contributionsChanged = contributions && isRecord(raw) && JSON.stringify(contributions) !== JSON.stringify(raw.eta_contributions);
      const observationsChanged = JSON.stringify(observations) !== JSON.stringify(isRecord(raw) ? raw.eta_policy_observations ?? {} : {});
      if (eta === skill.eta && status === skill.status && !contributionsChanged && !observationsChanged) continue;
      const previous = skill.memory;
      const next = updateSkillStats(skill.memory, {
        trialsAttempted: skill.trialsAttempted,
        trialsPassed: skill.trialsPassed,
        eta,
        status,
        updatedAt: at
      });
      if (contributions) next.properties.internal_info.skill = {
        ...(isRecord(next.properties.internal_info.skill) ? next.properties.internal_info.skill : {}), eta_contributions: contributions,
        ...(Object.keys(observations).length ? { eta_policy_observations: observations } : {}) };
      const saved = this.deps.repos.memories.updateIfVersion(next, skill.memory.version);
      this.deps.repos.runtime.appendChange({
        memoryId: saved.id,
        namespaceId: this.deps.namespaceIdFromMemory(saved),
        kind: "skill",
        op: "updated",
        entityId: saved.id,
        userId: saved.userId,
        changeType: "skill_reward_drift",
        before: previous,
        after: saved,
        source: "worker.skill_lifecycle.v7",
        createdAt: at
      });
      recordApiLog(this.deps.repos.runtime,
        "skill_evolve",
        { phase: "done", skillId: saved.id, policyId: policy.id, reason: "reward_drift" },
        {
          skillId: saved.id,
          kind: status !== skill.status ? "skill.status.changed" : "skill.eta.updated",
          name: saved.memoryKey ?? saved.id,
          status,
          eta,
          reason: "reward drift"
        },
        elapsedApiLogMs(startedAt),
        true,
        nowIso()
      );
    }
  }

  private async enhanceSkillDraft(
    this: SkillPipeline,
    policy: PolicyMeta,
    fallback: SkillDraft,
    evidenceTraces: TraceMeta[],
    counterExamples: TraceMeta[],
    existingSkill: SkillMeta | null | undefined,
    revisionEvidence: TraceMeta[] = [],
    generation?: SkillGenerationContext
  ): Promise<SkillEnhancementResult> {
    if (!this.deps.config.algorithm.skill.useLlm) {
      return { ok: false, reason: "llm_disabled", llmCalled: false };
    }
    if (!this.deps.skillLlm.isConfigured()) {
      return { ok: false, reason: "llm-failed: configured skill model unavailable", llmCalled: false };
    }
    try {
      const evidenceTools = Array.from(extractToolNamesFromTraces([...evidenceTraces, ...revisionEvidence]));
      const existingSkillNames = this.deps.repos.memories
        .list({ memoryLayer: "Skill", status: ["activated", "resolving"] }, 1000)
        .map(skillMetaFromMemory)
        .filter((skill): skill is NonNullable<ReturnType<typeof skillMetaFromMemory>> => Boolean(skill))
        .map((skill) => skill.name);
      const { outputLanguage, prompt, rebuild } = generation ??
        this.skillGenerationContext(policy, evidenceTraces, counterExamples, existingSkill, revisionEvidence);
      const replacesPolicySteps = Boolean(existingSkill?.sourcePolicyIds.includes(policy.id)
        && l2ContentRevision(policy.memory) > 1
        && storedSkillPolicyContentHash(existingSkill.memory, policy.id) !== skillPolicyContentHash(policy));
      const result = await this.deps.skillLlm.completeJson<{
        skip?: unknown;
        name?: unknown;
        retrieval_blurb?: unknown;
        retrievalBlurb?: unknown;
        trigger_context?: unknown;
        triggerContext?: unknown;
        displayTitle?: unknown;
        display_title?: unknown;
        summary?: unknown;
        parameters?: unknown;
        preconditions?: unknown;
        steps?: unknown;
        examples?: unknown;
        decisionGuidance?: unknown;
        decision_guidance?: unknown;
        tools?: unknown;
        procedureJson?: unknown;
        tags?: unknown;
        changed_sections?: unknown;
        changedSections?: unknown;
      }>([
        {
          role: "system",
          content: prompt.system
        },
        {
          role: "system",
          content: [languageSteeringLine(outputLanguage),contentInstruction,displayInstruction].join("\n")
        },
        {
          role: "user",
          content: JSON.stringify({
            policy: {
              id: policy.id,
              lesson_type: policy.lessonType ?? null,
              content_revision: isRecord(policy.memory.properties.internal_info.policy) ? policy.memory.properties.internal_info.policy.content_revision ?? 1 : 1,
              title: policy.title,
              trigger: policy.trigger,
              procedure: policy.procedure,
              verification: policy.verification,
              boundary: policy.boundary,
              support: policy.support,
              gain: policy.gain
            },
            ...(revisionEvidence.length ? {
              evidence_role: "historical workflow context; not proof that revised steps succeeded",
              revision_evidence: revisionEvidence.slice(0, this.deps.config.algorithm.skill.evidenceLimit).map((trace) => ({
                id: trace.id, episodeId: trace.episodeId, user: trace.userText, agent: trace.agentText,
                summary: trace.summary, reflection: trace.reflection, value: trace.value,
                role: "grounds the current L2 revision; not a successful execution anchor"
              }))
            } : {}),
            evidence: evidenceTraces.slice(0, this.deps.config.algorithm.skill.evidenceLimit).map((trace) => ({
              id: trace.id,
              episodeId: trace.episodeId,
              captured_at: formatZonedTime(trace.ts, trace.timeZone),
              episode_outcome: skillEvidenceEpisodeOutcome(skillEvidenceEpisode(this.deps.repos.runtime, trace.episodeId)),
              episode_r_task: skillEvidenceEpisode(this.deps.repos.runtime, trace.episodeId)?.rTask ?? null,
              reflection: trace.reflection,
              user: trace.userText,
              agent: trace.agentText,
              value: trace.value,
              alpha: trace.alpha,
              tags: trace.tags
            })),
            ...(counterExamples.length > 0
              ? {
                  counter_examples: counterExamples.slice(0, 5).map((trace) => ({
                    id: trace.id,
                    episodeId: trace.episodeId,
                    captured_at: formatZonedTime(trace.ts, trace.timeZone),
                    reflection: trace.reflection,
                    user: trace.userText,
                    agent: trace.agentText,
                    value: trace.value,
                    tags: trace.tags
                  }))
                }
              : {}),
            ...(policy.decisionGuidance.preference.length > 0 || policy.decisionGuidance.antiPattern.length > 0
              ? {
                  repair_hints: {
                    preference: policy.decisionGuidance.preference,
                    antiPattern: policy.decisionGuidance.antiPattern
                  }
                }
              : {}),
            evidence_tools: evidenceTools,
            naming_space: existingSkillNames,
            output_language: outputLanguage,
            ...(rebuild
              ? {
                  existing_skill_snapshot: rebuild.snapshot,
                  incremental_evidence: rebuild.incrementalEvidence.map((trace) => ({
                    id: trace.id,
                    episodeId: trace.episodeId,
                    captured_at: formatZonedTime(trace.ts, trace.timeZone),
                    user: trace.userText,
                    agent: trace.agentText,
                    reflection: trace.reflection,
                    value: trace.value,
                    tags: trace.tags
                  })),
                  rebuild_level: rebuild.level,
                  replace_policy_steps: replacesPolicySteps,
                  repair_rename_allowed: false
                }
              : {}),
            fallback: {
              name: fallback.name,
              invocationGuide: fallback.invocationGuide,
              procedureJson: fallback.procedureJson,
              tags: fallback.tags
            }
          })
        }
      ], {
        operation: rebuild ? `${prompt.id}.v${prompt.version}` : prompt.id,
        thinkingMode: "enabled",
        temperature: 0.2
      });
      if (result.skip === true) return { ok: false, reason: "insufficient_workflow_evidence", llmCalled: true, failureKind: "llm_invalid" };
      if (detectSkillModelRefusal(result)) {
        return { ok: false, reason: "llm-refusal", llmCalled: true, failureKind: "llm_refusal" };
      }
      const invalidReason = skillCrystallizerInvalidReason(result);
      if (invalidReason) {
        return { ok: false, reason: invalidReason, llmCalled: true, failureKind: "llm_invalid" };
      }
      const llmProcedureJson = coerceSkillProcedureJson(result);
      const procedureJson = rebuild
        ? mergeSkillRebuildProcedureJson(
            skillProcedureJsonFromMemory(existingSkill?.memory),
            llmProcedureJson,
            rebuild.level,
            stringArray(result.changed_sections ?? result.changedSections),
            replacesPolicySteps ? policy.id : undefined
          )
        : llmProcedureJson;
      const skillName = rebuild
        ? existingSkill?.name ?? fallback.name
        : coerceSkillName(result.name, `skill_${policy.id.slice(-6)}`);
      const presentation = validPresentation(result);
      const displayTitle = generatedSkillTitle(outputLanguage,[skillName],
        presentation.displayTitle[outputLanguage.startsWith("zh") ? "zh-CN" : "en-US"],
        result.display_title,result.displayTitle,policy.title,existingSkill?.memory.info.title);
      const invocationGuide = renderSkillInvocationGuide({
        name: skillName,
        displayTitle,
        language: outputLanguage,
        procedureJson,
        policy
      });
      return {
        ok: true,
        llmCalled: true,
        draft: {
          ...fallback,
          presentation, title: displayTitle, contentLanguage: outputLanguage,
          name: skillName,
          invocationGuide,
          procedureJson,
          tags: dedupeCaseInsensitiveStrings([...fallback.tags, ...stringArray(result.tags)])
        }
      };
    } catch (error) {
      if (error instanceof ModelExecutionInterruptedError || isCreditModelError(error)) throw error;
      return {
        ok: false,
        reason: `llm-failed: ${errorMessageFromUnknown(error) ?? "unknown"}`,
        error,
        llmCalled: true,
        failureKind: "llm_transport"
      };
    }
  }
}

function skillAttemptKey(policyId: string, targetSkillId: string | null): string {
  return `skill_crystallization_attempt:${policyId}:${encodeURIComponent(targetSkillId ?? "new")}`;
}

/**
 * A prompt or verifier upgrade rebases an already verified Skill without a
 * model call, so a release does not regenerate every successful policy at
 * once. Rejected attempts are retried because the upgraded verifier may fix
 * the rejection; semantic input changes also earn a new model call.
 */
function skillAttemptSkipReason(
  attempt: SkillCrystallizationAttempt | undefined,
  generation: SkillGenerationContext,
  at: string
): "attempt_verified" | "prompt_upgrade_baseline" | "attempt_exhausted" | "attempt_backoff" | undefined {
  if (!attempt || attempt.fingerprint !== generation.inputFingerprint) return undefined;
  if (attempt.promptKey !== generation.promptKey) {
    return attempt.status === "verified" ? "prompt_upgrade_baseline" : undefined;
  }
  if (attempt.status === "verified") return "attempt_verified";
  if (attempt.status === "rejected" && attempt.failureCount >= 3) return "attempt_exhausted";
  const nextEligibleAt = attempt.nextEligibleAt ? Date.parse(attempt.nextEligibleAt) : Number.NaN;
  const now = Date.parse(at);
  if (Number.isFinite(nextEligibleAt) && Number.isFinite(now) && now < nextEligibleAt) {
    return "attempt_backoff";
  }
  return undefined;
}

function updateSkillStats(memory: MemoryRow, input: {
  trialsAttempted: number;
  trialsPassed: number;
  eta: number;
  status: "candidate" | "active" | "archived";
  updatedAt: string;
}): MemoryRow {
  const internalSkill = isRecord(memory.properties.internal_info.skill)
    ? memory.properties.internal_info.skill
    : {};
  const currentProcedure = isRecord(internalSkill.procedure_json)
    ? internalSkill.procedure_json
    : {};
  const successRate = skillSuccessRate(input.trialsAttempted, input.trialsPassed);
  const betaPosterior = skillBetaPosterior(input.trialsAttempted, input.trialsPassed);
  return {
    ...memory,
    info: {
      ...memory.info,
      eta: input.eta,
      trials_attempted: input.trialsAttempted,
      trials_passed: input.trialsPassed,
      skill_status: input.status
    },
    status: memoryStatusForSkillStatus(input.status),
    properties: {
      ...memory.properties,
      status: memoryStatusForSkillStatus(input.status),
      internal_info: {
        ...memory.properties.internal_info,
        status: input.status,
        eta: input.eta,
        trials_attempted: input.trialsAttempted,
        trials_passed: input.trialsPassed,
        success_rate: successRate,
        beta_posterior: betaPosterior,
        procedure_json: {
          ...currentProcedure,
          reliability: {
            ...(isRecord(currentProcedure.reliability) ? currentProcedure.reliability : {}),
            supportCount: numberOr(internalSkill.support, 0),
            successRate,
            betaPosterior
          }
        },
        skill: {
          ...internalSkill,
          status: input.status,
          eta: input.eta,
          trials_attempted: input.trialsAttempted,
          trials_passed: input.trialsPassed,
          success_rate: successRate,
          beta_posterior: betaPosterior,
          procedure_json: {
            ...currentProcedure,
            reliability: {
              ...(isRecord(currentProcedure.reliability) ? currentProcedure.reliability : {}),
              supportCount: numberOr(internalSkill.support, 0),
              successRate,
              betaPosterior
            }
          }
        }
      }
    },
    updatedAt: input.updatedAt
  };
}

function memoryStatusForSkillStatus(status: "candidate" | "active" | "archived"): "activated" | "resolving" | "archived" {
  return memoryStatusForLifecycleStatus(status);
}

function memoryStatusForLifecycleStatus(status: "candidate" | "active" | "archived"): "activated" | "resolving" | "archived" {
  if (status === "archived") return "archived";
  return status === "candidate" ? "resolving" : "activated";
}

function capSkillPromptText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

function uniq<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function filterRecordByKeys(
  value: Record<string, unknown>,
  keys: ReadonlySet<string>
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.has(key)));
}

function coerceSkillProcedureJson(result: Record<string, unknown>): Record<string, unknown> {
  const steps = coerceSkillSteps(result.steps);
  const preconditions = skillMarkdownArray(result.preconditions);
  const parameters = coerceSkillParameters(result.parameters);
  const examples = coerceSkillExamples(result.examples);
  const tags = skillTextArray(result.tags);
  const tools = skillTextArray(result.tools);
  return {
    retrievalBlurb: skillText(result.retrieval_blurb ?? result.retrievalBlurb),
    triggerContext: skillText(result.trigger_context ?? result.triggerContext),
    summary: skillText(result.summary),
    parameters,
    preconditions,
    steps,
    examples,
    decisionGuidance: coerceSkillDecisionGuidance(
      result.decisionGuidance ??
        result.decision_guidance
    ),
    tags: dedupeCaseInsensitiveStrings(tags),
    tools: dedupeCaseInsensitiveStrings(tools)
  };
}

function skillEvidenceEpisode(
  runtime: Pick<Repositories["runtime"], "getEpisode">,
  episodeId: string | undefined
): EpisodeRecord | undefined {
  return episodeId ? runtime.getEpisode(episodeId) : undefined;
}

function skillEvidenceEpisodeOutcome(episode: EpisodeRecord | undefined): "success" | "failure" | "unknown" {
  const rTask = typeof episode?.rTask === "number" ? episode.rTask : undefined;
  if (rTask === undefined) return "unknown";
  if (rTask >= 0.5) return "success";
  if (rTask <= -0.15) return "failure";
  return "unknown";
}

function skillRebuildPlan(
  policy: PolicyMeta,
  existingSkill: NonNullable<ReturnType<typeof skillMetaFromMemory>>,
  evidenceTraces: TraceMeta[]
): {
  level: SkillRebuildLevel;
  policyHash: string;
  incrementalEvidence: TraceMeta[];
  snapshot: Record<string, unknown>;
} {
  const policyHash = skillPolicyContentHash(policy);
  const previousPolicyHash = storedSkillPolicyContentHash(existingSkill.memory, policy.id);
  const incrementalEvidence = evidenceTraces.filter((trace) => !existingSkill.evidenceAnchorIds.includes(trace.id));
  const level: SkillRebuildLevel = previousPolicyHash !== policyHash
    ? "L2"
    : incrementalEvidence.length === 0
    ? "L0"
    : incrementalEvidence.length >= 2
    ? "L2"
    : "L1";
  const procedure = skillProcedureJsonFromMemory(existingSkill.memory);
  return {
    level,
    policyHash,
    incrementalEvidence,
    snapshot: {
      name: existingSkill.name,
      retrieval_blurb: procedure.retrievalBlurb,
      trigger_context: procedure.triggerContext,
      summary: procedure.summary,
      step_titles: skillStepsFromProcedure(procedure).map((step) => step.title),
      steps: procedure.steps,
      preconditions: procedure.preconditions,
      decision_guidance: procedure.decisionGuidance ?? { preference: [], antiPattern: [] },
      policy_content_hash: previousPolicyHash
    }
  };
}

function skillPolicyContentHash(policy: PolicyMeta): string {
  return revisionInputHash({
    lessonType: policy.lessonType ?? null,
    contentRevision: isRecord(policy.memory.properties.internal_info.policy) ? policy.memory.properties.internal_info.policy.content_revision ?? 1 : 1,
    title: policy.title,
    trigger: policy.trigger,
    procedure: policy.procedure,
    verification: policy.verification,
    boundary: policy.boundary,
    decisionGuidance: policy.decisionGuidance
  });
}

function storedSkillPolicyContentHash(memory: MemoryRow, policyId?: string): string | null {
  const internal = memory.properties.internal_info;
  const skill = isRecord(internal.skill) ? internal.skill : {};
  const hashes = isRecord(skill.policy_content_hashes)
    ? skill.policy_content_hashes
    : isRecord(internal.policy_content_hashes)
      ? internal.policy_content_hashes
      : {};
  if (policyId && typeof hashes[policyId] === "string") return hashes[policyId];
  const value = skill.policy_content_hash ?? internal.policy_content_hash;
  return typeof value === "string" && value ? value : null;
}

function storedSkillPolicyContentHashes(memory: MemoryRow | undefined): Record<string, string> {
  if (!memory) return {};
  const internal = memory.properties.internal_info;
  const skill = isRecord(internal.skill) ? internal.skill : {};
  const raw = isRecord(skill.policy_content_hashes)
    ? skill.policy_content_hashes
    : isRecord(internal.policy_content_hashes)
      ? internal.policy_content_hashes
      : {};
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}

function skillProcedureJsonFromMemory(memory: MemoryRow | undefined): Record<string, unknown> {
  if (!memory) return {};
  const internal = memory.properties.internal_info;
  const skill = isRecord(internal.skill) ? internal.skill : {};
  const fromSkill = skill.procedure_json;
  if (isRecord(fromSkill)) return fromSkill;
  const fromInternal = internal.procedure_json;
  return isRecord(fromInternal) ? fromInternal : {};
}

function mergeSkillRebuildProcedureJson(
  existing: Record<string, unknown>,
  draft: Record<string, unknown>,
  level: SkillRebuildLevel,
  changedSections: string[],
  revisedPolicyId?: string
): Record<string, unknown> {
  if (Object.keys(existing).length === 0) {
    return draft;
  }
  if (revisedPolicyId) {
    // A semantic revision replaces its old steps even when the model changes their
    // titles. Only explicitly unrelated policy steps survive an omitted step.
    const independentSteps = Array.isArray(existing.steps) ? existing.steps.filter((step) => {
      if (!isRecord(step)) return false;
      const sources = stringArray(step.supportingPolicyIds ?? step.supporting_policy_ids);
      return sources.length > 0 && !sources.includes(revisedPolicyId);
    }) : [];
    return { ...draft, steps: mergeSkillSteps(independentSteps, draft.steps) };
  }
  const allowed = skillRebuildAllowedSections(level, changedSections);
  const mergeField = (field: string): unknown =>
    allowed.has(field) ? draft[field] ?? existing[field] : existing[field] ?? draft[field];
  return {
    retrievalBlurb: mergeField("retrievalBlurb"),
    triggerContext: mergeField("triggerContext"),
    summary: mergeField("summary"),
    parameters: mergeField("parameters"),
    preconditions: mergeField("preconditions"),
    steps: allowed.has("steps")
      ? mergeSkillSteps(existing.steps, draft.steps)
      : existing.steps ?? draft.steps,
    examples: mergeField("examples"),
    decisionGuidance: mergeField("decisionGuidance"),
    tags: mergeField("tags"),
    tools: mergeField("tools")
  };
}

function mergeCompatibleSkillProcedures(memories: MemoryRow[]): Record<string, unknown> {
  const [first, ...rest] = memories;
  if (!first) return {};
  let merged = procedureWithPolicySources(first);
  for (const memory of rest) {
    const next = procedureWithPolicySources(memory);
    merged = {
      ...next,
      ...merged,
      steps: mergeCompatibleSkillSteps(merged.steps, next.steps)
    };
  }
  return merged;
}

function procedureWithPolicySources(memory: MemoryRow): Record<string, unknown> {
  const procedure = skillProcedureJsonFromMemory(memory);
  const policyIds = skillMetaFromMemory(memory)?.sourcePolicyIds ?? [];
  const steps = Array.isArray(procedure.steps) ? procedure.steps.filter(isRecord) : [];
  return {
    ...procedure,
    steps: steps.map((step) => ({
      ...step,
      supportingPolicyIds: uniq([
        ...stringArray(step.supportingPolicyIds ?? step.supporting_policy_ids),
        ...(stringArray(step.supportingPolicyIds ?? step.supporting_policy_ids).length === 0 ? policyIds : [])
      ])
    }))
  };
}

function mergeCompatibleSkillSteps(existing: unknown, incoming: unknown): unknown {
  if (!Array.isArray(existing) || !Array.isArray(incoming)) return existing ?? incoming;
  const merged = existing.filter(isRecord).map((step) => ({ ...step }));
  const byId = new Map(merged.flatMap((step) =>
    typeof step.id === "string" && step.id ? [[step.id, step] as const] : []
  ));
  const byTitle = new Map(merged.map((step) => [normalizeSkillStepTitle(step.title), step]));
  for (const step of incoming.filter(isRecord)) {
    const current = (typeof step.id === "string" ? byId.get(step.id) : undefined) ??
      byTitle.get(normalizeSkillStepTitle(step.title));
    if (!current) {
      merged.push({ ...step });
      continue;
    }
    Object.assign(current, {
      ...step,
      ...current,
      supportingPolicyIds: uniq([
        ...stringArray(current.supportingPolicyIds ?? current.supporting_policy_ids),
        ...stringArray(step.supportingPolicyIds ?? step.supporting_policy_ids)
      ])
    });
  }
  return merged;
}

function mergeSkillSteps(existing: unknown, draft: unknown): unknown {
  if (!Array.isArray(existing) || !Array.isArray(draft)) return draft ?? existing;
  const additions = draft.filter(isRecord);
  const byId = new Map(additions.flatMap((step) =>
    typeof step.id === "string" && step.id ? [[step.id, step] as const] : []
  ));
  const byTitle = new Map(additions.map((step) => [normalizeSkillStepTitle(step.title), step]));
  const consumed = new Set<Record<string, unknown>>();
  const merged = existing.filter(isRecord).map((step) => {
    const replacement = (typeof step.id === "string" ? byId.get(step.id) : undefined) ??
      byTitle.get(normalizeSkillStepTitle(step.title));
    if (!replacement) return step;
    consumed.add(replacement);
    return { ...step, ...replacement };
  });
  for (const step of additions) if (!consumed.has(step)) merged.push(step);
  return merged;
}

function attachSkillStepPolicySources(
  procedure: Record<string, unknown>,
  existingMemory: MemoryRow | undefined,
  policyId: string
): Record<string, unknown> {
  const existingProcedure = skillProcedureJsonFromMemory(existingMemory);
  const existingSteps = Array.isArray(existingProcedure.steps)
    ? existingProcedure.steps.filter(isRecord)
    : [];
  const byId = new Map(existingSteps.flatMap((step) =>
    typeof step.id === "string" && step.id ? [[step.id, step] as const] : []
  ));
  const byTitle = new Map(existingSteps.map((step) => [normalizeSkillStepTitle(step.title), step]));
  const steps = Array.isArray(procedure.steps) ? procedure.steps.filter(isRecord) : [];
  return {
    ...procedure,
    steps: steps.map((step) => {
      const title = skillText(step.title) || "Step";
      const body = skillMarkdown(step.body);
      const existing = (typeof step.id === "string" ? byId.get(step.id) : undefined) ??
        byTitle.get(normalizeSkillStepTitle(title));
      const existingBody = existing ? skillMarkdown(existing.body) : "";
      const supportingPolicyIds = uniq([
        ...stringArray(existing?.supportingPolicyIds ?? existing?.supporting_policy_ids),
        ...(!existing || existingBody !== body ? [policyId] : [])
      ]);
      return {
        ...step,
        id: typeof existing?.id === "string" && existing.id
          ? existing.id
          : typeof step.id === "string" && step.id
            ? step.id
            : `step_${stableHash(`${title}\n${body}`).slice(0, 12)}`,
        title,
        body,
        supportingPolicyIds
      };
    })
  };
}

function stripSkillStepEvidenceIds(procedure: Record<string, unknown>): Record<string, unknown> {
  const steps = Array.isArray(procedure.steps) ? procedure.steps.filter(isRecord) : [];
  return {
    ...procedure,
    steps: steps.map((step) => {
      const { evidenceIds: _evidenceIds, evidence_ids: _evidenceIdsSnake, ...rest } = step;
      return rest;
    })
  };
}

function normalizeSkillStepTitle(value: unknown): string {
  return skillText(value).toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

function isReadOnlySkillMemory(memory: MemoryRow): boolean {
  const internal = memory.properties.internal_info;
  return internal.read_only === true || internal.generated_by_memory_base !== true;
}

function compareSkillMergeTargets(
  left: NonNullable<ReturnType<typeof skillMetaFromMemory>>,
  right: NonNullable<ReturnType<typeof skillMetaFromMemory>>
): number {
  const active = (skill: NonNullable<ReturnType<typeof skillMetaFromMemory>>) => skill.status === "active" ? 1 : 0;
  return active(right) - active(left) ||
    right.trialsPassed - left.trialsPassed ||
    Date.parse(left.memory.createdAt) - Date.parse(right.memory.createdAt) ||
    left.id.localeCompare(right.id);
}

function skillPolicyCompatibility(
  skill: NonNullable<ReturnType<typeof skillMetaFromMemory>>,
  policy: PolicyMeta
): number {
  const skillProject = projectIdFromMemory(skill.memory);
  const policyProject = projectIdFromMemory(policy.memory);
  if (skillProject && policyProject && skillProject !== policyProject) return 0;
  const skillProfile = profileIdFromMemory(skill.memory);
  const policyProfile = profileIdFromMemory(policy.memory);
  if (skillProfile && policyProfile && skillProfile !== policyProfile) return 0;

  const genericTags = new Set(["skill", "policy", "active", "candidate"]);
  const skillTags = new Set(skill.memory.tags.map((tag) => tag.toLowerCase()).filter((tag) => !genericTags.has(tag)));
  const policyTags = new Set(policy.memory.tags.map((tag) => tag.toLowerCase()).filter((tag) => !genericTags.has(tag)));
  const tagCompatible = [...policyTags].some((tag) => skillTags.has(tag));
  const lexical = textTokenOverlap(
    `${skill.name}\n${skill.invocationGuide}`,
    `${policy.title}\n${policy.trigger}\n${policy.procedure}`
  );
  if (!tagCompatible && lexical < 0.25) return 0;
  const vector = skill.vec && policy.vec ? cosine(skill.vec, policy.vec) : 0;
  return Math.max(lexical, vector);
}

function skillsAreCompatibleForMerge(left: SkillMeta, right: SkillMeta): boolean {
  const leftProject = projectIdFromMemory(left.memory);
  const rightProject = projectIdFromMemory(right.memory);
  if (leftProject && rightProject && leftProject !== rightProject) return false;
  const leftProfile = profileIdFromMemory(left.memory);
  const rightProfile = profileIdFromMemory(right.memory);
  if (leftProfile && rightProfile && leftProfile !== rightProfile) return false;

  const genericTags = new Set(["skill", "policy", "active", "candidate"]);
  const leftTags = new Set(left.memory.tags.map((tag) => tag.toLowerCase()).filter((tag) => !genericTags.has(tag)));
  const rightTags = new Set(right.memory.tags.map((tag) => tag.toLowerCase()).filter((tag) => !genericTags.has(tag)));
  if (![...leftTags].some((tag) => rightTags.has(tag))) return false;

  const lexical = textTokenOverlap(
    `${left.name}\n${left.invocationGuide}`,
    `${right.name}\n${right.invocationGuide}`
  );
  const vector = left.vec && right.vec ? cosine(left.vec, right.vec) : 0;
  return lexical >= 0.5 || (lexical >= 0.25 && vector >= 0.8);
}

function textTokenOverlap(left: string, right: string): number {
  const tokens = (value: string) => new Set(
    value.toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z0-9_]{3,}/gu) ?? []
  );
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;
  return overlap / Math.min(a.size, b.size);
}

function stableSkillKey(draft: SkillDraft, policyMemory: MemoryRow): string {
  return `skill:${stableHash({
    userId: policyMemory.userId,
    projectId: projectIdFromMemory(policyMemory),
    profileId: profileIdFromMemory(policyMemory),
    name: draft.name,
    tools: isRecord(draft.procedureJson) ? draft.procedureJson.tools : undefined
  }).slice(0, 20)}`;
}

function skillRebuildAllowedSections(level: SkillRebuildLevel, changedSections: string[]): Set<string> {
  if (level === "L0") {
    return new Set(["retrievalBlurb", "summary"]);
  }
  const normalized = new Set(
    changedSections.map((section) => section.trim().toLowerCase().replace(/_/g, ""))
  );
  if (normalized.size === 0) {
    return new Set(["retrievalBlurb", "summary", "decisionGuidance", "steps"]);
  }
  const mapped = new Set<string>();
  if (normalized.has("retrievalblurb")) mapped.add("retrievalBlurb");
  if (normalized.has("triggercontext")) mapped.add("triggerContext");
  if (normalized.has("summary")) mapped.add("summary");
  if (normalized.has("parameters")) mapped.add("parameters");
  if (normalized.has("preconditions")) mapped.add("preconditions");
  if (normalized.has("steps")) mapped.add("steps");
  if (normalized.has("examples")) mapped.add("examples");
  if (normalized.has("decisionguidance")) mapped.add("decisionGuidance");
  if (normalized.has("tags")) mapped.add("tags");
  if (normalized.has("tools")) mapped.add("tools");
  return mapped.size > 0 ? mapped : new Set(["retrievalBlurb", "summary", "decisionGuidance", "steps"]);
}

function skillStepsFromProcedure(procedure: Record<string, unknown>): Array<{ title: string }> {
  if (!Array.isArray(procedure.steps)) return [];
  return procedure.steps
    .map((step) => isRecord(step) ? { title: skillText(step.title) || "Step" } : null)
    .filter((step): step is { title: string } => Boolean(step));
}

function skillCrystallizerInvalidReason(result: unknown): string | null {
  if (!isRecord(result)) return "llm-failed: skill.crystallize.invalid: non-object output";
  if (!skillText(result.retrieval_blurb ?? result.retrievalBlurb)) {
    return "llm-failed: skill.crystallize.invalid: missing retrieval_blurb";
  }
  if (!skillText(result.trigger_context ?? result.triggerContext)) {
    return "llm-failed: skill.crystallize.invalid: missing trigger_context";
  }
  if (!skillText(result.summary)) return "llm-failed: skill.crystallize.invalid: missing summary";
  if (coerceSkillSteps(result.steps).length === 0) {
    return "llm-failed: skill.crystallize.invalid: missing steps";
  }
  return null;
}

function detectSkillModelRefusal(value: unknown): boolean {
  for (const text of collectSkillStrings(value)) {
    if (detectSkillModelRefusalText(text)) return true;
  }
  return false;
}

function detectSkillModelRefusalText(text: string): boolean {
  const normalized = text
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000)
    .replace(/^[\uFEFF\s"'“”‘’`*_>-]+/, "")
    .replace(/[’]/g, "'")
    .toLowerCase();
  return SKILL_REFUSAL_PREFIXES.some((prefix) => prefix.test(normalized));
}

function collectSkillStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectSkillStrings);
  if (!value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap(collectSkillStrings);
}

function coerceSkillSteps(value: unknown): Array<{ title: string; body: string; evidenceIds?: string[] }> {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (isRecord(item)) {
        const title = skillText(item.title);
        const body = skillMarkdown(item.body);
        if (!title && !body) return undefined;
        const evidenceIds = uniq([
          ...stringArray(item.evidence_ids),
          ...stringArray(item.evidenceIds)
        ]);
        return {
          title: title || body.slice(0, 32),
          body,
          ...(evidenceIds.length > 0 ? { evidenceIds } : {})
        };
      }
      return undefined;
    })
    .filter((item): item is { title: string; body: string; evidenceIds?: string[] } => Boolean(item));
}

function coerceSkillParameters(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!isRecord(item)) return undefined;
      const name = skillText(item.name);
      if (!name) return undefined;
      const rawType = skillText(item.type).toLowerCase();
      const type = rawType && ["string", "number", "boolean", "enum"].includes(rawType)
        ? rawType
        : "string";
      const out: Record<string, unknown> = {
        name,
        type,
        required: Boolean(item.required),
        description: skillMarkdown(item.description)
      };
      if (type === "enum") {
        out.enumValues = skillMarkdownArray(item.enum);
      }
      return out;
    })
    .filter((item): item is Record<string, unknown> => Boolean(item));
}

function coerceSkillExamples(value: unknown): Array<{ input: string; expected: string }> {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!isRecord(item)) return undefined;
      const input = skillMarkdown(item.input);
      const expected = skillMarkdown(item.expected);
      if (!input && !expected) return undefined;
      return { input, expected };
    })
    .filter((item): item is { input: string; expected: string } => Boolean(item));
}

function coerceSkillDecisionGuidance(value: unknown): { preference: string[]; antiPattern: string[] } {
  if (!isRecord(value)) return { preference: [], antiPattern: [] };
  return {
    preference: dedupeCaseInsensitiveStrings(skillMarkdownArray(value.preference)).slice(0, 5),
    antiPattern: dedupeCaseInsensitiveStrings(skillMarkdownArray(value.antiPattern ?? value.anti_pattern)).slice(0, 5)
  };
}

const SKILL_HTML_BLOCK_RE = /<\s*(script|style|iframe|object|embed|svg|math|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;

const SKILL_DANGEROUS_TAG_RE = /<\/?\s*(script|style|iframe|object|embed|svg|math|template)\b[^>]*>/gi;

const SKILL_HTML_TAG_RE = /<\/?[a-z][a-z0-9:-]*(?:\s+[^<>]*)?>/gi;

const SKILL_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const SKILL_MARKDOWN_LINK_RE = /(!?)\[([^\]\n]*)\]\(((?:\\.|[^()\n]|\([^()\n]*\))+)\)/g;

function skillTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => skillText(item)).filter(Boolean);
}

function skillMarkdownArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => skillMarkdown(item)).filter(Boolean);
}

function skillText(value: unknown): string {
  return stripDangerousMarkdownLinks(stripUnsafeHtml(skillRawString(value)))
    .replace(SKILL_CONTROL_RE, "")
    .trim();
}

function skillMarkdown(value: unknown): string {
  return stripDangerousMarkdownLinks(stripDangerousHtmlBlocks(skillRawString(value)))
    .replace(SKILL_CONTROL_RE, "")
    .trim();
}

function skillRawString(value: unknown): string {
  return value == null ? "" : String(value);
}

function stripUnsafeHtml(text: string): string {
  return text
    .replace(SKILL_HTML_BLOCK_RE, "")
    .replace(SKILL_HTML_TAG_RE, "");
}

function stripDangerousHtmlBlocks(text: string): string {
  return text.replace(SKILL_HTML_BLOCK_RE, "").replace(SKILL_DANGEROUS_TAG_RE, "");
}

function stripDangerousMarkdownLinks(text: string): string {
  return text.replace(SKILL_MARKDOWN_LINK_RE, (_match, bang: string, label: string, rawUrl: string) => {
    const url = rawUrl.trim();
    const firstToken = url.split(/\s+/)[0] ?? "";
    if (!isSafeLinkTarget(firstToken)) return `${bang}${label}`;
    return `${bang}[${label}](${url})`;
  });
}

function isSafeLinkTarget(raw: string): boolean {
  const target = raw.trim().replace(/^["'<]+|[>"']+$/g, "");
  if (!target) return false;
  if (target.startsWith("#") || target.startsWith("/") || target.startsWith("./") || target.startsWith("../")) {
    return true;
  }
  try {
    const url = new URL(target);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

function coerceSkillName(value: unknown, fallback: string): string {
  const raw = skillRawString(value).trim() || fallback;
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return normalized || "skill";
}

function renderSkillInvocationGuide(input: {
  language?: string;
  name: string;
  displayTitle?: string;
  procedureJson: Record<string, unknown>;
  policy: PolicyMeta;
}): string {
  const procedure = input.procedureJson;
  const title = skillText(input.displayTitle || input.name);
  const lines: string[] = [`# ${title}`, ""];
  const retrievalBlurb = firstString(procedure.retrievalBlurb, procedure.retrieval_blurb);
  if (retrievalBlurb) {
    lines.push(retrievalBlurb, "");
  }
  const summary = firstString(procedure.summary);
  if (summary) {
    lines.push(summary, "");
  }
  const triggerContext = firstString(procedure.triggerContext, procedure.trigger_context);
  lines.push("**When to use**", triggerContext || input.policy.trigger.trim() || "(derived from policy)", "");

  const preconditions = stringArray(procedure.preconditions);
  if (preconditions.length > 0) {
    lines.push("**Preconditions**");
    for (const item of preconditions) lines.push(`- ${item}`);
    lines.push("");
  }

  const parameters = Array.isArray(procedure.parameters) ? procedure.parameters : [];
  if (parameters.length > 0) {
    lines.push("**Parameters**");
    for (const item of parameters) {
      if (!isRecord(item)) continue;
      const name = firstString(item.name);
      if (!name) continue;
      const type = firstString(item.type) ?? "string";
      const required = Boolean(item.required) ? " (required)" : "";
      const description = firstString(item.description) ?? "";
      lines.push(`- \`${name}\`: ${type}${required}${description ? ` - ${description}` : ""}`);
    }
    lines.push("");
  }

  const steps = coerceSkillSteps(procedure.steps);
  if (steps.length > 0) {
    lines.push("**Procedure**");
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. **${step.title}** - ${step.body}`);
    });
    lines.push("");
  }

  const examples = Array.isArray(procedure.examples) ? procedure.examples : [];
  if (examples.length > 0) {
    lines.push("**Examples**");
    for (const item of examples) {
      if (!isRecord(item)) continue;
      const exampleInput = firstString(item.input);
      const expected = firstString(item.expected);
      if (!exampleInput && !expected) continue;
      lines.push(`- Input: \`${exampleInput ?? ""}\``);
      if (expected) lines.push(`  Expected: ${expected}`);
    }
    lines.push("");
  }

  const tools = stringArray(procedure.tools);
  if (tools.length > 0) {
    lines.push("**Tools used**");
    for (const tool of tools) lines.push(`- \`${tool}\``);
    lines.push("");
  }

  const guidance = coerceSkillDecisionGuidance(procedure.decisionGuidance ?? procedure.decision_guidance);
  if (guidance.preference.length > 0 || guidance.antiPattern.length > 0) {
    lines.push("**Decision guidance**");
    if (guidance.preference.length > 0) {
      lines.push("Prefer:");
      for (const item of guidance.preference) lines.push(`- ${item}`);
    }
    if (guidance.antiPattern.length > 0) {
      lines.push("Avoid:");
      for (const item of guidance.antiPattern) lines.push(`- ${item}`);
    }
    lines.push("");
  }

  return localizeGuide(lines.join("\n").trimEnd(),input.language);
}

function dedupeCaseInsensitiveStrings(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function errorMessageFromUnknown(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    const message = value.error ?? value.message;
    if (typeof message === "string") return message;
  }
  return undefined;
}
