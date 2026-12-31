import { shouldStopModelFallback } from "../../model/http.js";
import { revisionInputHash } from "./episode-revision.js";
import { initialPolicyContributions, readPolicyContributions, revisePolicySources, type PolicySourceValues } from "./episode-contributions.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { l2SupportRelation } from "./l2-content-revision.js";
import { l2SharesComparisonScope } from "./l2-comparison-scope.js";
import {
  L2_INDUCTION_PROMPT,
  buildPolicyDraft,
  l2CandidateIdFor,
  languageSteeringLine,
  packL2InductionTraces,
  policyMetaFromMemory,
  signatureFromTrace,
  skillMetaFromMemory,
  steeredPromptLanguage,
  traceMetaFromMemory,
  tracePolicySimilarity
} from "../../algorithm/plugin-algorithms.js";
import type { MemmyConfig } from "../../config/index.js";
import type { Embedder, LlmClient } from "../../model/types.js";
import type { EvolutionJobRecord, Repositories } from "../../storage/repositories.js";
import { kindFromMemory } from "../../storage/repositories.js";
import type { MemoryRow } from "../../types.js";
import { isRecord } from "../../utils/json.js";
import { stableHash } from "../../utils/id.js";
import { clip } from "../../utils/text.js";
import type { EnqueueJobInput } from "../worker/job-handlers.js";
import { logEvolutionDecision } from "./evolution-logging.js";

import { upsertL2Candidate } from "./l2-candidate-service.js";
import { UnifiedL2ExtractionPipeline } from "./l2-extraction-pipeline.js";

export type PolicyDraft = ReturnType<typeof buildPolicyDraft> & {
  expectedOutcome?: string;
  exclusions?: string[];
  freshnessClass?: "stable" | "dynamic";
  revalidateAfterDays?: number;
};
export type PolicyEnhancementResult =
  | { ok: true; draft: PolicyDraft }
  | { ok: false; reason: string };
type TraceMeta = NonNullable<ReturnType<typeof traceMetaFromMemory>>;
type PolicyMeta = NonNullable<ReturnType<typeof policyMetaFromMemory>>;
const L2_INDUCTION_DRAFT_MAX_ATTEMPTS = 3;

type JobChangeKind = "created" | "updated" | "skipped";
type PolicyLifecycleStatus =
  | "candidate"
  | "active"
  | "verification_required"
  | "quarantined"
  | "superseded"
  | "archived";

export interface PolicyInductionDeps {
  config: MemmyConfig;
  repos: Repositories;
  nowIso: () => string;
  skillLlm: LlmClient;
  embedder: Embedder;
  traceMeta(memory: MemoryRow | null | undefined): TraceMeta | null;
  projectIdFromMemory(memory: MemoryRow): string | undefined;
  profileIdFromMemory(memory: MemoryRow): string | undefined;
  buildMemory(input: Record<string, unknown>): MemoryRow;
  upsertEvolutionMemory(memory: MemoryRow): {
    memory: MemoryRow;
    created: boolean;
    previous?: MemoryRow;
  };
  enqueueJob(input: EnqueueJobInput): EvolutionJobRecord;
  enqueueChange(input: {
    memoryId: string;
    namespaceId?: string;
    kind: string;
    op: JobChangeKind;
    entityId: string;
    userId: string;
    changeType: string;
    before?: unknown;
    after: unknown;
    source: string;
    createdAt: string;
  }): void;
  namespaceIdFromMemory(memory: MemoryRow): string | undefined;
  onSkillRewardDrift(policy: PolicyMeta, at: string): void;
  onPolicyRevised?(policyId: string, at: string): void;
}

export type PolicyEvidenceDeps = Pick<PolicyInductionDeps, "repos" | "traceMeta" | "namespaceIdFromMemory" |
  "enqueueJob" | "enqueueChange" | "onSkillRewardDrift"> & {
  config: { algorithm: Pick<MemmyConfig["algorithm"], "l2Induction" | "negativeExperience" | "skill"> };
};

export class PolicyInductionEngine<D extends PolicyEvidenceDeps = PolicyInductionDeps> {
  constructor(private readonly deps: D) {}

