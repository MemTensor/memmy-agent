import { setImmediate as yieldToIO } from "node:timers/promises";
import { interactiveModelSignal } from "../../model/request-scope.js";
import { isRecord } from "../../utils/json.js";
import type {
  CompiledRetrievalQuery,
  SeededChannelScores
} from "../../algorithm/plugin-algorithms.js";
import {
  importedSkillBodyPatternTerms,
  isMemoryReadyForRetrieval
} from "../../algorithm/plugin-algorithms.js";
import {
  Repositories,
  type MemorySearchIdHit
} from "../../storage/repositories.js";
import type {
  MemoryFilter,
  MemoryLayer,
  MemoryRow
} from "../../types.js";
import { isImportedSkill, normalizeSkillName } from "../../storage/imported-skill.js";
import { CandidateReads } from "./candidate-reads.js";
import { type RecallSourceRow, deduplicateCrossAccountMemoryCandidates } from "./cross-account-candidate-dedup.js";

export function dedupeStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export interface RecallRouteDiagnostic {
  channel: string;
  rounds: number;
  rawHits: number;
  duplicateHits: number;
  unknownIdentityCount: number;
  metadataRows: number;
  durationMs?: number;
  uniqueCandidates: number;
  stopReason: "target_met" | "scope_exhausted" | "work_budget_limited" | "deadline" | "cancelled" | "error" | "no_progress";
}

interface CandidateScope {
  userId: string;
  layers: MemoryLayer[];
  tags?: string[];
  projectId?: string | null;
}

interface IndexedCandidatePoolDependencies {
  repos: Repositories;
  memoryHasImportPipeline(memory: MemoryRow): boolean;
}

