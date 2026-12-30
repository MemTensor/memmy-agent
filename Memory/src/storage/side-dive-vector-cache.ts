import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLoadablePath } from "sqlite-vec";
import type { Document, Field } from "../service/retrieval/side-dive-fields.js";
import { packagedNativeAssetPath, packagedNativeBindingPath } from "./db.js";

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// Bump the cache format if the model, quantization, pooling or normalization changes.
export function sideDiveCachePath(directory: string, source: string, owner: string) {
  return join(directory, "bge-small-zh-v1.5-q8-v2-" + digest(JSON.stringify([source, owner])).slice(0, 16) + ".sqlite");
}

export function clearSideDiveCache(path: string, id?: string) {
  if (!existsSync(path)) return;
  const cache = new SideDiveVectorCache(path);
  try { cache.clear(id); } finally { cache.close(); }
}


export type DenseHit = { id: string; fieldType: string; fingerprint: string; start: number; end: number; distance: number };
export type Segment = { start: number; end: number; fingerprint: string; vector: Float32Array };
export type BuildJob = { id: string; fieldType: string; fingerprint: string; eligible: number; attempts: number };
export type IndexCounts = { skipped: number; total: number; indexed: number; failed: number; prebuilt: number; segments: number; eligibleSegments: number };
export type Progress = { source: string; seq: number; after?: number; epoch: number };
// Approximate fixed tokenization/inference overhead per field in UTF-16 units.
const fieldOverhead = 32;
const format = "2:bge-small-zh-v1.5@75c43b06:q8:cls:512:l2:wordpiece:448/32:ws1";