  async induceL2(this: PolicyInductionEngine, job: EvolutionJobRecord): Promise<void> {
    if (this.deps.config.algorithm.l2Induction.mode === "unified") {
      const source = this.l2InductionSourceForJob(job);
      const trace = this.deps.traceMeta(source);
      if (trace && trace.userId === job.userId && this.isTraceEligibleForL2(trace)) {
        this.recordCandidatePoolTrace(trace, "", this.deps.nowIso());
      }
      // Lazily carry the current Episode's already queued ordinary sources across the mode switch.
      const episodeId = job.episodeId ?? trace?.episodeId;
      for (const row of this.deps.repos.runtime.listPendingCandidatePool({ userId: job.userId, limit: -1 })) {
        const pendingTrace = this.deps.traceMeta(this.deps.repos.memories.get(row.sourceMemoryId));
        if (!pendingTrace || pendingTrace.userId !== job.userId ||
          (episodeId ? pendingTrace.episodeId !== episodeId : pendingTrace.id !== trace?.id)) continue;
        if (this.isTraceEligibleForL2(pendingTrace)) this.recordCandidatePoolTrace(pendingTrace, "", this.deps.nowIso());
      }
      await new UnifiedL2ExtractionPipeline({ ...this.deps, recomputePolicyStats: this.recomputePolicyStats.bind(this) }).induce(job);
      return;
    }
    const source = this.l2InductionSourceForJob(job);
    if (!source) {
      const sourceMemoryId = typeof job.payload?.sourceMemoryId === "string"
        ? job.payload.sourceMemoryId
        : typeof job.payload?.l1MemoryId === "string"
        ? job.payload.l1MemoryId
        : job.targetMemoryId;
      throw new Error(`source memory not found for l2 induction: ${sourceMemoryId ?? job.id}`);
    }
    const sourceTrace = this.deps.traceMeta(source);
    if (!sourceTrace) {
      return;
    }
    const at = this.deps.nowIso();
    const sourceSignature = signatureFromTrace(sourceTrace);
    const sourceNamespaceId = this.deps.namespaceIdFromMemory(source);
    this.deps.repos.runtime.pruneCandidatePool(at);
    if (this.isTraceEligibleForL2(sourceTrace)) {
      this.recordCandidatePoolTrace(sourceTrace, sourceSignature, at);
    }

    const pendingCandidates = this.deps.repos.runtime.listPendingCandidatePool({
      userId: source.userId,
      now: at,
      limit: 2000
    });
    const pendingTraceIds = uniq(pendingCandidates.map((candidate) => candidate.sourceMemoryId));
    const eligibleTraces = this.deps.repos.memories
      .getMany(pendingTraceIds)
      .map((memory) => this.deps.traceMeta(memory))
      .filter((trace): trace is TraceMeta =>
        Boolean(trace && this.isTraceEligibleForL2(trace))
      );
    const eligibleById = new Map(eligibleTraces.map((trace) => [trace.id, trace]));
    const signatures = uniq(
      pendingCandidates
        .filter((candidate) => eligibleById.has(candidate.sourceMemoryId))
        .map((candidate) => candidate.candidateKey)
    );

    for (const signature of signatures) {
      // A restored candidate pool can contain thousands of synchronous skips.
      // Let health, foreground requests and shutdown run between buckets.
      await yieldToEventLoop();
      const bucket = uniq(
        pendingCandidates
          .filter((candidate) => candidate.candidateKey === signature)
          .map((candidate) => candidate.sourceMemoryId)
      )
        .map((traceId) => eligibleById.get(traceId))
        .filter((trace): trace is TraceMeta => Boolean(trace));
      const distinctEpisodeCount = uniq(
        bucket
          .map((trace) => trace.episodeId)
          .filter((id): id is string => Boolean(id))
      ).length;
      if (distinctEpisodeCount < this.deps.config.algorithm.l2Induction.minEpisodesForInduction) {
        logEvolutionDecision(job, "l2_induction", "gate_not_met", {
          sourceMemoryId: source.id,
          evidenceCount: bucket.length,
          distinctEpisodeCount,
          requiredEpisodes: this.deps.config.algorithm.l2Induction.minEpisodesForInduction
        });
        continue;
      }

      const bucketTraceIds = bucket.map((trace) => trace.id);
      const byEpisode = new Map<string, TraceMeta>();
      for (const trace of bucket) {
        if (!trace.episodeId) continue;
        const previous = byEpisode.get(trace.episodeId);
        if (!previous || trace.value > previous.value || trace.priority > previous.priority) {
          byEpisode.set(trace.episodeId, trace);
        }
      }
      const promptEvidenceTraces = [...byEpisode.values()];
      const matchingPolicy = this.findExistingPolicyForL2Bucket(signature, bucket);
      if (matchingPolicy) {
        for (const trace of bucket) {
          const similarity = tracePolicySimilarity(trace, matchingPolicy);
          this.deps.repos.runtime.insertTracePolicyLink({
            userId: source.userId,
            l1MemoryId: trace.id,
            l2MemoryId: matchingPolicy.id,
            relation: matchingPolicy.signature === signature ? "matches_signature" : "similar_pattern",
            strength: matchingPolicy.signature === signature ? 1 : similarity.score,
            createdAt: at
          });
        }
        this.markCandidatePoolPromoted(source.userId, signature, bucketTraceIds, matchingPolicy.id, at);
        this.recomputePolicyStats(matchingPolicy.id, at, sourceTrace.episodeId);
        for (const episodeId of uniq(
          bucket.map((trace) => trace.episodeId).filter((id): id is string => Boolean(id))
        )) {
          this.deps.repos.runtime.appendEpisodeDerivedMemory(episodeId, "L2", matchingPolicy.id, at);
        }
        continue;
      }

      const policyKey = `policy:${stableHash(signature).slice(0, 16)}`;
      const existingPolicyMemory = this.deps.repos.memories.getByKey("L2", policyKey);
      const existingPolicy = existingPolicyMemory && !this.isArchivedEvolutionMemory(existingPolicyMemory)
        ? policyMetaFromMemory(existingPolicyMemory)
        : null;

      const currentRawPolicy = existingPolicyMemory?.properties.internal_info.policy;
      const gainContributions = this.policyContributions(existingPolicy ?? { gain: 0, support: 0, schemaVersion: 1 },
        isRecord(currentRawPolicy) ? currentRawPolicy : {}, bucket, this.l2GainReferenceTraces(bucket, sourceTrace.episodeId));
      const fallbackDraft = buildPolicyDraft({
        signature,
        evidenceTraces: bucket,
        allTraces: this.l2GainReferenceTraces(bucket, sourceTrace.episodeId),
        minSupport: this.deps.config.algorithm.l2Induction.minEpisodesForActivation,
        minGain: this.deps.config.algorithm.l2Induction.minGain,
        archiveGain: this.deps.config.algorithm.l2Induction.archiveGain,
        tauSoftmax: this.deps.config.algorithm.l2Induction.tauSoftmax,
        gainEmaAlpha: 0,
        currentStatus: existingPolicy?.status === "active"
          ? "active"
          : existingPolicy?.status === "candidate"
            ? "candidate"
            : existingPolicy
              ? "archived"
              : undefined,
        currentGain: gainContributions.lastGain,
        currentSupport: 1
      });

      const enhancement = await this.enhancePolicyDraft(signature, promptEvidenceTraces, fallbackDraft);
      if (!enhancement.ok) {
        logEvolutionDecision(job, "l2_induction", enhancement.reason, {
          sourceMemoryId: source.id,
          evidenceCount: bucket.length,
          distinctEpisodeCount
        });
        this.deps.enqueueChange({
          memoryId: source.id,
          namespaceId: sourceNamespaceId,
          kind: "policy",
          op: "skipped",
          entityId: source.id,
          userId: source.userId,
          changeType: "l2_induction_skipped",
          after: { signature, reason: enhancement.reason, traceIds: bucketTraceIds },
          source: "worker.l2_induction.v7",
          createdAt: at
        });
        continue;
      }

      const draft = {
        ...enhancement.draft,
        key: policyKey
      };
      const freshnessClass = draft.freshnessClass ?? inferPolicyFreshness(`${draft.trigger}\n${draft.procedure}`);
      const revalidateAfter = freshnessClass === "dynamic"
        ? new Date(Date.parse(at) + (draft.revalidateAfterDays ?? 30) * 24 * 60 * 60 * 1000).toISOString()
        : undefined;

      const l2 = this.deps.buildMemory({
        userId: source.userId,
        conversationId: source.conversationId,
        sessionId: source.sessionId,
        agentId: source.agentId,
        appId: source.appId,
        projectId: this.deps.projectIdFromMemory(source),
        profileId: this.deps.profileIdFromMemory(source),
        layer: "L2",
        kind: "policy",
        lifecycleStatus: draft.status,
        memoryType: "LongTermMemory",
        key: draft.key,
        value: draft.body,
        tags: draft.tags,
        info: {
          signature,
          support: draft.support,
          gain: draft.gain,
          raw_gain: draft.rawGain,
          policy_confidence: draft.confidence,
          freshness_class: freshnessClass,
          last_verified_at: at,
          ...(revalidateAfter ? { revalidate_after: revalidateAfter } : {}),
          status: draft.status,
          source_memory_ids: draft.sourceTraceIds
        },
        internal: {
          source: "worker.l2_induction.v7",
          plugin_algorithm: "l2.induction.v7",
          source_memory_ids: draft.sourceTraceIds,
          source_l1_memory_ids: draft.sourceTraceIds,
          title: draft.title,
          trigger: draft.trigger,
          procedure: draft.procedure,
          verification: draft.verification,
          boundary: draft.boundary,
          expected_outcome: draft.expectedOutcome,
          exclusions: draft.exclusions,
          support: draft.support,
          gain: draft.gain,
          raw_gain: draft.rawGain,
          policy_confidence: draft.confidence,
          freshness_class: freshnessClass,
          last_verified_at: at,
          ...(revalidateAfter ? { revalidate_after: revalidateAfter } : {}),
          status: draft.status,
          source_episode_ids: draft.sourceEpisodeIds,
          source_trace_ids: draft.sourceTraceIds,
          policy: {
            gain_contributions: gainContributions,
            title: draft.title,
            trigger: draft.trigger,
            procedure: draft.procedure,
            verification: draft.verification,
            boundary: draft.boundary,
            expected_outcome: draft.expectedOutcome,
            exclusions: draft.exclusions,
            support: draft.support,
            gain: draft.gain,
            raw_gain: draft.rawGain,
            policy_confidence: draft.confidence,
            freshness_class: freshnessClass,
            last_verified_at: at,
            ...(revalidateAfter ? { revalidate_after: revalidateAfter } : {}),
            status: draft.status,
            experience_type: "success_pattern",
            evidence_polarity: "positive",
            skill_eligible: true,
            signature,
            source_episode_ids: draft.sourceEpisodeIds,
            source_trace_ids: draft.sourceTraceIds,
            vec: draft.vec
          }
        },
        createdAt: at
      });

      this.deps.repos.transaction(() => {
        const currentSources = this.deps.repos.memories.getMany(bucketTraceIds);
        const sourceById = new Map(currentSources.map(memory => [memory.id, memory]));
        if (bucket.some(trace => {
          const memory = sourceById.get(trace.id);
          const current = memory && this.deps.traceMeta(memory);
          return !memory || memory.status !== "activated" || !current || !this.isTraceEligibleForL2(current)
            || current.episodeId !== trace.episodeId || memory.version !== trace.memory.version || memory.updatedAt !== trace.memory.updatedAt;
        })) throw new Error("Policy evidence changed during generation; retry with current sources");
        const upsert = this.deps.upsertEvolutionMemory(l2);
        for (const episodeId of draft.sourceEpisodeIds) {
          this.deps.repos.runtime.appendEpisodeDerivedMemory(episodeId, "L2", upsert.memory.id, at);
        }
        for (const trace of bucket) {
          this.deps.repos.runtime.insertTracePolicyLink({
            userId: source.userId,
            l1MemoryId: trace.id,
            l2MemoryId: upsert.memory.id,
            relation: "supports",
            strength: Math.max(0, trace.value),
            createdAt: at
          });
        }
        this.markCandidatePoolPromoted(source.userId, signature, bucketTraceIds, upsert.memory.id, at);

        this.deps.enqueueChange({
          memoryId: upsert.memory.id,
          namespaceId: this.deps.namespaceIdFromMemory(upsert.memory),
          kind: kindFromMemory(upsert.memory),
          op: upsert.created ? "created" : "updated",
          entityId: upsert.memory.id,
          userId: source.userId,
          changeType: upsert.created ? "create" : "update",
          before: upsert.previous,
          after: upsert.memory,
          source: "worker.l2_induction.v7",
          createdAt: at
        });
        if (this.deps.config.algorithm.capture.embedAfterCapture) {
          this.deps.enqueueJob({
            jobType: "embedding",
            userId: source.userId,
            sessionId: source.sessionId,
            episodeId: sourceTrace.episodeId,
            targetMemoryId: upsert.memory.id,
            payload: { reason: "l2.upserted" },
            createdAt: at
          });
        }
        if (!this.deps.config.algorithm.skill.directFromTrace) {
          this.deps.enqueueJob({
            jobType: "skill_crystallization",
            userId: source.userId,
            sessionId: source.sessionId,
            episodeId: sourceTrace.episodeId,
            targetMemoryId: upsert.memory.id,
            payload: { signature },
            createdAt: at
          });
        }
      });
    }
  }

