import { createMemoryLogger } from "../../logging/logger.js";
import { setTimeout as wait } from "node:timers/promises";
import { embedSideDivePassages, embedSideDiveQuery, sideDiveEmbedding, sideDiveTokenizer } from "../../model/embedder.js";
import type { Repositories } from "../../storage/repositories.js";
import { digest, SideDiveVectorCache, type BuildJob, type DenseHit, type Progress, type Segment } from "../../storage/side-dive-vector-cache.js";
import { sourceVersion } from "../../storage/source-changes.js";
import type { MemoryRow } from "../../types.js";
import { sideDiveDocument, termsFor, type Document } from "./side-dive-fields.js";
import { passages } from "./side-dive-passages.js";
import { SideDiveBuildPace } from "./side-dive-build-pace.js";

const logger = createMemoryLogger("side-dive-index");
const sessionLeaseMs = 8000;
const settleMs = 120;
export type BuildProgress = {
  state: "loading" | "building" | "paused" | "ready" | "disabled" | "unavailable" | "retrying";
  percent: number;
  remainingSeconds?: number;
};
type Meta = { id: string; pos: number; stamp: string };
export type IndexState = "loading" | "indexing" | "ready" | "unavailable" | "disabled";
const stampSql = `SELECT m.rowid pos,m.id,m.updated_at||':'||m.version||':'||coalesce(p.state,'')||':'||
  coalesce(p.stage,'')||':'||coalesce(p.updated_at,'')||':'||coalesce(m.content_hash,'')||':'||
  coalesce(m.visibility,'')||':'||exists(SELECT 1 FROM memory_vector_entries v WHERE v.memory_id=m.id) stamp
  FROM memories m LEFT JOIN memory_processing_state p ON p.memory_id=m.id`;

export class SideDiveIndex {
  private state: IndexState = "loading";
  private cache?: SideDiveVectorCache;
  private progress?: Progress;
  private persistent = false;
  private closed = false;
  private running = false;
  private online = false;
  private timer?: NodeJS.Timeout;
  private warmMs = 0;
  private retryAt = 0;
  private restored = 0;
  private generation = 0;
  private checkAfter = 0;
  private checkAt = 0;
  private sessionUntil = 0;
  private resumeAfter = 0;
  private readonly pace = new SideDiveBuildPace();
  private changed = new Set<string>();
  private foreground = 0;

  constructor(private repos: Repositories, private owner: string,
    private ready: (row: MemoryRow) => boolean, private path?: string) {}

  private get db() { return this.repos.db; }

  private open() {
    if (this.closed) throw Error("SideDive closed");
    const v = sourceVersion(this.db);
    const source = digest(JSON.stringify([v.identity, v.generation, this.owner]));
    if (!this.cache) {
      try {
        this.cache = new SideDiveVectorCache(this.path);
        this.persistent = !!this.path;
      } catch (error) {
        logger.warn("index.open_failed", { code: (error as NodeJS.ErrnoException).code });
        this.cache = new SideDiveVectorCache();
      }
      this.progress = this.cache.progress();
      // Revalidate lightweight processing and vector stamps even if the main
      // source stream is unchanged. Resume interrupted scans at their cursor.
      if (this.progress && this.progress.after === undefined) {
        this.progress.after = 0;
        this.progress.epoch++;
      }
    }
    const p = this.progress;
    if (!p || p.source !== source || p.seq < v.floor || p.seq > v.seq) {
      this.pace.reset();
      const next = { source, seq: v.seq, after: 0, epoch: (p?.epoch ?? 0) + 1 };
      this.cache.write(() => {
        if (!p || p.source !== source) this.cache!.clear();
        this.cache!.checkpoint(next);
      });
      this.progress = next;
      this.restored = 0;
    }
    this.generation = v.generation;
    return this.cache;
  }

  document(row: MemoryRow) {
    return sideDiveDocument(row, this.owner, item => this.ready(item) &&
      (item.memoryLayer !== "Skill" || this.repos.isImportedSkillEligibleForEmbedding(item)));
  }

  documents(ids: string[]) {
    const out = new Map<string, Document>();
    for (const row of this.repos.memories.getManyWithoutVectors(ids)) {
      const doc = this.document(row);
      if (typeof doc !== "string") out.set(row.id, doc);
    }
    return out;
  }

