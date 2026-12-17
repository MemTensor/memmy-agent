import type { MemoryProcessingRecord, MemoryRow } from "../../types.js";
import type { Repositories } from "../../storage/repositories.js";
import { readableGrams, recallMetadataReady, recallRevision } from "../../storage/recall-index.js";
import type { GramTable } from "../../storage/recall-grams.js";
import { RecallVectorWindows } from "../../storage/recall-vector-window.js";
import { createRecallSourceResolver } from "./cross-account-candidate-dedup.js";

/** A search owns these reads. Never use them for post-model revalidation. */
export class CandidateReads {
  readonly windows = new RecallVectorWindows();
  readonly useIndex: boolean;
  readonly grams: GramTable | null;
  private revision?: string;
  private readonly rows = new Map<string, MemoryRow>();
  readonly states = new Map<string, MemoryProcessingRecord>();
  sources: ReturnType<typeof createRecallSourceResolver>;

  constructor(private readonly repos: Repositories) {
    this.sources = createRecallSourceResolver(repos);
    // Pin the old path if a new generation is still building. A switch in the
    // middle of a request must not affect its rewrite/refill rounds.
    try {
      this.useIndex = recallMetadataReady(repos.db);
      this.grams = this.useIndex ? readableGrams(repos.db) : null;
    } catch {
      this.useIndex = false;
      this.grams = null;
    }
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
      const missing = ids.filter(id => !this.rows.has(id));
      if (missing.length) {
        const fresh = this.repos.memories.getMany(missing);
        for (const row of fresh) this.rows.set(row.id, row);
        for (const state of this.repos.processing.getMany(missing)) this.states.set(state.memoryId, state);
        this.sources.preload(fresh);
      }
      return ids.map(id => this.rows.get(id)).filter((row): row is MemoryRow => row !== undefined);
    })();
  }
}