// A provider can finish after cancellation or after a synchronous route has
// consumed the budget. A late vector never enters the scorer or a refill.
async function waitForVector(
  pending: Promise<number[] | undefined>, deadlineAt: number, signal?: AbortSignal
): Promise<number[] | undefined> {
  let timer: NodeJS.Timeout | undefined;
  let stop!: () => void;
  const stopped = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined);
    if (signal?.aborted || Date.now() >= deadlineAt) return stop();
    timer = setTimeout(stop, Math.ceil(deadlineAt - Date.now()));
    signal?.addEventListener("abort", stop, {once: true});
  });
  try {
    const vector = await Promise.race([pending, stopped]);
    return !signal?.aborted && Date.now() < deadlineAt && vector?.length ? vector : undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

export class IndexedCandidatePool {
  constructor(private readonly deps: IndexedCandidatePoolDependencies) {}

  private candidateFilter(input: CandidateScope): MemoryFilter {
    const baseFilter: MemoryFilter = {
      memoryLayer: input.layers,
      status: ["activated", "resolving"],
      ...(input.layers.includes("Skill") ? { eligibleImportedSkillsOnly: true } : {})
    };
    const scopedFilter = input.layers.includes("L1") && input.projectId !== undefined
      ? { ...baseFilter, workMemoryUserId: input.userId, workMemoryProjectId: input.projectId }
      : baseFilter;
    return input.tags?.length ? { ...scopedFilter, tags: input.tags } : scopedFilter;
  }

  retrievalCandidateCount(input: CandidateScope): number {
    return this.deps.repos.memories.count(this.candidateFilter(input));
  }

  hasRetrievalCandidates(input: CandidateScope, repos = this.deps.repos): boolean {
    return input.layers.length > 0 && repos.memories.exists(this.candidateFilter(input));
  }

  hasRetrievalVectorCandidates(input: CandidateScope, repos = this.deps.repos): boolean {
    return input.layers.length > 0 && repos.memories.hasVectorRows(this.candidateFilter(input));
  }

  async indexedRetrievalCandidatePool(input: {
    userId: string;
    reads?: CandidateReads;
    skillReads?: CandidateReads;
    installedSkillNames?: ReadonlySet<string>;
    compiledQuery: CompiledRetrievalQuery;
    queryVector?: number[];
    pendingVector?: Promise<number[] | undefined>;
    layers: MemoryLayer[];
    tags?: string[];
    projectId?: string | null;
    targetSkillId?: string;
    currentAgentId?: string;
    excludeTraceRawTurnIds?: ReadonlySet<string>;
    budget?: { maxRows?: number; maxMetadataRows?: number; deadlineAt?: number; signal?: AbortSignal; usage?: {rows: number; metadataRows: number} };
    config: {
      tier1TopK: number;
      tier2TopK: number;
      tier3TopK: number;
      candidatePoolFactor: number;
      keywordTopK: number;
      tagFilter: "auto" | "on" | "off";
    };
  }): Promise<{
    memories: MemoryRow[];
    channelScoresByMemory: ReadonlyMap<string, SeededChannelScores>;
    diagnostics: RecallRouteDiagnostic[];
    queryVector?: number[];
  }> {
    const diagnostics: RecallRouteDiagnostic[] = [];
    const usage = input.budget?.usage ?? {rows: 0, metadataRows: 0};
    const work = {deadlineAt: input.budget?.deadlineAt ?? Date.now() + 5_000,
      maxRows: input.budget?.maxRows ?? 10_000, maxMetadataRows: input.budget?.maxMetadataRows ?? 50_000};
    // An expired request must stop even before its timer runs. A standalone pool
    // cancellation still returns verified partial results and diagnostics.
    const stopReason = () => {
      interactiveModelSignal()?.throwIfAborted();
      if (input.budget?.signal?.aborted) return "cancelled";
      if (Date.now() >= work.deadlineAt) return "deadline";
      return undefined;
    };
    const reads = input.reads ?? new CandidateReads(this.deps.repos);
    const skillReads = input.skillReads ?? reads;
    const skillRepos = skillReads.repos;
    const installed = input.installedSkillNames ?? (input.layers.includes("Skill") && input.currentAgentId
      ? skillRepos.listInstalledSkillNamesForAgent(input.currentAgentId) : new Set<string>());
    const skillIds = new Set<string>();
    const groupCache = new Map<string, string[]>();
    const recentGroups = new Set<string>();
    const keyOf = (memory: RecallSourceRow) => reads.sources(memory) ?? `id:${memory.id}`;
    let groupRevision = reads.sources;
    const load = (ids: string[]) => {
      const rows = reads.read(ids);
      if (reads.sources !== groupRevision) {
        groupCache.clear();
        groupRevision = reads.sources;
      }
      return rows;
    };
    const refill = async (filter: MemoryFilter, limit: number, channel: string,
      run: (filter: MemoryFilter, limit: number, onWindow: (ids: string[], more: boolean) => void) => MemorySearchIdHit[]) => {
      if (filter.memoryLayer !== "L1") {
        try {
          const hits = run(filter, limit, () => {});
          return stopReason() ? [] : hits;
        }
        catch { diagnostics.push({channel,rounds:1,rawHits:0,duplicateHits:0,unknownIdentityCount:0,metadataRows:0,uniqueCandidates:0,stopReason:"error"});return []; }
      }
      const routeStarted=Date.now();
      const accepted = new Map<string, MemorySearchIdHit>();
      const excluded = new Set<string>();
      const unknownIdentities = new Set<string>();
      const diagnostic: RecallRouteDiagnostic = {channel, rounds: 0, rawHits: 0, duplicateHits: 0, unknownIdentityCount: 0, metadataRows: 0, uniqueCandidates: 0, stopReason: "scope_exhausted"};
      diagnostics.push(diagnostic);
      const batchSize = Math.max(1, Math.min(256, limit));
      for (let round=0; round<128; round++) {
        if (accepted.size >= limit) {diagnostic.stopReason="target_met"; break;}
        const stop = stopReason();
        if (stop) { diagnostic.stopReason = stop; break; }
        if (usage.rows >= work.maxRows || usage.metadataRows >= work.maxMetadataRows) {diagnostic.stopReason="work_budget_limited"; break;}
        let window: string[] | undefined;
        let windowMore = false;
        const size = Math.min(batchSize, work.maxRows - usage.rows);
        let hits: MemorySearchIdHit[];
        try {
          hits = run({...filter, excludedIds: [...excluded]}, size,
            (ids, more) => {window=ids; windowMore=more;});
        } catch {diagnostic.stopReason="error"; break;}
        const late = stopReason();
        if (late) { diagnostic.stopReason = late; break; }
        diagnostic.rounds++;
        usage.rows += hits.length;
        diagnostic.rawHits += hits.length;
        const fresh = hits.filter(hit => !excluded.has(hit.id));
        const memories = load(dedupeStrings(fresh.map(hit => hit.id)));
        const memoriesById = new Map(memories.map(memory => [memory.id, memory]));
        const before = excluded.size;
        for (const hit of fresh) {
          excluded.add(hit.id);
          const memory = memoriesById.get(hit.id);
          if (!memory) continue;
          const key = keyOf(memory);
          if (key.startsWith("id:")) unknownIdentities.add(memory.id);
          if (!this.isMemoryReadyForRetrieval(memory, reads)) continue;
          const trace = isRecord(memory.properties.internal_info.trace) ? memory.properties.internal_info.trace : undefined;
          const raw = trace?.raw_turn_id ?? memory.info.raw_turn_id;
          if (typeof raw === "string" && input.excludeTraceRawTurnIds?.has(raw)) recentGroups.add(key);
          if (!key.startsWith("id:") && !groupCache.has(key) &&
            (accepted.has(key) || Boolean(input.excludeTraceRawTurnIds?.size))) {
            const turn = memory.info.turn_id ?? trace?.turn_id;
            if (typeof turn === "string") {
              const remaining = Math.max(0, work.maxMetadataRows - usage.metadataRows);
              const cap = Math.min(10_000, remaining);
              const members = this.deps.repos.memories.recallSourceCandidates(turn, filter, cap + 1, typeof trace?.step_index === "number" ? trace.step_index : undefined);
              usage.metadataRows += members.length;
              diagnostic.metadataRows += members.length;
              if (members.length > cap) {
                diagnostic.stopReason="work_budget_limited";
                break;
              }
              reads.sources.preload(members);
              const sameSource=members.filter(row => keyOf(row) === key);
              groupCache.set(key, sameSource.map(row => row.id));
              if (sameSource.some(row => {
                const meta=isRecord(row.properties.internal_info.trace) ? row.properties.internal_info.trace : undefined;
                const id=meta?.raw_turn_id ?? row.info.raw_turn_id;
                return typeof id === "string" && input.excludeTraceRawTurnIds?.has(id);
              })) recentGroups.add(key);
            }
          }
          for (const id of groupCache.get(key) ?? []) excluded.add(id);
          if (recentGroups.has(key)) {accepted.delete(key); continue;}
          const previous = accepted.get(key);
          if (previous) diagnostic.duplicateHits++;
          if (previous && hit.channel?.startsWith("vec") && hit.score > previous.score) {
            accepted.set(key, hit);
          }
          if (!previous) {
            // Text routes are ranked across source groups, never reset at a page boundary.
            accepted.set(key, {...hit, score: hit.channel === "fts" || hit.channel === "pattern" || hit.channel === "structural"
              ? 1 / (accepted.size + 1) : hit.score});
          }
        }
        if (diagnostic.stopReason === "work_budget_limited") break;
        if (accepted.size >= limit) {diagnostic.stopReason="target_met"; break;}
        if (window && hits.length < size) {
          for (const id of window) excluded.add(id);
          // A window with no usable vectors can have more compatible metadata behind it.
          if (!windowMore) {diagnostic.stopReason="scope_exhausted"; break;}
          usage.rows += Math.max(0, window.length - hits.length);
        } else if (!window && hits.length < size) {diagnostic.stopReason="scope_exhausted"; break;}
        if (excluded.size === before) {diagnostic.stopReason="no_progress"; break;}
        if (round === 127) diagnostic.stopReason="work_budget_limited";
        else await yieldToIO();
      }
      diagnostic.uniqueCandidates=Math.min(accepted.size,limit);
      diagnostic.unknownIdentityCount=unknownIdentities.size;
      diagnostic.durationMs=Date.now()-routeStarted;
      return [...accepted.values()].slice(0,limit);
    };
    let queryVector = input.queryVector?.length ? input.queryVector : undefined;
    const ready = input.pendingVector && input.layers.length
      ? waitForVector(input.pendingVector, work.deadlineAt, input.budget?.signal)
      : undefined;
    const commonFilter: MemoryFilter = {
      status: ["activated", "resolving"],
      ...(input.tags?.length ? { tags: input.tags } : {})
    };
    const skillFilter: MemoryFilter = {
      ...commonFilter,
      memoryLayer: "Skill",
      eligibleImportedSkillsOnly: true,
      ...(input.targetSkillId ? { ids: [input.targetSkillId] } : {}),
      ...(input.currentAgentId ? { excludedImportedSkillSourceAgentId: input.currentAgentId } : {})
    };
    const importedBodyTerms = importedSkillBodyPatternTerms(input.compiledQuery);
    const collectRoutes = (layers: readonly MemoryLayer[], extraPool: number): Array<Promise<MemorySearchIdHit[]>> => {
      const routeTasks: Array<Promise<MemorySearchIdHit[]>> = [];
      for (const layer of layers) {
        const routeReads = layer === "Skill" ? skillReads : reads;
        const repository = routeReads.repos.memories;
        const markLayer = (hits: MemorySearchIdHit[]) => {
          if (layer === "Skill") for (const hit of hits) skillIds.add(hit.id);
          return hits;
        };
        const addRoute = (run: () => MemorySearchIdHit[] | Promise<MemorySearchIdHit[]>): void => {
          // L1 records the precise stop reason in refill, including on its first page.
          routeTasks.push(Promise.resolve().then(() => layer !== "L1" && stopReason() ? [] : run()).then(markLayer));
        };
        const filter: MemoryFilter = layer === "Skill" ? skillFilter : {
          ...commonFilter,
          memoryLayer: layer,
          ...(layer === "L1" && input.projectId !== undefined
            ? { workMemoryUserId: input.userId, workMemoryProjectId: input.projectId }
            : {})
        };
        const vectorPool = this.retrievalVectorPoolSize(layer, input.config) + extraPool;
        const keywordPool = this.retrievalKeywordPoolSize(layer, input.config) + extraPool;

        // Reserve the vector slot in the original order. Text routes can run
        // immediately, while this slot waits for the shared network request.
        if (queryVector || ready) {
          const runVector = async () => {
            const vector = ready ? await ready : queryVector;
            const stop = stopReason();
            if (stop && layer === "L1") {
              for (const channel of ["vec_summary", "vec_action"]) {
                diagnostics.push({channel, rounds:0, rawHits:0, duplicateHits:0, unknownIdentityCount:0,
                  metadataRows:0, uniqueCandidates:0, stopReason:stop});
              }
            }
            if (!vector || stop) return [];
            queryVector = vector;
            if (layer !== "L1") {
              const hits = repository.searchVectorIds(vector, "vec", filter, vectorPool,
                layer === "Skill" ? {skills: skillReads.skills} : {});
              return stopReason() ? [] : hits;
            }
            const tags = input.config.tagFilter === "off" ? [] : input.compiledQuery.tags;
            const search = (field: "vec_summary" | "vec_action", anyOfTags?: string[]) =>
              refill(filter, vectorPool, field, (scoped, limit, onWindow) =>
                this.deps.repos.memories.searchVectorIds(vector, field, scoped, limit, {
                  anyOfTags, onWindow, windows: reads.windows, useIndex: reads.useIndex, useRouting: reads.useRouting
                }));
            if (!tags.length) return [...await search("vec_summary"), ...await search("vec_action")];
            const tagged = [...await search("vec_summary", tags), ...await search("vec_action", tags)];
            return tagged.length || input.config.tagFilter === "on" ? tagged : search("vec_summary");
          };
          // Always attach to the pending promise, even when a request is
          // cancelled before the first microtask can run.
          routeTasks.push(Promise.resolve().then(runVector).then(markLayer));
        }

        const keyword = (channel: string, terms: unknown, run: (scope: MemoryFilter, take: number) => MemorySearchIdHit[]) => {
          if (layer !== "Skill") return addRoute(() => refill(filter, keywordPool, channel, run));
          const key = JSON.stringify([filter, channel, terms]);
          addRoute(() => refill(filter, keywordPool, channel, () =>
            skillReads.skillRoute(key, keywordPool, take => run(filter, take))));
        };
        if (input.compiledQuery.ftsMatch) {
          keyword("fts", input.compiledQuery.ftsMatch, (scoped, limit) =>
            repository.searchFtsIds(input.compiledQuery.ftsMatch, scoped, limit, layer === "L1", routeReads.useIndex));
        }
        if (input.compiledQuery.patternTerms.length > 0) {
          keyword("pattern", input.compiledQuery.patternTerms, (scoped, limit) =>
            repository.searchPatternIds(input.compiledQuery.patternTerms, scoped, limit, layer === "Skill", routeReads.useIndex, routeReads.grams, routeReads.values));
        }
        if (layer === "Skill" && importedBodyTerms.length > 0) {
          // Both imported routes share actual coverage, so a time-ranked legacy
          // pattern hit cannot overwrite the body route's relevance evidence.
          if (input.compiledQuery.patternTerms.length > 0) {
            keyword("importedPattern", importedBodyTerms, (scoped, take) =>
              repository.searchImportedSkillPatternIds(importedBodyTerms, scoped, take));
          }
          keyword("importedBody", importedBodyTerms, (scoped, take) =>
            repository.searchImportedSkillBodyIds(importedBodyTerms, scoped, take));
        }
        if (layer === "L1" && input.compiledQuery.structuralFragments.length > 0) {
          // Exact identifiers and error signatures have their own shortlist before
          // the channel hits are merged by memory ID.
          addRoute(() => refill(filter, Math.max(input.config.tier2TopK, 10), "structural", (scoped, limit) =>
            this.deps.repos.memories.searchStructuralIds(input.compiledQuery.structuralFragments, scoped, limit, reads.useIndex, reads.grams, reads.values)));
        }
      }
      return routeTasks;
    };

    const routeTasks = collectRoutes(input.layers, 0);
    if (input.targetSkillId && input.layers.includes("Skill") && !stopReason()) {
      const target = skillRepos.memories.listForRecall(skillFilter, 1)[0];
      if (target) skillIds.add(target.id);
      if (target && !stopReason()) routeTasks.push(Promise.resolve([{ id: target.id, score: 1, channel: "vec" }]));
    }
    if (routeTasks.length === 0) {
      return { memories: [], channelScoresByMemory: new Map(), diagnostics };
    }

    const channelScoresByMemory = new Map<string, SeededChannelScores>();
    const seenIds = new Set<string>();
    const loadHits = async (tasks: Array<Promise<MemorySearchIdHit[]>>): Promise<MemoryRow[]> => {
      const flattenedHits = (await Promise.all(tasks)).flat();
      interactiveModelSignal()?.throwIfAborted();
      for (const hit of flattenedHits) {
        if (!hit.channel) continue;
        const scores = channelScoresByMemory.get(hit.id) ?? {};
        scores[hit.channel] = Math.max(scores[hit.channel] ?? -Infinity, hit.score);
        channelScoresByMemory.set(hit.id, scores);
      }
      const newIds = dedupeStrings(flattenedHits.map((hit) => hit.id)).filter((id) => !seenIds.has(id));
      for (const id of newIds) seenIds.add(id);
      if (!skillIds.size) return load(newIds).filter(row => this.isMemoryReadyForRetrieval(row, reads));
      // Preserve the original channel order when hydrating from two read views.
      const ordinary = load(newIds.filter(id => !skillIds.has(id)));
      const skills = skillReads.read(newIds.filter(id => skillIds.has(id)));
      const byId = new Map([...ordinary, ...skills].map(row => [row.id, row]));
      return newIds.flatMap(id => {
        const row = byId.get(id);
        return row && this.isMemoryReadyForRetrieval(row, skillIds.has(id) ? skillReads : reads)
          && this.isSkillVisibleToAgent(row, input.currentAgentId, skillRepos) ? [row] : [];
      });
    };

    const takenNames = new Set<string>();
    const grouped = this.groupImportedSkillsByName(await loadHits(routeTasks), channelScoresByMemory, skillFilter, takenNames, installed, skillRepos);
    let readyMemories = grouped.memories;
    // Same-name copies dropped by grouping would otherwise leave the Skill
    // layer short; widen the Skill queries by the number dropped so far until
    // a round drops nothing or the queries return no new records.
    let removed = grouped.removed;
    let lastRemoved = grouped.removed;
    while (lastRemoved > 0 && input.layers.includes("Skill") && !stopReason()) {
      const seenBefore = seenIds.size;
      const refill = this.groupImportedSkillsByName(
        await loadHits(collectRoutes(["Skill"], removed)),
        channelScoresByMemory,
        skillFilter,
        takenNames, installed, skillRepos
      );
      readyMemories = [...readyMemories, ...refill.memories];
      if (seenIds.size === seenBefore) break;
      removed += refill.removed;
      lastRemoved = refill.removed;
    }
    return { ...deduplicateCrossAccountMemoryCandidates({
      memories: readyMemories,
      repos: this.deps.repos,
      preferredUserId: input.userId,
      resolveSourceKey: reads.sources,
      channelScoresByMemory
    }), diagnostics, queryVector};
  }

  /**
   * Imported skills that share a normalized name are one group and yield one
   * candidate: none when the current Agent already has a skill of that name,
   * otherwise the group's most recently modified current version (looked up
   * across all sources, not only among these candidates). The chosen record
   * takes the best channel scores of the group's candidates.
   */
  private groupImportedSkillsByName(
    memories: readonly MemoryRow[],
    channelScoresByMemory: Map<string, SeededChannelScores>,
    filter: MemoryFilter,
    takenNames: Set<string>,
    installed: ReadonlySet<string>,
    repos: Repositories
  ): { memories: MemoryRow[]; removed: number } {
    const currentAgentId = filter.excludedImportedSkillSourceAgentId;
    const named = memories.filter((memory) => isImportedSkill(memory) && importedSkillName(memory));
    if (named.length === 0) return { memories: [...memories], removed: 0 };
    const names = dedupeStrings(named.map((memory) => importedSkillName(memory)!))
      .filter((name) => !installed.has(name) && !takenNames.has(name));
    const latest = repos.memories.latestImportedSkillsByName(names, filter);
    const groupScores = new Map<string, SeededChannelScores>();
    for (const memory of named) {
      const name = importedSkillName(memory)!;
      const merged = { ...(groupScores.get(name) ?? {}) };
      for (const [channel, score] of Object.entries(channelScoresByMemory.get(memory.id) ?? {})) {
        const key = channel as keyof SeededChannelScores;
        merged[key] = Math.max(merged[key] ?? -Infinity, score as number);
      }
      groupScores.set(name, merged);
    }
    const kept: MemoryRow[] = [];
    let removed = 0;
    for (const memory of memories) {
      const name = isImportedSkill(memory) ? importedSkillName(memory) : undefined;
      if (!name) {
        kept.push(memory);
        continue;
      }
      if (installed.has(name) || takenNames.has(name)) {
        removed += 1;
        continue;
      }
      const chosenId = latest.get(name) ?? memory.id;
      const eligible = repos.memories.listForRecall({ ...filter, ids: [chosenId, memory.id] }, 2)
        .filter(candidate => this.isMemoryReadyForRetrieval(candidate, undefined, repos) && this.isSkillVisibleToAgent(candidate, currentAgentId, repos));
      const usable = eligible.find(candidate => candidate.id === chosenId) ?? eligible[0];
      if (!usable) {
        removed += 1;
        continue;
      }
      takenNames.add(name);
      channelScoresByMemory.set(usable.id, groupScores.get(name) ?? channelScoresByMemory.get(usable.id) ?? {});
      kept.push(usable);
    }
    return { memories: kept, removed };
  }

  private isSkillVisibleToAgent(memory: MemoryRow, currentAgentId: string | undefined, repos: Repositories): boolean {
    if (memory.memoryLayer !== "Skill") return true;
    const internal = memory.properties.internal_info;
    if (!isImportedSkill(memory)) return true;
    if (!repos.isImportedSkillEligibleForEmbedding(memory)) return false;
    const sourceAgentId = typeof internal.source_agent_id === "string"
      ? internal.source_agent_id.trim()
      : "";
    if (!sourceAgentId) return false;
    return !currentAgentId || normalizeAgentId(sourceAgentId) !== normalizeAgentId(currentAgentId);
  }

  isMemoryReadyForRetrieval(memory: MemoryRow, reads?: CandidateReads, repos = this.deps.repos): boolean {
    const processing = reads ? reads.states.get(memory.id) : repos.processing.get(memory.id);
    if (!processing || !this.deps.memoryHasImportPipeline(memory)) return isMemoryReadyForRetrieval(memory);
    if (processing.state === "ready" || processing.state === "ready_text_only") return true;
    if (
      processing.state === "embedding_pending" ||
      processing.state === "embedding" ||
      (processing.state === "failed" && processing.stage === "embedding")
    ) {
      return isMemoryReadyForRetrieval(memory);
    }
    return false;
  }

  private retrievalVectorPoolSize(
    layer: MemoryLayer,
    config: {
      tier1TopK: number;
      tier2TopK: number;
      tier3TopK: number;
      candidatePoolFactor: number;
    }
  ): number {
    const topK = layer === "Skill"
      ? config.tier1TopK
      : layer === "L3"
        ? config.tier3TopK
        : config.tier2TopK;
    return Math.max(1, Math.ceil(topK * config.candidatePoolFactor));
  }

  private retrievalKeywordPoolSize(
    layer: MemoryLayer,
    config: {
      tier1TopK: number;
      tier2TopK: number;
      tier3TopK: number;
      keywordTopK: number;
    }
  ): number {
    const topK = layer === "Skill"
      ? config.tier1TopK
      : layer === "L3"
        ? config.tier3TopK
        : config.tier2TopK;
    return Math.max(topK, config.keywordTopK);
  }

  private listAllMemories(filter: MemoryFilter): MemoryRow[] {
    const total = this.deps.repos.memories.count(filter);
    return total <= 0 ? [] : this.deps.repos.memories.list(filter, total);
  }
}

function normalizeAgentId(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function importedSkillName(memory: MemoryRow): string | undefined {
  const internal = memory.properties.internal_info;
  if (typeof internal.normalized_name === "string" && internal.normalized_name) return internal.normalized_name;
  const name = typeof internal.name === "string" ? internal.name : typeof memory.info.title === "string" ? memory.info.title : "";
  return normalizeSkillName(name) || undefined;
}
