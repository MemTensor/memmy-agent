import { setTimeout as pause } from "node:timers/promises";
import { createMemoryLogger } from "../../logging/logger.js";
import { embedSideDivePassages, embedSideDiveQuery } from "../../model/embedder.js";
import type { MemoryRepository } from "../../storage/repositories.js";
import { digest, SideDiveVectorCache } from "../../storage/side-dive-vector-cache.js";
import type { MemoryRow } from "../../types.js";
import { passages } from "./side-dive-passages.js";

const logger = createMemoryLogger("side-dive-index");
type Item = { id: string; updatedAt: string; text: string };
type Entry = { fingerprint: string; vector: Float32Array };
export type IndexState = "loading" | "indexing" | "ready" | "unavailable" | "disabled";

function dot(query: number[], vector: Float32Array, offset: number): number {
  let sum = 0;
  for (let i = 0; i < 384; i++) sum += query[i]! * vector[offset + i]!;
  return sum;
}

// Short, unchanged v1 entries remain valid. Longer records must also match
// their tail and their complete vector count before reuse.
function fingerprint(item: Item) { return digest(item.text); }

// Recheck eligibility against the live repository both at restore and at recall.
// Only historical L1/L2 passages from the startup scan can enter the disk cache.
export class SideDiveIndex {
  private entries = new Map<string, Entry>();
  private state: IndexState = "loading";
  private start = 0;
  private checked = 0;
  private revision = "";
  private warmMs = 0;
  private indexed = 0;
  private restored = 0;
  private skipped = 0;
  private total = 0;
  private foreground = 0;
  private closed = false;
  private cache?: SideDiveVectorCache;

  constructor(private memories: MemoryRepository, private owner: string,
    private read: (row: MemoryRow) => string | undefined, private path?: string) {}

  prepare() {
    if (!this.closed && (!this.start || (this.state === "unavailable" && Date.now() - this.start > 30000))) {
      void this.build();
    } else if (!this.closed && this.state === "ready" && Date.now() - this.checked >= 30000) {
      // Only an active client asks for refreshes. Do not poll the user's
      // database in the background after the startup pass has finished.
      this.checked = Date.now();
      try {
        const rows = this.memories.sideDiveIndexRows(this.owner);
        if (digest(JSON.stringify(rows)) !== this.revision || (this.path && !this.cache)) void this.build(rows);
      } catch (error) {
        logger.warn("index.refresh_failed", { code: (error as NodeJS.ErrnoException).code });
      }
    }
    return this.status();
  }

  private status() {
    return { state: this.state, total: this.total, indexed: this.indexed, restored: this.restored,
      persistent: !!this.cache, skipped: this.skipped, warmMs: this.warmMs };
  }

  // A read-only volume or a full disk must not interrupt ordinary memory or
  // prevent local MiniLM recall. Report the loss of persistence explicitly.
  private disk<T>(operation: (cache: SideDiveVectorCache) => T) {
    try {
      if (this.cache) return operation(this.cache);
    } catch (error) {
      this.cache?.close();
      this.cache = undefined;
      logger.warn("index.cache_failed", { code: (error as NodeJS.ErrnoException).code });
    }
  }