  private sync(cache: SideDiveVectorCache, ids: string[], next: Progress, scan?: Meta[]) {
    const rows = scan ?? this.db.prepare(stampSql + " WHERE m.id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids)) as Meta[];
    const stamps = new Map(rows.map(row => [row.id, row.stamp]));
    let reused = 0;
    cache.write(() => {
      const dirty = ids.filter(id => {
        if (!scan || !cache.valid(id, stamps.get(id)!, next.epoch)) return true;
        reused++;
        return false;
      });
      const docs = new Map(this.repos.memories.getManyWithoutVectors(dirty).map(row => [row.id, this.document(row)]));
      for (const id of dirty) {
        if (cache.sync(id, docs.get(id) ?? "visibility", stamps.get(id) ?? "", next.epoch, termsFor) && scan) reused++;
      }
      if (scan && next.after === undefined) cache.finishScan(next.epoch);
      cache.checkpoint(next);
    });
    this.progress = next;
    this.restored += reused;
  }

  private refresh() {
    const cache = this.open();
    const p = this.progress!;
    if (p.after !== undefined) {
      const rows = this.db.prepare(stampSql + ` WHERE m.rowid>? AND m.user_id=? AND m.status='activated'
        AND m.deleted_at IS NULL ORDER BY m.rowid LIMIT 48`).all(p.after, this.owner) as Meta[];
      this.sync(cache, rows.map(row => row.id), { ...p, after: rows.length < 48 ? undefined : rows.at(-1)!.pos }, rows);
    }
    const current = this.progress!;
    const delta = this.db.prepare("SELECT seq,entity_type,entity_id FROM source_changes WHERE seq>? ORDER BY seq LIMIT 256")
      .all(current.seq) as { seq: number; entity_type: string; entity_id: string }[];
    const updates = [...this.changed].slice(0, 48);
    const ids = new Set(updates);
    for (const change of delta) if (change.entity_type === "memories") ids.add(change.entity_id);
    if (Date.now() >= this.checkAt) {
      const pending = cache.pending(this.checkAfter);
      this.checkAfter = pending.length === 32 ? pending.at(-1)!.rowid : 0;
      this.checkAt = Date.now() + (this.checkAfter ? 500 : 5000);
      for (const row of pending) ids.add(row.id);
    }
    if (ids.size || delta.length) {
      this.sync(cache, [...ids], { ...current, seq: delta.at(-1)?.seq ?? current.seq });
      for (const id of updates) this.changed.delete(id);
    }
    return this.progress!.after !== undefined || delta.length === 256 || this.changed.size > 0;
  }

  notify(id: string) {
    if (this.closed) return;
    this.changed.add(id);
    this.schedule(0);
  }

  private status() {
    const counts = this.cache?.counts() ?? { total: 0, indexed: 0, failed: 0, skipped: 0 };
    return { state: this.state, ...counts, model: sideDiveEmbedding.model, dim: 512,
      modelReady: this.online, generation: this.generation, restored: this.restored,
      pending: counts.total - counts.indexed - counts.failed, scanning: this.progress?.after !== undefined,
      persistent: this.persistent, warmMs: this.warmMs };
  }

  prepare(active = false) {
    if (active) this.sessionUntil = performance.now() + sessionLeaseMs;
    if (!this.cache || (!this.running && this.changed.size)) this.schedule(0);
    return this.status();
  }

  private batchSize(now: number) {
    if (this.foreground || now < this.resumeAfter) return 0;
    return now < this.sessionUntil ? 1 : 4;
  }

  // Settings can observe the index even with no active SideDive session.
  // This must never call open(), refresh(), prepare() or schedule().
  buildProgress(): BuildProgress {
    // The denominator is unknown until the initial scan has finished.
    if (this.progress?.after !== undefined && this.state !== "unavailable") return { state: "loading", percent: 0 };
    const { state, total, indexed, failed } = this.status();
    const percent = total ? Math.min(99, Math.floor(100 * indexed / total)) : 0;
    if (state === "unavailable") return { state, percent };
    if (!this.cache || !this.online) return { state: "loading", percent };
    if (indexed === total) return { state: "ready", percent: 100 };
    const batch = this.batchSize(performance.now());
    if (!batch) return { state: "paused", percent };
    if (failed && failed + indexed === total) return { state: "retrying", percent };
    const remainingSeconds = failed ? undefined : this.pace.seconds(batch, this.cache.remainingWork());
    return { state: "building", percent, remainingSeconds };
  }

  private schedule(delay: number) {
    if (this.closed || this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.work(), delay);
    this.timer.unref();
  }

  private async work() {
    if (this.closed || this.running) return;
    if (this.foreground) return; // The final release schedules the next turn.
    if (performance.now() < this.resumeAfter) return this.schedule(this.resumeAfter - performance.now());
    this.running = true;
    let delay = 1000;
    try {
      const start = performance.now();
      const scanning = this.refresh();
      if (!this.online && Date.now() >= this.retryAt) {
        this.retryAt = Date.now() + 30000;
        const probe = await embedSideDiveQuery("预热");
        if (this.closed) return;
        this.warmMs = Math.round(performance.now() - start);
        this.online = probe?.length === 512;
        logger.info("index.model", this.status());
      }
      const batch = this.batchSize(performance.now());
      const jobs = this.online && batch ? this.cache!.jobs(scanning, batch) : [];
      if (jobs.length) {
        this.state = "indexing";
        if (!jobs[0]!.eligible) this.pace.reset();
        const computeMs = await this.encode(jobs);
        if (this.closed) return;
        delay = Math.min(120, Math.max(2, Math.ceil(computeMs)));
      } else if (scanning || this.changed.size) {
        this.state = "indexing";
        delay = this.foreground ? 16 : 2;
      } else {
        if (batch) this.pace.reset();
        const counts = this.cache!.counts();
        const state = !this.online ? "unavailable" : counts.total > counts.indexed ? "indexing" : "ready";
        if (this.state !== state) {
          this.state = state;
          logger.info("index.status", this.status());
        }
      }
    } catch (error) {
      if (!this.closed) {
        this.state = "unavailable";
        logger.warn("index.failed", { code: (error as NodeJS.ErrnoException).code });
      }
    } finally {
      this.running = false;
      this.schedule(delay);
    }
  }

  private async encode(jobs: BuildJob[]): Promise<number> {
    let computeMs = 0;
    const cache = this.cache!;
    const source = this.progress!.source;
    const ids = [...new Set(jobs.map(job => job.id))];
    const docs = this.documents(ids);
    try {
      const tokenizer = await sideDiveTokenizer();
      if (this.closed) return 0;
      const parts = jobs.flatMap(job => {
        const field = docs.get(job.id)?.fields.find(f => f.fieldType === job.fieldType && f.fingerprint === job.fingerprint);
        if (!field) { this.notify(job.id); return []; }
        return passages(field.text, tokenizer).map(span => ({ ...span, job, text: field.text.slice(span.start, span.end) }));
      });
      const byJob = new Map<BuildJob, Segment[]>();
      // A single long field can span many inference calls. Keep completed
      // segments in memory across a pause, then commit the whole field atomically.
      for (let i = 0; i < parts.length;) {
        if (i) await wait(2);
        while (!this.closed && !this.batchSize(performance.now())) {
          await wait(this.foreground ? 16 : Math.max(1, this.resumeAfter - performance.now()));
        }
        if (this.closed) return 0;
        const start = performance.now();
        const limit = this.batchSize(start);
        this.pace.resume(limit, start);
        const batch = parts.slice(i, i + limit);
        const values = await embedSideDivePassages(batch.map(part => part.text));
        if (this.closed) return 0;
        computeMs += performance.now() - start;
        i += batch.length;
        batch.forEach(({ job, start, end, text }, n) => {
          const vector = values[n];
          if (vector?.length !== 512 || !vector.every(Number.isFinite)) throw Error("invalid BGE result");
          const segments = byJob.get(job) ?? [];
          segments.push({ start, end, fingerprint: digest(text), vector });
          byJob.set(job, segments);
        });
      }
      if (this.closed || this.open() !== cache || this.progress!.source !== source) return 0;
      const latest = this.documents(ids);
      let units = 0;
      cache.write(() => {
        for (const [job, segments] of byJob) {
          const doc = latest.get(job.id);
          if (doc && Number(doc.eligible) === job.eligible &&
            doc.fields.some(f => f.fieldType === job.fieldType && f.fingerprint === job.fingerprint)) units += cache.commit(job, segments);
          else this.notify(job.id);
        }
      });
      if (units) this.pace.commit(units, performance.now());
    } catch (error) {
      if (this.closed) return 0;
      const code = (error as NodeJS.ErrnoException).code ?? "encode_failed";
      cache.write(() => { for (const job of jobs) cache.retry(job, code); });
      logger.warn("index.retry", { code, attempts: jobs[0]!.attempts + 1, count: jobs.length });
    }
    return computeMs;
  }

  begin(refresh = true) {
    const now = performance.now();
    this.sessionUntil = now + sessionLeaseMs;
    this.pace.pause(now);
    this.foreground++;
    const finish = () => {
      if (--this.foreground) return;
      this.resumeAfter = performance.now() + settleMs;
      this.schedule(settleMs);
    };
    try {
      if (refresh) this.refresh();
      return finish;
    } catch (error) {
      finish();
      throw error;
    }
  }

  keywords(terms: string[], limit = 24) {
    const hits = this.cache!.keywords(terms, limit);
    this.cache!.prioritize(hits.slice(0, 24).map(hit => hit.id));
    return hits;
  }

  nearest(vector: number[], deadline: number) {
    const ids = new Set<string>();
    let hits: DenseHit[] = [];
    let searches = 0;
    for (let k = 32; k <= 4096; k *= 2) {
      hits = this.cache!.nearest(vector, k);
      searches++;
      for (const hit of hits) if (ids.size < 8) ids.add(hit.id);
      if (ids.size === 8 || hits.length < k || performance.now() >= deadline) break;
    }
    return { hits: hits.filter(hit => ids.has(hit.id)), searches, vectorCount: this.cache!.vectorCount() };
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.cache?.close();
    this.cache = undefined;
    this.changed.clear();
  }
}