// Store full-field postings as digests. The original texts only live in the
// primary database. Every result must be materialized from current rows.
export class SideDiveVectorCache {
  private db: Database.Database;
  private statements = new Map<string, Database.Statement>();
  private cachedCounts?: IndexCounts;
  private cachedWork?: number;
  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const nativeBinding = packagedNativeBindingPath();
    const open = () => {
      const db = new Database(path, { timeout: 50, ...(nativeBinding ? { nativeBinding } : {}) });
      try {
        if (!db.memory) chmodSync(path, 0o600);
        const ext = packagedNativeAssetPath(getLoadablePath());
        const unpacked = ext.replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
        db.loadExtension(existsSync(unpacked) ? unpacked : ext);
        db.pragma("journal_mode = WAL");
        db.pragma("synchronous = NORMAL");
        // Exact KNN repeatedly traverses the same large blobs. Let the OS
        // evict pages instead of re-reading every page through a tiny cache.
        db.pragma("mmap_size = 268435456");
        db.pragma("foreign_keys = ON");
        db.exec(`
          CREATE TABLE IF NOT EXISTS sync (singleton INTEGER PRIMARY KEY, format TEXT, progress TEXT);
          CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, epoch INTEGER, stamp TEXT, reason TEXT, eligible INTEGER);
          CREATE INDEX IF NOT EXISTS by_epoch ON docs(epoch);
          CREATE TABLE IF NOT EXISTS fields (
            key INTEGER PRIMARY KEY, id TEXT REFERENCES docs(id) ON DELETE CASCADE, fieldType TEXT,
            fingerprint TEXT, size INTEGER, eligible INTEGER, priority INTEGER, updated TEXT,
            count INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, error TEXT, retry INTEGER DEFAULT 0,
            UNIQUE(id, fieldType));
          CREATE INDEX IF NOT EXISTS jobs ON fields(priority DESC,updated DESC) WHERE count=0;
          CREATE TABLE IF NOT EXISTS terms (
            term TEXT, key INTEGER REFERENCES fields(key) ON DELETE CASCADE, PRIMARY KEY(term,key)) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS field_terms ON terms(key);
          CREATE VIRTUAL TABLE IF NOT EXISTS vectors USING vec0(
            embedding float[512] distance_metric=cosine, eligible integer partition key);
          CREATE TABLE IF NOT EXISTS parts (
            n INTEGER PRIMARY KEY, key INTEGER REFERENCES fields(key) ON DELETE CASCADE,
            start INTEGER, end INTEGER, fingerprint TEXT);
          CREATE INDEX IF NOT EXISTS field_parts ON parts(key);
          CREATE TRIGGER IF NOT EXISTS remove_vec AFTER DELETE ON parts BEGIN
            DELETE FROM vectors WHERE rowid=old.n;
          END;
          PRAGMA user_version=2;`);
        return db;
      } catch (error) { db.close(); throw error; }
    };
    try { this.db = open(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "SQLITE_CORRUPT" && code !== "SQLITE_NOTADB") throw error;
      const suffix = ".corrupt-" + Date.now();
      for (const ext of ["", "-wal", "-shm"]) if (existsSync(path + ext)) renameSync(path + ext, path + suffix + ext);
      this.db = open();
    }
  }

  private sql(query: string) {
    let stmt = this.statements.get(query);
    if (!stmt) { stmt = this.db.prepare(query); this.statements.set(query, stmt); }
    return stmt;
  }

  private invalidateCounts() {
    this.cachedCounts = undefined;
    this.cachedWork = undefined;
  }

  write(run: () => void) {
    try {
      this.db.transaction(run)();
    } catch (error) {
      // A rollback must also discard any increments made by commit().
      this.invalidateCounts();
      throw error;
    }
  }

  progress(): Progress | undefined {
    const row = this.sql("SELECT progress FROM sync WHERE singleton=1 AND format=?").get(format) as {progress: string} | undefined;
    return row && JSON.parse(row.progress);
  }
  checkpoint(progress: Progress) {
    this.sql("INSERT OR REPLACE INTO sync VALUES(1,?,?)").run(format, JSON.stringify(progress));
  }
  finishScan(epoch: number) {
    this.invalidateCounts();
    this.sql("DELETE FROM docs WHERE epoch<>?").run(epoch);
  }

  // Run a bounded integrity check per document during startup reconciliation.
  valid(id: string, stamp: string, epoch: number) {
    const row = this.sql("SELECT reason FROM docs WHERE id=? AND stamp=?").get(id, stamp) as { reason: string } | undefined;
    if (!row || row.reason) return false;
    if (this.sql(`SELECT 1 FROM fields f WHERE id=? AND (count=0 OR count<>(
      SELECT count(*) FROM parts p JOIN vectors v ON p.n=v.rowid WHERE p.key=f.key AND v.eligible=f.eligible)) LIMIT 1`).get(id)) return false;
    this.sql("UPDATE docs SET epoch=? WHERE id=? AND epoch<>?").run(epoch, id, epoch);
    return true;
  }

  sync(id: string, doc: Document | string, stamp: string, epoch: number, termsFor: (s: string) => string[]) {
    this.invalidateCounts();
    if (typeof doc === "string") {
      this.clear(id);
      if (doc !== "visibility") this.sql("INSERT INTO docs VALUES(?,?,?,?,0)").run(id, epoch, stamp, doc);
      return;
    }
    const eligible = Number(doc.eligible);
    this.sql(`INSERT INTO docs VALUES(?,?,?,'',?) ON CONFLICT(id) DO UPDATE
      SET epoch=excluded.epoch,stamp=excluded.stamp,reason='',eligible=excluded.eligible`).run(id, epoch, stamp, eligible);
    const exists = this.sql("SELECT key,fieldType,fingerprint,eligible,count FROM fields WHERE id=?").all(id) as
      { key: number; fieldType: string; fingerprint: string; eligible: number; count: number }[];
    const keep = new Set<string>();
    for (const field of exists) {
      const match = eligible === field.eligible && doc.fields.some(f => f.fieldType === field.fieldType && f.fingerprint === field.fingerprint);
      const valid = !field.count || (this.sql(`SELECT COUNT(*) AS n FROM parts p JOIN vectors v ON v.rowid=p.n
        WHERE p.key=? AND v.eligible=?`).get(field.key, eligible) as { n: number }).n === field.count;
      if (match && valid) keep.add(field.fieldType);
      else this.sql("DELETE FROM fields WHERE key=?").run(field.key);
    }
    for (const field of doc.fields) {
      if (keep.has(field.fieldType)) continue;
      const key = this.sql(`INSERT INTO fields(id,fieldType,fingerprint,size,eligible,priority,updated)
        VALUES(?,?,?,?,?,?,?)`).run(id, field.fieldType, field.fingerprint, field.text.length, eligible, eligible, doc.updatedAt).lastInsertRowid;
      if (eligible) for (const term of termsFor(field.text)) {
        this.sql("INSERT OR IGNORE INTO terms VALUES(?,?)").run(digest(term).slice(0, 16), key);
      }
    }
    return keep.size === doc.fields.length && exists.every(row => row.count > 0);
  }

  keywords(terms: string[], limit = 24) {
    const scores = new Map<string, number>();
    for (const term of terms) {
      const ids = this.sql(`SELECT f.id FROM terms t JOIN fields f ON f.key=t.key
        WHERE t.term=? AND f.eligible=1 ORDER BY t.key DESC LIMIT 192`).all(digest(term).slice(0, 16)) as {id: string}[];
      const weight = 1 / Math.sqrt(1 + ids.length);
      for (const id of new Set(ids.map(row => row.id))) scores.set(id, (scores.get(id) ?? 0) + weight);
    }
    return [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id, score]) => ({ id, score }));
  }

  nearest(vector: number[], k: number) {
    return this.sql(`WITH neighbors AS MATERIALIZED (SELECT rowid,distance FROM vectors
      WHERE embedding MATCH ? AND eligible=1 AND k=? ORDER BY distance)
      SELECT id,fieldType,f.fingerprint,start,end,distance FROM neighbors n
      JOIN parts p ON p.n=n.rowid JOIN fields f ON f.key=p.key WHERE f.eligible=1
      ORDER BY distance,p.n`).all(Float32Array.from(vector), k) as DenseHit[];
  }

  jobs(urgent: boolean, limit = 4) {
    return this.sql(`SELECT id,fieldType,fingerprint,eligible,attempts FROM fields WHERE count=0 AND retry<=?
      AND priority>=? ORDER BY priority DESC,updated DESC LIMIT ?`).all(Date.now(), urgent ? 2 : 0, limit) as BuildJob[];
  }
  remainingWork() {
    return this.cachedWork ??= (this.sql("SELECT coalesce(sum(size+?),0) units FROM fields WHERE count=0 AND eligible=1")
      .get(fieldOverhead) as { units: number }).units;
  }
  prioritize(ids: string[]) {
    for (const id of ids) this.sql("UPDATE fields SET priority=2 WHERE id=? AND count=0 AND eligible=1 AND priority<>2").run(id);
  }
  retry(job: BuildJob, reason: string) {
    this.invalidateCounts();
    this.sql(`UPDATE fields SET attempts=attempts+1,error=?,retry=? WHERE id=? AND fieldType=? AND fingerprint=?`)
      .run(reason, Date.now() + Math.min(60000, 1000 * 2 ** Math.min(job.attempts, 6)), job.id, job.fieldType, job.fingerprint);
  }
  commit(job: BuildJob, segments: Segment[]) {
    const row = this.sql("SELECT key,size FROM fields WHERE id=? AND fieldType=? AND fingerprint=? AND eligible=? AND count=0")
      .get(job.id, job.fieldType, job.fingerprint, job.eligible) as {key: number; size: number} | undefined;
    if (!row || !segments.length) return 0;
    for (const part of segments) {
      const n = this.sql("INSERT INTO parts(key,start,end,fingerprint) VALUES(?,?,?,?)")
        .run(row.key, part.start, part.end, part.fingerprint).lastInsertRowid;
      this.sql("INSERT INTO vectors(rowid,embedding,eligible) VALUES(?,?,?)").run(BigInt(n), part.vector, BigInt(job.eligible));
    }
    this.sql("UPDATE fields SET count=?,error=NULL,retry=0 WHERE key=?").run(segments.length, row.key);
    // Keep polling and session heartbeats cheap while the initial backlog drains.
    // A document becomes ready only when its last field is committed.
    const units = job.eligible ? row.size + fieldOverhead : 0;
    if (job.attempts) this.invalidateCounts();
    if (this.cachedWork !== undefined) this.cachedWork -= units;
    const counts = this.cachedCounts;
    if (counts) {
      counts.segments += segments.length;
      if (job.eligible) counts.eligibleSegments += segments.length;
      if (!this.sql("SELECT 1 FROM fields WHERE id=? AND count=0 LIMIT 1").get(job.id)) {
        if (job.eligible) counts.indexed++;
        else counts.prebuilt++;
      }
    }
    return units;
  }

  counts() {
    if (this.cachedCounts) return this.cachedCounts;
    const sums = this.sql(`SELECT coalesce(sum(eligible),0) total,coalesce(sum(eligible*complete),0) AS "indexed",
      coalesce(sum(eligible*failed),0) failed,coalesce(sum((1-eligible)*complete),0) prebuilt,
      coalesce(sum(parts),0) segments,coalesce(sum(eligible*parts),0) eligibleSegments,
      coalesce(sum(attempts),0) retries FROM (SELECT eligible,min(count>0) complete,
        max(error IS NOT NULL) failed,sum(count) parts,sum(attempts) attempts FROM fields GROUP BY id)`).get() as IndexCounts;
    const skip = this.sql(`SELECT count(*) AS entities,count(nullif(reason,'')) skipped,
      count(case when reason='not_ready' then 1 end) notReady,count(case when reason='empty' then 1 end) emptyFields,
      count(case when reason='type' then 1 end) excludedType FROM docs`).get() as Record<string, number>;
    this.cachedCounts = { ...sums, ...skip };
    return this.cachedCounts;
  }
  vectorCount() {
    return this.cachedCounts?.eligibleSegments ??
      (this.sql("SELECT count(*) n FROM parts p JOIN fields f ON f.key=p.key WHERE f.eligible=1").get() as { n: number }).n;
  }
  pending(after: number) {
    return this.sql("SELECT rowid,id FROM docs WHERE reason='not_ready' AND rowid>? ORDER BY rowid LIMIT 32").all(after) as {rowid:number;id:string}[];
  }
  clear(id?: string) {
    this.invalidateCounts();
    if (id !== undefined) this.sql("DELETE FROM docs WHERE id=?").run(id);
    else this.db.exec("DELETE FROM docs; DELETE FROM sync");
  }
  close() { this.db.close(); }
}