  l2InductionSourceForJob(job: EvolutionJobRecord): MemoryRow | undefined {
    const payloadSourceMemoryId = typeof job.payload?.sourceMemoryId === "string"
      ? job.payload.sourceMemoryId
      : typeof job.payload?.l1MemoryId === "string"
      ? job.payload.l1MemoryId
      : undefined;
    const payloadSource = payloadSourceMemoryId ? this.deps.repos.memories.get(payloadSourceMemoryId) : undefined;
    if (payloadSource && this.deps.traceMeta(payloadSource)) {
      return payloadSource;
    }
    const legacyTarget = job.targetMemoryId ? this.deps.repos.memories.get(job.targetMemoryId) : undefined;
    if (legacyTarget && this.deps.traceMeta(legacyTarget)) {
      return legacyTarget;
    }
    return payloadSource ?? legacyTarget;
  }

  async associateL2(this: PolicyInductionEngine, job: EvolutionJobRecord): Promise<void> {
    if (this.deps.config.algorithm.l2Induction.mode === "unified") {
      await this.induceL2(job);
      return;
    }
    const source = job.targetMemoryId ? this.deps.repos.memories.get(job.targetMemoryId) : undefined;
    if (!source) return;
    const trace = this.deps.traceMeta(source);
    if (!trace || !this.isTraceEligibleForL2(trace)) return;
    const signature = signatureFromTrace(trace);
    const policies = this.deps.repos.memories
      .list({ memoryLayer: "L2", status: ["activated", "resolving"] }, 1000)
      .map((policyMemory) => policyMetaFromMemory(policyMemory))
      .filter((policy): policy is PolicyMeta => Boolean(policy));

    const at = this.deps.nowIso();
    let best: { policy: PolicyMeta; similarity: ReturnType<typeof tracePolicySimilarity> } | null = null;
    for (const policy of policies) {
      const similarity = tracePolicySimilarity(trace, policy);
      if (!best || similarity.score > best.similarity.score) {
        best = { policy, similarity };
      }
    }
    if (!best || best.similarity.score < this.deps.config.algorithm.l2Induction.minSimilarity) {
      return;
    }

    const matchedPolicy = best.policy;
    this.deps.repos.runtime.insertTracePolicyLink({
      userId: source.userId,
      l1MemoryId: source.id,
      l2MemoryId: matchedPolicy.id,
      relation: matchedPolicy.signature === signature ? "matches_signature" : "similar_pattern",
      strength: best.similarity.cosine,
      createdAt: at
    });
    if (trace.episodeId) {
      this.deps.repos.runtime.appendEpisodeDerivedMemory(trace.episodeId, "L2", matchedPolicy.id, at);
    }
    this.recomputePolicyStats(matchedPolicy.id, at, trace.episodeId);
  }

