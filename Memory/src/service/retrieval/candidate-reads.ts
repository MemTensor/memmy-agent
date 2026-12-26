import type { MemoryProcessingRecord, MemoryRow } from "../../types.js";
import type { MemorySearchIdHit, Repositories } from "../../storage/repositories.js";
import { pendingRecallIds, readableGrams, recallMetadataReadable, recallRevision, recallSnapshot, routingReadable } from "../../storage/recall-index.js";
import type { GramTable } from "../../storage/recall-grams.js";
import { RecallValueCache } from "../../storage/recall-values.js";
import { RecallVectorWindows, SkillVectorWindows } from "../../storage/recall-vector-window.js";
import { createRecallSourceResolver } from "./cross-account-candidate-dedup.js";

/** A search owns these reads. Never use them for post-model revalidation. */
export class CandidateReads {
  readonly values = new RecallValueCache();
  readonly skills = new SkillVectorWindows();
  private readonly skillRoutes = new Map<string, {hits: MemorySearchIdHit[]; fetched: number}>();
  private skillRevision?: string;
  readonly windows = new RecallVectorWindows();
  readonly useIndex: boolean;
  readonly useRouting: boolean;
  readonly grams: GramTable | null;
  private revision?: string;
  private readonly rows = new Map<string, MemoryRow>();
  readonly states = new Map<string, MemoryProcessingRecord>();
  sources: ReturnType<typeof createRecallSourceResolver>;

  constructor(readonly repos: Repositories) {
    this.sources = createRecallSourceResolver(repos);
    // Pin the old path if a new generation is still building. A switch in the
    // middle of a request must not affect its rewrite/refill rounds.
    try {
      const pinned = recallSnapshot(repos.db, () => {
        const useIndex = recallMetadataReadable(repos.db);
        return {useIndex, useRouting: useIndex && routingReadable(repos.db),
          grams: useIndex ? readableGrams(repos.db) : null};
      });
      this.useIndex = pinned.useIndex;
      this.useRouting = pinned.useRouting;
      this.grams = pinned.grams;
    } catch {
      this.useIndex = false;
      this.useRouting = false;
      this.grams = null;
    }
  }

  /** Keep reserves private: only the logical prefix can influence grouping or scores. */
  skillRoute(key: string, limit: number, fetch: (take: number) => MemorySearchIdHit[]): MemorySearchIdHit[] {
    const revision = recallRevision(this.repos.db);
    if (this.skillRevision !== revision) {
      this.skillRoutes.clear();
      this.skillRevision = revision;
    }
    let page = this.skillRoutes.get(key);
    if (!page || (page.hits.length === page.fetched && page.fetched < limit)) {
      const fetched = page ? limit : limit + 12;
      page = {hits: fetch(fetched), fetched};
      this.skillRoutes.set(key, page);
    }
    return page.hits.slice(0, limit);
  }

  read(ids: string[]): MemoryRow[] {
    if (!ids.length) return [];
    const db = this.repos.db;
    return db.transaction(() => {
      const revision = recallRevision(db);
      if (revision !== this.revision) {
        this.rows.clear();
        this.states.clear();
        this.sources = createRecallSourceResolver(this.repos);
        this.revision = revision;
      }
      const pending = pendingRecallIds(db, ids);
      const missing = ids.filter(id => !this.rows.has(id) && !pending.has(id));
      if (missing.length) {
        const fresh = this.repos.memories.getMany(missing);
        for (const row of fresh) this.rows.set(row.id, row);
        for (const state of this.repos.processing.getMany(missing)) this.states.set(state.memoryId, state);
        this.sources.preload(fresh);
      }
      return ids.filter(id => !pending.has(id)).map(id => this.rows.get(id)).filter((row): row is MemoryRow => row !== undefined);
    })();
  }
}