  private async build(snapshot?: ReturnType<MemoryRepository["sideDiveIndexRows"]>) {
    this.start = Date.now();
    this.total = this.skipped = this.indexed = this.restored = 0;
    this.state = "loading";
    logger.info("index.start", { model: "all-MiniLM-L6-v2", dim: 384 });
    try {
      const probe = await embedSideDiveQuery("预热");
      if (this.closed) return;
      this.warmMs = Date.now() - this.start;
      if (probe?.length !== 384) throw Error("MiniLM unavailable");
      if (!this.cache && this.path) {
        try {
          this.cache = new SideDiveVectorCache(this.path);
        } catch (error) {
          logger.warn("index.open_failed", { code: (error as NodeJS.ErrnoException).code });
        }
      }
      const rows = snapshot ?? this.memories.sideDiveIndexRows(this.owner);
      this.revision = digest(JSON.stringify(rows));
      this.checked = Date.now();
      const ids = rows.map(row => row.id);
      const keep = new Set<string>();
      this.total = ids.length;
      this.state = "indexing";
      logger.info("index.build", this.status());
      for (let i = 0; i < ids.length; i += 32) {
        if (this.closed) return;
        const page = ids.slice(i, i + 32);
        const pending: Item[] = [];
        let eligible = 0;
        for (const row of this.memories.getManyWithoutVectors(page)) {
          const text = this.read(row);
          if (!text) continue;
          eligible++;
          const item = { id: row.id, updatedAt: row.updatedAt, text };
          const key = digest(row.id);
          keep.add(key);
          const hash = fingerprint(item);
          const vector = this.disk(cache => cache.read(key, hash, passages(text).length));
          if (vector) {
            this.entries.set(row.id, { fingerprint: hash, vector });
            this.restored++;
            this.indexed++;
          } else pending.push(item);
        }
        this.skipped += page.length - eligible;
        for (let j = 0; j < pending.length; j += 4) {
          // Start immediately, without a panel heartbeat or the normal embedding
          // job queue. Yield between batches for foreground requests and shutdown.
          while (this.foreground && !this.closed) await pause(2, undefined, { ref: false });
          if (this.closed) return;
          const items = pending.slice(j, j + 4);
          await this.encode(items, true);
          if (this.closed) return;
          this.disk(cache => cache.write(items.map(item => ({ key: digest(item.id), ...this.entries.get(item.id)! }))));
          this.indexed += items.length;
          if (j + 4 < pending.length) await pause(1, undefined, { ref: false });
        }
        if (i + 32 < ids.length) await pause(1, undefined, { ref: false });
      }
      this.disk(cache => cache.prune(keep));
      for (const id of this.entries.keys()) if (!keep.has(digest(id))) this.entries.delete(id);
      this.state = "ready";
      logger.info("index.ready", { ...this.status(), elapsedMs: Date.now() - this.start });
    } catch (error) {
      if (this.closed) return;
      this.state = "unavailable";
      this.start = Date.now();
      logger.warn("index.failed", { ...this.status(), code: (error as NodeJS.ErrnoException).code });
    }
  }

  private async encode(items: Item[], background = false) {
    const missing = items.filter(item => this.entries.get(item.id)?.fingerprint !== fingerprint(item));
    if (!missing.length) return;
    const parts = missing.map(item => passages(item.text));
    const texts = missing.flatMap((item, i) => parts[i]!.map(({ start, end }) => item.text.slice(start, end)));
    const values: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 8) {
      if (i) await pause(1, undefined, { ref: false });
      while (background && this.foreground && !this.closed) await pause(2, undefined, { ref: false });
      if (this.closed) return;
      const batch = texts.slice(i, i + 8);
      const result = await embedSideDivePassages(batch);
      if (this.closed) return;
      if (result.length !== batch.length || result.some(row => row.length !== 384)) throw Error("MiniLM unavailable");
      values.push(...result);
    }
    let cursor = 0;
    missing.forEach((item, i) => {
      const vector = new Float32Array(parts[i]!.length * 384);
      for (let p = 0; p < parts[i]!.length; p++) vector.set(values[cursor++]!, p * 384);
      if (this.entries.size >= 54000) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(item.id, { fingerprint: fingerprint(item), vector });
    });
  }

  nearest(query: number[]): string[] {
    if (this.closed || query.length !== 384) return [];
    const top: { id: string; score: number }[] = [];
    for (const [id, entry] of this.entries) {
      let score = -Infinity;
      for (let i = 0; i < entry.vector.length; i += 384) score = Math.max(score, dot(query, entry.vector, i));
      if (score < 0.65 || (top.length === 8 && score <= top[7]!.score)) continue;
      top.push({ id, score });
      top.sort((a, b) => b.score - a.score);
      if (top.length > 8) top.pop();
    }
    return top.map(hit => hit.id);
  }

  async score(query: number[], items: Item[], signal?: AbortSignal) {
    const scores = new Map<string, number[]>();
    if (this.closed || signal?.aborted || query.length !== 384) return scores;
    this.foreground++;
    try {
      // Prioritize the active shortlist while the rest of the index warms.
      // Bound cold-start work by passage count. An unindexed long document
      // can still be selected by keywords while the startup pass catches up.
      let remaining = 8;
      const missing = items.filter(item => {
        if (!remaining || this.entries.get(item.id)?.fingerprint === fingerprint(item)) return false;
        const count = passages(item.text).length;
        if (count > remaining) return false;
        remaining -= count;
        return true;
      });
      if (missing.length) await this.encode(missing);
      if (signal?.aborted || this.closed) return scores;
      for (const item of items) {
        const cached = this.entries.get(item.id);
        if (cached?.fingerprint !== fingerprint(item)) continue;
        const spans: number[] = [];
        for (let i = 0; i < cached.vector.length; i += 384) spans.push(dot(query, cached.vector, i));
        scores.set(item.id, spans);
      }
      return scores;
    } finally {
      this.foreground--;
    }
  }

  close() {
    this.closed = true;
    this.cache?.close();
    this.cache = undefined;
    this.entries.clear();
  }
}