  async enhancePolicyDraft(
    this: PolicyInductionEngine,
    signature: string,
    evidenceTraces: TraceMeta[],
    fallback: PolicyDraft
  ): Promise<PolicyEnhancementResult> {
    if (!this.deps.config.algorithm.l2Induction.useLlm || !this.deps.skillLlm.isConfigured()) {
      return { ok: false, reason: "llm_disabled" };
    }

    try {
      let lastInvalidReason: string | null = null;
      for (let attempt = 0; attempt < L2_INDUCTION_DRAFT_MAX_ATTEMPTS; attempt += 1) {
        const result = await this.deps.skillLlm.completeJson<{
          title?: unknown;
          trigger?: unknown;
          action?: unknown;
          procedure?: unknown;
          verification?: unknown;
          boundary?: unknown;
          rationale?: unknown;
          caveats?: unknown;
          confidence?: unknown;
          support_trace_ids?: unknown;
          tags?: unknown;
          should_generate?: unknown;
          shouldGenerate?: unknown;
          expected_outcome?: unknown;
          expectedOutcome?: unknown;
          exclusions?: unknown;
          freshness_class?: unknown;
          revalidate_after_days?: unknown;
        }>([
          {
            role: "system",
            content: L2_INDUCTION_PROMPT.system
          },
          {
            role: "system",
            content: languageSteeringLine(steeredPromptLanguage(this.deps.config.language, evidenceTraces.flatMap((trace) => [
              trace.userText,
              trace.agentText,
              trace.reflection
            ])))
          },
          {
            role: "user",
            content: packL2InductionTraces(
              evidenceTraces,
              this.deps.config.algorithm.l2Induction.traceCharCap,
              signature
            )
          }
        ], {
          operation: `${L2_INDUCTION_PROMPT.id}.v${L2_INDUCTION_PROMPT.version}`,
          thinkingMode: "enabled",
          temperature: 0.1,
          maxTokens: 1200
        });

        if (result.should_generate === false || result.shouldGenerate === false) {
          return { ok: false, reason: "generator-declined:no-reusable-policy" };
        }
        const invalidReason = l2InductionInvalidReason(result);
        if (invalidReason) {
          lastInvalidReason = invalidReason;
          continue;
        }

        const exclusions = stringArray(result.exclusions).map(skillMarkdown).filter(Boolean);
        const caveats = stringArray(result.caveats).map(skillMarkdown).filter(Boolean);
        const boundary = typeof result.boundary === "string"
          ? skillMarkdown(result.boundary)
          : exclusions.join("; ") || caveats.join("; ") || fallback.boundary;
        const procedure = skillMarkdown(firstString(result.procedure, result.action));
        const verification = typeof result.verification === "string"
          ? skillMarkdown(result.verification)
          : fallback.verification;
        const expectedOutcome = skillMarkdown(result.expected_outcome ?? result.expectedOutcome) || verification;
        const freshnessClass = result.freshness_class === "dynamic"
          ? "dynamic"
          : result.freshness_class === "stable"
            ? "stable"
            : inferPolicyFreshness(`${result.trigger ?? ""}\n${procedure}`);
        const revalidateAfterDays = freshnessClass === "dynamic"
          ? clampNumber(numberOr(result.revalidate_after_days, 30), 1, 365)
          : undefined;
        const next = {
          ...fallback,
          title: clip(skillText(result.title), 30),
          trigger: skillMarkdown(result.trigger),
          procedure,
          verification,
          boundary,
          expectedOutcome,
          exclusions,
          freshnessClass,
          revalidateAfterDays,
          confidence: clampNumber(numberOr(result.confidence, fallback.confidence), 0, 1)
        };

        return {
          ok: true,
          draft: {
            ...next,
            body: renderPolicyBody(next)
          }
        };
      }

      return {
        ok: false,
        reason: lastInvalidReason ?? "llm-failed: l2.induction.invalid: unknown"
      };
    } catch (error) {
      if (shouldStopModelFallback(error)) throw error;
      return {
        ok: false,
        reason: `llm-failed: ${errorMessageFromUnknown(error) ?? "unknown"}`
      };
    }
  }

  private findExistingPolicyForL2Bucket(
    this: PolicyInductionEngine,
    signature: string,
    evidenceTraces: TraceMeta[]
  ): PolicyMeta | null {
    if (evidenceTraces.length === 0) return null;
    const policies = this.deps.repos.memories
      .list({ memoryLayer: "L2", status: ["activated", "resolving"] }, 1000)
      .map((policy) => policyMetaFromMemory(policy))
      .filter((policy): policy is PolicyMeta => Boolean(policy));

    let best: { policy: PolicyMeta; score: number } | null = null;

    for (const policy of policies) {
      const scores = evidenceTraces
        .map((trace) => {
          if (policy.signature === signature) return 1;
          const similarity = tracePolicySimilarity(trace, policy);
          return similarity.score >= this.deps.config.algorithm.l2Induction.minSimilarity ? similarity.score : 0;
        })
        .filter((score) => score > 0);
      if (scores.length === 0) continue;
      const avgScore = scores.reduce((sum, score) => sum + score, 0) / scores.length;
      if (!best || avgScore > best.score) {
        best = { policy, score: avgScore };
      }
    }

    return best?.policy ?? null;
  }

  recomputePolicyStats(policyId: string, at: string, triggerEpisodeId?: string): MemoryRow | undefined {
    const memory = this.deps.repos.memories.get(policyId);
    if (!memory || memory.memoryLayer !== "L2") return undefined;
    const policy = policyMetaFromMemory(memory);
    if (!policy) return undefined;
    const unifiedEvidence = this.deps.config.algorithm.l2Induction.mode === "unified" || policy.schemaVersion === 2
      || policy.sourceFeedbackIds.length > 0;

    const links = this.deps.repos.runtime.listTracePolicyLinks({ l2MemoryId: policy.id, limit: 1000 });
    const currentSupportLinks = links.filter((link) => link.relation === l2SupportRelation(memory));
    const linkedTraceIds = new Set([
      ...policy.sourceTraceIds,
      ...(unifiedEvidence ? currentSupportLinks : links).map((link) => link.l1MemoryId)
    ]);

    const allTraces = this.deps.repos.memories
      .getMany([...linkedTraceIds])
      .map((memory) => this.deps.traceMeta(memory))
      .filter((trace): trace is TraceMeta => {
        if (!trace) return false;
        if (!unifiedEvidence) return this.isTraceEligibleForL2(trace);
        // Source IDs alone retain same-owner evidence; an attributed current link is required to bridge owners.
        const ownerMatches = trace.userId === memory.userId || (l2SharesComparisonScope(trace.memory, memory) &&
          currentSupportLinks.some((link) => link.l1MemoryId === trace.id && link.l2MemoryId === memory.id && link.userId === trace.userId));
        return ownerMatches && this.isPolicyEvidenceValid(trace, policy);
      });

    const linkedTraces = allTraces.filter((trace) => linkedTraceIds.has(trace.id));
    const evidenceTraces = linkedTraces;
    if (evidenceTraces.length === 0) {
      const raw = isRecord(memory.properties.internal_info.policy) ? memory.properties.internal_info.policy : {};
      const contributions = this.policyContributions(policy, raw, [], []);
      const withdrawn = updatePolicyStats(memory, {
        support: 0,
        gain: contributions.lastGain,
        rawGain: contributions.lastRawGain,
        status: "quarantined",
        sourceEpisodeIds: [],
        sourceTraceIds: [],
        updatedAt: at
      });
      withdrawn.properties.internal_info = { ...withdrawn.properties.internal_info,
        policy: { ...(withdrawn.properties.internal_info.policy as Record<string, unknown>), gain_contributions: contributions } };
      const archived = this.deps.repos.memories.update(withdrawn);
      const withdrawnPolicy = policyMetaFromMemory(archived);
      if (withdrawnPolicy && (policy.support !== 0 || policy.gain !== withdrawnPolicy.gain)) {
        this.deps.onSkillRewardDrift(withdrawnPolicy, at);
      }
      this.deps.enqueueChange({
        memoryId: archived.id,
        namespaceId: this.deps.namespaceIdFromMemory(archived),
        kind: kindFromMemory(archived),
        op: "updated",
        entityId: archived.id,
        userId: archived.userId,
        changeType: "policy_evidence_invalidated",
        before: memory,
        after: archived,
        source: "governance.l1_invalidation",
        createdAt: at
      });
      return archived;
    }

    const rawPolicy = isRecord(memory.properties.internal_info.policy) ? memory.properties.internal_info.policy : {};
    const evidenceAware = unifiedEvidence && (policy.schemaVersion === 2 || policy.sourceFeedbackIds.length > 0 || ["failure_avoidance", "repair_instruction", "preference", "verifier_feedback"].includes(policy.experienceType));
    const successfulIds = new Set(stringArray(rawPolicy.successful_source_trace_ids));
    const gainTraces = evidenceAware
      ? evidenceTraces.filter((trace) => (policy.schemaVersion !== 2 || successfulIds.has(trace.id)) && trace.value > 0 && Boolean(trace.episodeId))
      : evidenceTraces;
    const successfulEpisodeCount = new Set(gainTraces.map((trace) => trace.episodeId).filter(Boolean)).size;
    const gainReferenceTraces = this.l2GainReferenceTraces(gainTraces, triggerEpisodeId);
    const gainInputVersion = revisionInputHash({
      contentRevision: rawPolicy.content_revision ?? 1,
      evidence: gainTraces.map(trace => [trace.id, trace.episodeId, trace.value]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      reference: gainReferenceTraces.map(trace => [trace.id, trace.episodeId, trace.value]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      alpha: this.deps.config.algorithm.l2Induction.gainEmaAlpha,
      tau: this.deps.config.algorithm.l2Induction.tauSoftmax
    });
    const contributions = this.policyContributions(policy, rawPolicy, gainTraces, gainReferenceTraces);
    const repeatedGainInput = rawPolicy.gain_input_version === gainInputVersion && contributions.lastGain === policy.gain;
    const stats = buildPolicyDraft({
      signature: policy.signature,
      evidenceTraces: gainTraces,
      allTraces: gainReferenceTraces,
      minSupport: this.deps.config.algorithm.l2Induction.minEpisodesForActivation,
      minGain: this.deps.config.algorithm.l2Induction.minGain,
      archiveGain: this.deps.config.algorithm.l2Induction.archiveGain,
      tauSoftmax: this.deps.config.algorithm.l2Induction.tauSoftmax,
      gainEmaAlpha: 0,
      currentStatus: policy.status === "active"
        ? "active"
        : policy.status === "archived"
          ? "archived"
          : "candidate",
      currentGain: contributions.lastGain,
      currentSupport: 1
    });

    if (evidenceAware) {
      stats.support = new Set(evidenceTraces.map((trace) => trace.episodeId || trace.id)).size;
      stats.sourceTraceIds = evidenceTraces.map((trace) => trace.id);
      stats.sourceEpisodeIds = [...new Set(evidenceTraces.flatMap((trace) => trace.episodeId ? [trace.episodeId] : []))];
      if (gainTraces.length === 0) {
        stats.gain = contributions.lastGain;
        stats.rawGain = contributions.lastRawGain;
        stats.status = policy.schemaVersion !== 2 && policy.status === "active" ? "active" : "candidate";
      }
    }
    const successEligible = rawPolicy.generation_method !== "rule_fallback" && successfulEpisodeCount > 0;
    const previous = memory;
    const calculatedStatus = policy.schemaVersion === 2 &&
      (!successEligible || successfulEpisodeCount < Math.min(2, this.deps.config.algorithm.l2Induction.minEpisodesForActivation)) && stats.status === "active"
      ? "candidate" : stats.status;
    const nextStatus: PolicyLifecycleStatus = policy.status === "active" && calculatedStatus !== "active"
      ? "verification_required"
      : calculatedStatus;
    const next = updatePolicyStats(memory, {
      support: stats.support,
      gain: stats.gain,
      rawGain: stats.rawGain,
      status: nextStatus,
      sourceEpisodeIds: stats.sourceEpisodeIds,
      sourceTraceIds: stats.sourceTraceIds,
      updatedAt: at
    });

    if (evidenceAware) {
      const eligibility = policy.schemaVersion === 2 ? {
        skill_eligible: successEligible,
        ...(successEligible ? {
          experience_type: policy.experienceType === "success_pattern" ? "success_pattern" : "repair_validated",
          evidence_polarity: policy.evidencePolarity === "negative" || policy.evidencePolarity === "mixed" ? "mixed" : "positive"
        } : {})
      } : {};
      const counters = {
        ...eligibility,
        evidence_event_count: evidenceTraces.length,
        successful_episode_count: successfulEpisodeCount,
        pending_conflict_count: this.deps.repos.runtime.listTracePolicyLinks({ l2MemoryId: policy.id, limit: 10000 })
          .filter((link) => link.relation === "refutes_pending").length,
        gain_status: gainTraces.length ? "computed" : "not_computed"
      };
      next.info = { ...next.info, ...counters };
      next.properties.info = { ...next.properties.info, ...counters };
      next.properties.internal_info = { ...next.properties.internal_info, ...counters,
        policy: { ...(next.properties.internal_info.policy as Record<string, unknown>), ...counters } };
    }
    next.properties.internal_info = { ...next.properties.internal_info,
      policy: { ...(next.properties.internal_info.policy as Record<string, unknown>), gain_input_version: gainInputVersion, gain_contributions: contributions } };
    const saved = this.deps.repos.memories.update(next);
    for (const episodeId of stats.sourceEpisodeIds) {
      this.deps.repos.runtime.appendEpisodeDerivedMemory(episodeId, "L2", saved.id, at);
    }

    this.deps.enqueueChange({
      memoryId: saved.id,
      namespaceId: this.deps.namespaceIdFromMemory(saved),
      kind: kindFromMemory(saved),
      op: "updated",
      entityId: saved.id,
      userId: saved.userId,
      changeType: "policy_stats_update",
      before: previous,
      after: saved,
      source: "worker.l2_association.v7",
      createdAt: at
    });

    const savedPolicy = policyMetaFromMemory(saved);
    if (savedPolicy) {
      if (savedPolicy.status === "active" && !this.deps.config.algorithm.skill.directFromTrace) {
        this.deps.enqueueJob({
          jobType: "skill_crystallization",
          userId: saved.userId,
          sessionId: saved.sessionId,
          episodeId: triggerEpisodeId,
          targetMemoryId: saved.id,
          payload: {
            reason: "l2.policy.updated",
            previousStatus: policy.status,
            status: savedPolicy.status
          },
          createdAt: at
        });
      }
      if (!repeatedGainInput) this.deps.onSkillRewardDrift(savedPolicy, at);
    }
    return saved;
  }

  private policyContributions(policy: Pick<PolicyMeta, "gain" | "support" | "schemaVersion">, rawPolicy: Record<string, unknown>,
    evidence: TraceMeta[], reference: TraceMeta[]) {
    const settings = this.deps.config.algorithm.l2Induction;
    const previous = readPolicyContributions(rawPolicy.gain_contributions) ?? initialPolicyContributions(
      policy.gain, policy.schemaVersion === 2 ? numberOr(rawPolicy.successful_episode_count, 0) : policy.support,
      settings.gainEmaAlpha, settings.tauSoftmax);
    const sources = new Map<string, PolicySourceValues>();
    const supportIds = new Set(evidence.map(trace => trace.id));
    const traces = new Map([...reference, ...evidence].map(trace => [trace.id, trace]));
    for (const trace of traces.values()) {
      const id = trace.episodeId || trace.id;
      const source = sources.get(id) ?? { id, supportValues: [], referenceValues: [] };
      (supportIds.has(trace.id) ? source.supportValues : source.referenceValues).push(trace.value);
      sources.set(id, source);
    }
    return revisePolicySources(previous, [...sources.values()], policy.gain, settings.gainEmaAlpha, settings.tauSoftmax);
  }

  private l2GainReferenceTraces(evidenceTraces: TraceMeta[], triggerEpisodeId?: string): TraceMeta[] {
    const episodeIds = new Set(
      evidenceTraces
        .map((trace) => trace.episodeId)
        .filter((episodeId): episodeId is string => Boolean(episodeId))
    );
    if (triggerEpisodeId) {
      episodeIds.add(triggerEpisodeId);
    }

    const byId = new Map<string, TraceMeta>();
    for (const trace of evidenceTraces) {
      byId.set(trace.id, trace);
    }

    if (episodeIds.size === 0) {
      return [...byId.values()];
    }

    for (const trace of this.deps.repos.memories
      .list({ memoryLayer: "L1", status: "activated" }, 2000)
      .map((memory) => this.deps.traceMeta(memory))
      .filter((trace): trace is TraceMeta =>
        Boolean(trace && trace.episodeId && episodeIds.has(trace.episodeId) && Number.isFinite(trace.value))
      )) {
      byId.set(trace.id, trace);
    }

    return [...byId.values()].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  }

  recordCandidatePoolTrace(
    trace: TraceMeta,
    signature: string,
    at: string
  ): void {
    if (this.deps.config.algorithm.l2Induction.mode === "unified") {
      upsertL2Candidate(this.deps.repos, {
        sourceMemoryId: trace.id, userId: trace.userId, route: "ordinary", at
      });
      return;
    }
    const id = l2CandidateIdFor(signature, trace.id);
    this.deps.repos.runtime.upsertCandidatePoolTrace({
      id,
      userId: trace.userId,
      sessionId: trace.sessionId,
      sourceMemoryId: trace.id,
      candidateKey: signature,
      candidateValue: trace.summary,
      score: trace.priority,
      evidence: {
        traceId: trace.id,
        episodeId: trace.episodeId,
        value: trace.value,
        priority: trace.priority,
        tags: trace.tags
      },
      createdAt: at,
      updatedAt: at,
      expiresAt: this.candidateExpiresAt(at)
    });
  }

  isTraceEligibleForL2(trace: TraceMeta): boolean {
    const internal = trace.memory.properties.internal_info;
    const metadata = isRecord(internal.trace) ? internal.trace : {};
    const rawId = [internal.source_raw_turn_id, internal.raw_turn_id, metadata.raw_turn_id, trace.memory.info.raw_turn_id]
      .find(value => value != null && value !== "");
    if (rawId !== undefined) {
      const source = this.deps.repos.runtime.resolveL1Source(trace.id);
      if (!source || source.rawTurnId !== rawId || source.episodeId !== trace.episodeId) return false;
    }
    return trace.memory.properties.internal_info.policy_eligible !== false &&
      trace.memory.properties.internal_info.evidence_status !== "provisional" &&
      trace.memory.properties.internal_info.evidence_status !== "disputed" &&
      trace.value >= this.deps.config.algorithm.l2Induction.minTraceValue &&
      (this.deps.config.algorithm.l2Induction.mode === "unified" || Boolean(trace.vecSummary ?? trace.vecAction));
  }

  /** Admission gates do not invalidate already accepted special-route evidence. */
  isPolicyEvidenceValid(trace: TraceMeta, policy: PolicyMeta): boolean {
    if (trace.memory.deletedAt || trace.memory.status !== "activated") return false;
    const raw = trace.rawTurnId ? this.deps.repos.runtime.getRawTurn(trace.rawTurnId) : undefined;
    if (raw && (raw.deletedAt || raw.redactedAt || raw.userId !== trace.userId)) return false;
    const rawPolicy = isRecord(policy.memory.properties.internal_info.policy) ? policy.memory.properties.internal_info.policy : {};
    const admission = isRecord(rawPolicy.source_admissions) ? rawPolicy.source_admissions[trace.id] : undefined;
    const recordedRewardOnly = isRecord(admission) && Array.isArray(admission.signals) && admission.signals.length > 0 &&
      admission.signals.every(signal => isRecord(signal) && signal.sourceBasis === "implicit_failure_analysis" &&
        !signal.feedbackId && !signal.repairId);
    // Older unified rows can be attributed only when their entire recorded basis is task failure.
    const legacyBases = stringArray(rawPolicy.source_basis);
    const legacyRewardOnly = admission === undefined && policy.sourceFeedbackIds.length === 0 &&
      stringArray(rawPolicy.source_repair_ids).length === 0 && legacyBases.length > 0 &&
      legacyBases.every(basis => basis === "implicit_failure_analysis");
    if (recordedRewardOnly || legacyRewardOnly) {
      const episode = trace.episodeId ? this.deps.repos.runtime.getEpisode(trace.episodeId) : undefined;
      if (!episode || episode.userId !== trace.userId || episode.status !== "closed" || episode.rewardDetail.skipped === true || typeof episode.rTask !== "number" ||
          episode.rTask > this.deps.config.algorithm.negativeExperience.failureRTaskThreshold) return false;
    }
    const special = policy.sourceFeedbackIds.length > 0 || stringArray(rawPolicy.special_source_trace_ids).includes(trace.id) ||
      ["failure_avoidance", "repair_instruction", "preference", "verifier_feedback"].includes(policy.experienceType);
    if (policy.schemaVersion !== 2 && !special) return this.isTraceEligibleForL2(trace);
    const info = trace.memory.properties.internal_info;
    return info.evidence_status !== "provisional" && info.evidence_status !== "disputed";
  }

  private markCandidatePoolPromoted(
    userId: string,
    signature: string,
    sourceMemoryIds: string[],
    policyId: string,
    at: string
  ): void {
    this.deps.repos.runtime.markCandidatePoolPromoted({
      userId,
      candidateKey: signature,
      sourceMemoryIds,
      policyId,
      at
    });
  }

  private candidateExpiresAt(at: string): string {
    const ttlMs = this.deps.config.algorithm.l2Induction.candidateTtlDays * 24 * 60 * 60 * 1000;
    return new Date(Date.parse(at) + ttlMs).toISOString();
  }

  private isArchivedEvolutionMemory(memory: MemoryRow): boolean {
    if (memory.status === "archived") return true;
    if (memory.memoryLayer === "L2") {
      return policyMetaFromMemory(memory)?.status === "archived";
    }
    if (memory.memoryLayer === "Skill") {
      return skillMetaFromMemory(memory)?.status === "archived";
    }
    return false;
  }
}

export function updatePolicyStats(memory: MemoryRow, input: {
  support: number;
  gain: number;
  rawGain: number;
  status: PolicyLifecycleStatus;
  sourceEpisodeIds: string[];
  sourceTraceIds: string[];
  updatedAt: string;
}): MemoryRow {
  const currentPolicy = policyMetaFromMemory(memory);
  const internalPolicy = isRecord(memory.properties.internal_info.policy)
    ? memory.properties.internal_info.policy
    : {};

  const status = memoryStatusForLifecycleStatus(input.status);
  const nextPolicy = {
    ...internalPolicy,
    support: input.support,
    gain: input.gain,
    raw_gain: input.rawGain,
    status: input.status,
    source_episode_ids: input.sourceEpisodeIds,
    source_trace_ids: input.sourceTraceIds
  };

  const body = currentPolicy?.schemaVersion === 2 ? memory.memoryValue : currentPolicy
    ? renderPolicyBody({
        title: currentPolicy.title,
        trigger: currentPolicy.trigger,
        procedure: currentPolicy.procedure,
        verification: currentPolicy.verification,
        boundary: currentPolicy.boundary,
        support: input.support,
        gain: input.gain,
        rawGain: input.rawGain,
        confidence: currentPolicy.confidence,
        sourceTraceIds: input.sourceTraceIds
      })
    : memory.memoryValue;

  return {
    ...memory,
    status,
    memoryValue: body,
    info: {
      ...memory.info,
      support: input.support,
      gain: input.gain,
      raw_gain: input.rawGain,
      policy_confidence: currentPolicy?.confidence,
      status: input.status,
      source_memory_ids: input.sourceTraceIds
    },
    properties: {
      ...memory.properties,
      status,
      info: {
        ...(memory.properties?.info ?? {}),
        support: input.support,
        gain: input.gain,
        raw_gain: input.rawGain,
        policy_confidence: currentPolicy?.confidence,
        status: input.status,
        source_memory_ids: input.sourceTraceIds
      },
      internal_info: {
        ...(memory.properties?.internal_info ?? {}),
        source_memory_ids: input.sourceTraceIds,
        source_l1_memory_ids: input.sourceTraceIds,
        support: input.support,
        gain: input.gain,
        raw_gain: input.rawGain,
        policy_confidence: currentPolicy?.confidence,
        status: input.status,
        source_episode_ids: input.sourceEpisodeIds,
        source_trace_ids: input.sourceTraceIds,
        policy: nextPolicy
      }
    },
    updatedAt: input.updatedAt
  };
}

function renderPolicyBody(draft: Pick<PolicyDraft, "title" | "trigger" | "procedure" | "verification" | "boundary" | "support" | "gain" | "rawGain" | "confidence" | "sourceTraceIds">): string {
  return [
    draft.title,
    `Trigger: ${draft.trigger}`,
    `Procedure: ${draft.procedure}`,
    `Verification: ${draft.verification}`,
    `Boundary: ${draft.boundary}`,
    `Support: ${draft.support}`,
    `Gain: ${roundNumber(draft.gain)}`,
    `Raw gain: ${roundNumber(draft.rawGain)}`,
    `Confidence: ${roundNumber(draft.confidence)}`,
    `Evidence: ${draft.sourceTraceIds.join(", ")}`
  ].join("\n");
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function l2InductionInvalidReason(result: unknown): string | null {
  if (!isRecord(result)) return "llm-failed: l2.induction.invalid: non-object output";
  if (!firstString(result.title)) return "llm-failed: l2.induction.invalid: missing title";
  if (!firstString(result.trigger)) return "llm-failed: l2.induction.invalid: missing trigger";
  if (firstString(result.title) === firstString(result.trigger)) {
    return "llm-failed: l2.induction.invalid: title matches trigger";
  }
  if (!firstString(result.procedure, result.action)) {
    return "llm-failed: l2.induction.invalid: missing procedure";
  }
  if (
    !firstString(result.boundary) &&
    stringArray(result.exclusions).length === 0 &&
    stringArray(result.caveats).length === 0
  ) {
    return "llm-failed: l2.induction.invalid: missing exclusions";
  }
  return null;
}

function inferPolicyFreshness(text: string): "stable" | "dynamic" {
  return /(?:当前|实时|最新|业务数据|数据源|市场|库存|价格|策略变化|产品行为|外部\s*API)|\b(?:current|latest|live|real[- ]time|business data|data source|market|inventory|price|external api|product behavior)\b/i
    .test(text)
    ? "dynamic"
    : "stable";
}

function uniq<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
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

const SKILL_HTML_BLOCK_RE = /<\s*(script|style|iframe|object|embed|svg|math|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const SKILL_DANGEROUS_TAG_RE = /<\/?\s*(script|style|iframe|object|embed|svg|math|template)\b[^>]*>/gi;
const SKILL_HTML_TAG_RE = /<\/?[a-z][a-z0-9:-]*(?:\s+[^<>]*)?>/gi;
const SKILL_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SKILL_MARKDOWN_LINK_RE = /(!?)\[([^\]\n]*)\]\(((?:\\.|[^()\n]|\([^()\n]*\))+\))/g;

function stripUnsafeHtml(text: string): string {
  return text
    .replace(SKILL_HTML_BLOCK_RE, "")
    .replace(SKILL_HTML_TAG_RE, "");
}

function stripDangerousHtmlBlocks(text: string): string {
  return text.replace(SKILL_HTML_BLOCK_RE, "").replace(SKILL_DANGEROUS_TAG_RE, "");
}

function stripDangerousMarkdownLinks(text: string): string {
  return text.replace(
    SKILL_MARKDOWN_LINK_RE,
    (_match, bang: string, label: string, rawUrl: string) => {
      const url = rawUrl.trim();
      const firstToken = url.split(/\s+/)[0] ?? "";
      if (!isSafeLinkTarget(firstToken)) return `${bang}${label}`;
      return `${bang}[${label}](${url})`;
    }
  );
}

function isSafeLinkTarget(raw: string): boolean {
  const target = raw.trim().replace(/^['"<]+|[>"']+$/g, "");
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

function roundNumber(value: number, digits = 4): number {
  const base = Math.pow(10, digits);
  return Math.round(value * base) / base;
}

function memoryStatusForLifecycleStatus(status: PolicyLifecycleStatus): "activated" | "resolving" | "archived" {
  if (status !== "candidate" && status !== "active") return "archived";
  return status === "candidate" ? "resolving" : "activated";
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
