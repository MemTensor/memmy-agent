import type Database from "better-sqlite3";
import type { MemoryFilter } from "../types.js";
import { encodeGrams, type GramSource, type GramTable } from "./recall-grams.js";
import { recallBodyVisibleSql } from "./recall-values.js";
import { cachedStatement } from "./cached-statement.js";
import { createMemoryLogger } from "../logging/logger.js";

export { bigramMatch } from "./recall-grams.js";

const logger = createMemoryLogger("recall-index");
// Target 1 owns the shared metadata and vector mappings. Target 2 can
// upgrade or repair postings without invalidating either of those tables.
const VERSION = 1;
const GRAMS = 2;
const BATCH_SIZE = 32;
const initialized = new WeakSet<Database.Database>();
const pendingInstalls = new WeakSet<Database.Database>();
const lastWrite = new WeakMap<Database.Database, number>();

// This is a disposable projection. Old clients need no extensions or JS functions
// to update the source tables. Their writes leave durable repair markers instead.
const schema = `
  CREATE TABLE IF NOT EXISTS recall_index_state (
    target INTEGER PRIMARY KEY, readable INTEGER NOT NULL DEFAULT 0,
    cursor TEXT, phase TEXT NOT NULL DEFAULT 'scan'
  );
  CREATE TABLE IF NOT EXISTS recall_pending_v1 (id TEXT PRIMARY KEY, content INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS recall_meta_v1 (
    docid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, memory_layer TEXT NOT NULL,
    status TEXT NOT NULL, deleted_at TEXT, updated_at TEXT NOT NULL, created_at TEXT NOT NULL,
    kind, project_id TEXT, tags_json TEXT NOT NULL, info_json TEXT NOT NULL,
    properties_json TEXT NOT NULL, version INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS recall_recent_v1 ON recall_meta_v1(updated_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS recall_vectors_v1 (
    id INTEGER PRIMARY KEY, memory_id TEXT NOT NULL, vector_field TEXT NOT NULL,
    embedding_dim INTEGER NOT NULL, embedding_provider TEXT, embedding_model TEXT, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS recall_vector_memory_v1 ON recall_vectors_v1(memory_id);
  CREATE INDEX IF NOT EXISTS recall_vector_recent_v1 ON recall_vectors_v1(
    vector_field, embedding_dim, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS recall_vector_model_v1 ON recall_vectors_v1(
    vector_field, embedding_dim, embedding_provider, embedding_model, updated_at DESC, id DESC);
`;

// Capture changes at the mapping boundary. Even a v1 client that publishes
// its own postings and consumes recall_pending_v1 will leave this marker.
// Use docids so that deletes and a later reuse of a rowid are both replayable.
const gramSchema = `
  CREATE VIRTUAL TABLE IF NOT EXISTS recall_grams_v2 USING fts5(
    terms, content='', contentless_delete=1, detail=none, tokenize='ascii'
  );
  CREATE TABLE IF NOT EXISTS recall_grams_pending_v2 (docid INTEGER PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS recall_v2_insert AFTER INSERT ON recall_meta_v1 BEGIN
    INSERT OR IGNORE INTO recall_grams_pending_v2 VALUES (NEW.docid);
  END;
  CREATE TRIGGER IF NOT EXISTS recall_v2_update AFTER UPDATE ON recall_meta_v1 BEGIN
    INSERT OR IGNORE INTO recall_grams_pending_v2 VALUES (OLD.docid), (NEW.docid);
  END;
  CREATE TRIGGER IF NOT EXISTS recall_v2_delete AFTER DELETE ON recall_meta_v1 BEGIN
    INSERT OR IGNORE INTO recall_grams_pending_v2 VALUES (OLD.docid);
  END;
`;

function changeTriggers(): string {
  const statements: string[] = [];
  for (const table of ["memories", "memory_vector_entries"]) {
    const content = table === "memories";
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      const changes = op === "UPDATE" ? ["OLD", "NEW"] : [op === "DELETE" ? "OLD" : "NEW"];
      const markers = changes.map(ref => {
        const id = `${ref}.${content ? "id" : "memory_id"}`;
        // INSERT OR REPLACE can move an L1 ID to another layer without
        // firing a DELETE trigger when recursive_triggers is disabled.
        const condition = content ? (op === "INSERT" ? "1" : `${ref}.memory_layer = 'L1'`)
          : `EXISTS (SELECT 1 FROM memories WHERE id = ${id} AND memory_layer = 'L1')`;
        return `INSERT INTO recall_pending_v1(id, content) SELECT ${id}, ${Number(content)} WHERE ${condition}
          ON CONFLICT(id) DO UPDATE SET content = max(content, excluded.content);`;
      });
      statements.push(`CREATE TRIGGER IF NOT EXISTS recall_v1_${table}_${op} AFTER ${op} ON ${table}
        BEGIN ${markers.join("\n")} END;`);
    }
  }
  return statements.join("\n");
}

function isLockConflict(code: string): boolean {
  return code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED");
}

// Index work must never spend the foreground connection's busy timeout waiting for a writer.
function withoutLockWait<T>(db: Database.Database, work: () => T): T {
  const timeout = db.pragma("busy_timeout", {simple: true}) as number;
  try {
    db.pragma("busy_timeout = 0");
    return work();
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

export function installRecallIndex(db: Database.Database): void {
  if (db.readonly) return;
  try {
    const install = db.transaction(() => {
      const tables = new Set(db.prepare(`SELECT name FROM sqlite_master
        WHERE type IN ('table','trigger') AND name GLOB 'recall_*'`).pluck().all());
      db.exec(schema + changeTriggers() + gramSchema);
      const base = db.prepare("SELECT 1 FROM recall_index_state WHERE target=?").get(VERSION);
      const grams = db.prepare("SELECT 1 FROM recall_index_state WHERE target=?").get(GRAMS);
      const baseTables = ["recall_meta_v1", "recall_vectors_v1", "recall_pending_v1"];
      const complete = baseTables.every(t => tables.has(t)) &&
        [...tables].filter(t => String(t).startsWith("recall_v1_")).length === 6;
      if (!base && !baseTables.some(t => tables.has(t)) && !grams) {
        // New installation: build metadata and v2 together in one pass.
        initializeState(db);
      } else if (!base || !complete) {
        // Missing state is not proof the surviving projections are empty.
        // Never clear large tables on the startup path.
        markRepair(db, VERSION);
      } else if (!grams && !tables.has("recall_grams_v2")) {
        db.prepare("INSERT INTO recall_index_state(target) VALUES (?)").run(GRAMS);
      } else if (!grams || !["recall_grams_v2", "recall_grams_pending_v2", "recall_v2_insert",
        "recall_v2_update", "recall_v2_delete"].every(t => tables.has(t))) {
        markRepair(db, GRAMS);
      }
    });
    withoutLockWait(db, install);
    pendingInstalls.delete(db);
    initialized.add(db);
  } catch (error) {
    initialized.delete(db);
    const code = errorCode(error);
    if (isLockConflict(code)) {
      if (pendingInstalls.has(db)) return;
      pendingInstalls.add(db);
    } else {
      pendingInstalls.delete(db);
    }
    logger.warn("recall_index.install_failed", { code });
  }
}

function initializeState(db: Database.Database): void {
  const empty = !db.prepare("SELECT 1 FROM memories LIMIT 1").get();
  const init = db.prepare("INSERT OR REPLACE INTO recall_index_state(target,readable,phase,cursor) VALUES (?,?,?,NULL)");
  init.run(VERSION, empty ? VERSION : 0, empty ? "ready" : "scan");
  // An initial metadata scan publishes v2 in the same transaction as each
  // mapping. A separate v2 scan is needed only on upgrade or repair.
  init.run(GRAMS, empty ? GRAMS : 0, "ready");
}

function hasLegacyGrams(db: Database.Database): boolean {
  return Boolean(cachedStatement(db, "SELECT 1 FROM sqlite_master WHERE name='recall_grams_v1' AND type='table'").get());
}

export function resetRecallIndex(db: Database.Database): void {
  if (hasLegacyGrams(db)) db.exec("DELETE FROM recall_grams_v1");
  db.exec(`DELETE FROM recall_grams_v2;
    DELETE FROM recall_vectors_v1;
    DELETE FROM recall_meta_v1;
    DELETE FROM recall_pending_v1;
    DELETE FROM recall_grams_pending_v2;`);
  initializeState(db);
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "unknown";
}

// Legacy JSON search for non-L1 routes only.
export function searchableJsonSql(column: "properties_json" | "info_json"): string {
  const source = `memories.${column}`;
  const path = column === "properties_json" ? "$.internal_info" : "$";
  return `CASE WHEN json_extract(memories.properties_json, '$.internal_info.memory_kind') = 'observed_activity'
    THEN json_object('title', json_extract(${source}, '${path}.title'),
      'summary', json_extract(${source}, '${path}.summary'))
    ELSE ${source} END`;
}

const gramFields = `id, memory_key, CASE WHEN ${recallBodyVisibleSql()} THEN memory_value ELSE '' END AS memory_value,
  tags_json, info_json AS searchable_info, properties_json AS searchable_properties`;
const sourceFields = `${gramFields}, memory_layer, status, deleted_at,
  created_at, updated_at, version,
  COALESCE(json_extract(properties_json, '$.internal_info.memory_kind'), 'trace') AS kind,
  NULLIF(TRIM(CAST(json_extract(info_json, '$.project_id') AS TEXT)), '') AS project_id,
  json_object('tags', info_json -> '$.tags') AS info_json,
  json_object('tags', properties_json -> '$.tags') AS properties_json`;

interface SourceRow extends GramSource {
  memory_layer: string;
  status: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  kind: string | number;
  project_id: string | null;
  info_json: string;
  properties_json: string;
}

function syncVectors(db: Database.Database, id: string): void {
  cachedStatement(db, "DELETE FROM recall_vectors_v1 WHERE memory_id=?").run(id);
  cachedStatement(db, `INSERT OR REPLACE INTO recall_vectors_v1
    SELECT id, memory_id, vector_field, embedding_dim, embedding_provider, embedding_model, updated_at
    FROM memory_vector_entries WHERE memory_id=? AND EXISTS(SELECT 1 FROM recall_meta_v1 WHERE id=?)`).run(id, id);
}

function replaceGrams(db: Database.Database, table: GramTable, docid: number, terms?: string): void {
  cachedStatement(db, `DELETE FROM ${table} WHERE rowid=?`).run(docid);
  if (terms !== undefined) cachedStatement(db, `INSERT INTO ${table}(rowid,terms) VALUES(?,?)`).run(docid, terms);
  if (table === "recall_grams_v2") {
    cachedStatement(db, "DELETE FROM recall_grams_pending_v2 WHERE docid=?").run(docid);
  }
}

function publish(db: Database.Database, id: string, row?: SourceRow, terms?: string): void {
  const prior = cachedStatement(db, "SELECT docid FROM recall_meta_v1 WHERE id=?").get(id) as {docid: number} | undefined;
  let docid = prior?.docid;
  if (!row) {
    cachedStatement(db, "DELETE FROM recall_meta_v1 WHERE id=?").run(id);
  } else {
    const result = cachedStatement(db, `INSERT OR REPLACE INTO recall_meta_v1
      (docid,id,memory_layer,status,deleted_at,updated_at,created_at,kind,project_id,tags_json,info_json,properties_json,version)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(docid ?? null, id, row.memory_layer, row.status, row.deleted_at,
        row.updated_at, row.created_at, row.kind, row.project_id, row.tags_json, row.info_json, row.properties_json, row.version);
    docid = Number(result.lastInsertRowid);
  }
  if (docid !== undefined) {
    if (hasLegacyGrams(db)) replaceGrams(db, "recall_grams_v1", docid, terms);
    replaceGrams(db, "recall_grams_v2", docid, terms);
  }
  syncVectors(db, id);
  cachedStatement(db, "DELETE FROM recall_pending_v1 WHERE id=?").run(id);
}

function source(db: Database.Database, id: string): SourceRow | undefined {
  return cachedStatement(db, `SELECT ${sourceFields} FROM memories
    WHERE id=? AND memory_layer='L1' AND deleted_at IS NULL`).get(id) as SourceRow | undefined;
}

// The trigger runs in the source transaction. Roll back just this savepoint
// on a derived-write error: the marker survives and blocks partial reads.
export function syncRecallIndex(db: Database.Database, id: string, vectorsOnly = false): void {
  if (!initialized.has(db)) return;
  lastWrite.set(db, Date.now());
  try {
    // Skip savepoints for other layers and for vectors nested in an L1
    // memory write. The closing memory write publishes both atomically.
    const pending = cachedStatement(db, "SELECT content FROM recall_pending_v1 WHERE id=?");
    if (db.inTransaction) {
      const dirty = pending.get(id) as {content: number} | undefined;
      if (!dirty || (vectorsOnly && dirty.content)) return;
    }
    db.transaction(() => {
      const dirty = pending.get(id) as {content: number} | undefined;
      if (!dirty) return;
      if (dirty.content) {
        const row = source(db, id);
        publish(db, id, row, row && encodeGrams(row));
      } else {
        syncVectors(db, id);
        cachedStatement(db, "DELETE FROM recall_pending_v1 WHERE id=?").run(id);
      }
    })();
  } catch (error) {
    logger.warn("recall_index.write_deferred", { code: errorCode(error) });
  }
}

interface BuildState {
  cursor: string | null;
  phase: "scan" | "ready" | "repair";
}

// Snapshot both sources of change: SQLite's data_version only covers OTHER
// connections, total_changes only covers this one (including maintenance SQL).
export function recallRevision(db: Database.Database): string {
  const changes = cachedStatement(db, "SELECT total_changes() AS n").get() as {n: number};
  return `${changes.n}:${db.pragma("data_version", {simple: true})}`;
}

export function recallMetadataReady(db: Database.Database): boolean {
  return initialized.has(db) && Boolean(cachedStatement(db, `SELECT 1 FROM recall_index_state
    WHERE target=? AND readable=target AND phase='ready' AND NOT EXISTS (SELECT 1 FROM recall_pending_v1)`).get(VERSION));
}

function gramsReady(db: Database.Database): boolean {
  return Boolean(cachedStatement(db, `SELECT 1 FROM recall_index_state WHERE target=? AND readable=target
    AND phase='ready' AND NOT EXISTS (SELECT 1 FROM recall_grams_pending_v2)`).get(GRAMS));
}

export function recallIndexReady(db: Database.Database): boolean {
  return recallMetadataReady(db) && gramsReady(db);
}

// Pin an upper bound for the whole search (including rewrites and refills).
// Re-check inside the actual read transaction in case a writer dirtied it.
export function readableGrams(db: Database.Database, pinned?: GramTable | null): GramTable | null {
  if (pinned === null) return null;
  if (pinned !== "recall_grams_v1" && gramsReady(db)) return "recall_grams_v2";
  return hasLegacyGrams(db) ? "recall_grams_v1" : null;
}

const slimFields = new Set<keyof MemoryFilter>([
  "memoryLayer", "status", "tags", "workMemoryProjectId", "workMemoryUserId", "ids", "excludedIds", "userId"
]);

export function supportsSlimFilter(filter: MemoryFilter): boolean {
  return filter.memoryLayer === "L1" && Object.keys(filter).every(key => slimFields.has(key as keyof MemoryFilter));
}

// Read readiness and the actual candidates in a single snapshot. If a derived
// table is missing or corrupt, still run the authoritative query on this request.
export function indexedRead<T>(db: Database.Database, read: () => T, gramQuery = false): T | undefined {
  if (!initialized.has(db)) return;
  try {
    return db.transaction(() => recallMetadataReady(db) ? read() : undefined)();
  } catch (error) {
    repairOnError(db, error, gramQuery);
  }
}

// A v2 fault may be discovered only when MATCH runs. Retry this request
// with the previous generation (or unpruned LIKE) in a fresh snapshot.
export function indexedGramRead<T>(
  db: Database.Database, pinned: GramTable | null | undefined, read: (table: GramTable | null) => T
): T | undefined {
  let triedV2 = false;
  const result = indexedRead(db, () => {
    const table = readableGrams(db, pinned);
    triedV2 = table === "recall_grams_v2";
    return read(table);
  }, true);
  if (result !== undefined || !triedV2) return result;
  return indexedRead(db, () => read(readableGrams(db, "recall_grams_v1")), true);
}

function markRepair(db: Database.Database, target: number): void {
  db.prepare(`INSERT OR REPLACE INTO recall_index_state(target, phase, readable) VALUES (?, 'repair', 0)`).run(target);
}

function repairOnError(db: Database.Database, error: unknown, gramQuery = false): void {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (!code.startsWith("SQLITE_CORRUPT") && !/no such table: .*recall_/.test(message)) return;
  const postings = /recall_grams_/.test(message) || (gramQuery && code.startsWith("SQLITE_CORRUPT"));
  try {
    withoutLockWait(db, () => markRepair(db, postings ? GRAMS : VERSION));
  } catch {
    initialized.delete(db);
    pendingInstalls.add(db);
  }
}

interface BatchKey {
  id: string | null;
  docid?: number;
}

interface Prepared extends BatchKey {
  row?: SourceRow;
  terms?: string;
}

function readBatch(db: Database.Database, state: BuildState, gramsOnly: boolean): Prepared[] {
  // Walk the stable text primary key, independent of VACUUM and rowid reuse.
  // A deleted mapping still needs its old posting removed from the new table.
  const keys = state.phase === "scan"
    ? db.prepare(`SELECT ${gramsOnly ? "id, docid FROM recall_meta_v1" : "id FROM memories"}
        ${state.cursor === null ? "" : "WHERE id > ?"} ORDER BY id LIMIT ?`)
      .all(...(state.cursor === null ? [] : [state.cursor]), BATCH_SIZE)
    : db.prepare(gramsOnly
      ? `SELECT d.id, p.docid FROM recall_grams_pending_v2 p LEFT JOIN recall_meta_v1 d ON d.docid=p.docid
          ORDER BY p.docid LIMIT ?`
      : "SELECT id FROM recall_pending_v1 ORDER BY id LIMIT ?").all(BATCH_SIZE);
  const batch: Prepared[] = [];
  let bytes = 0;
  const start = performance.now();
  for (const key of keys as BatchKey[]) {
    const row = !gramsOnly && key.id !== null ? source(db, key.id) : undefined;
    const fields = gramsOnly && key.id !== null
      ? cachedStatement(db, `SELECT ${gramFields} FROM memories
          WHERE id=? AND memory_layer='L1' AND deleted_at IS NULL`).get(key.id) as GramSource | undefined
      : row;
    batch.push({...key, row, terms: fields && encodeGrams(fields)});
    if (fields) bytes += fields.memory_value.length + fields.searchable_info.length + fields.searchable_properties.length;
    if (bytes >= 256 * 1024 || performance.now() - start >= 8) break;
  }
  return batch;
}

// Check mappings in bounded pages. The pending triggers fence any subsequent
// changes, including a mutation that did not bump the memory's version.
function verifyBatch(db: Database.Database, batch: Prepared[], gramsOnly: boolean): void {
  const ids = JSON.stringify(batch.map(entry => entry.id));
  const mismatch = cachedStatement(db, `SELECT 1 FROM json_each(?) b
    LEFT JOIN memories m ON m.id=b.value AND m.memory_layer='L1' AND m.deleted_at IS NULL
    LEFT JOIN recall_meta_v1 d ON d.id=b.value
    WHERE m.id IS NOT d.id OR m.version IS NOT d.version
      OR (d.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM recall_grams_v2 WHERE rowid=d.docid))
      ${gramsOnly ? "" : `OR (SELECT count(*) FROM recall_vectors_v1 v WHERE v.memory_id=b.value) !=
        (SELECT count(*) FROM memory_vector_entries e WHERE e.memory_id=m.id)`}
    LIMIT 1`).get(ids);
  if (mismatch) throw new Error("Inconsistent recall index page");
  const sample = batch.find(item => item.terms);
  if (sample?.terms) {
    const term = sample.terms.split(" ", 1)[0];
    if (!cachedStatement(db, `SELECT 1 FROM recall_grams_v2
      WHERE rowid=(SELECT docid FROM recall_meta_v1 WHERE id=?) AND recall_grams_v2 MATCH ?`)
      .get(sample.id, `"${term}"`)) throw new Error("Missing recall index posting");
  }
}

/** One synchronous slice. No source reads or tokenization under the writer lock. */
export function buildRecallIndexBatch(db: Database.Database): boolean {
  if (!initialized.has(db) || db.inTransaction) return false;
  const revision = recallRevision(db);
  const states = db.prepare("SELECT target,phase,cursor FROM recall_index_state").all() as (BuildState & {target: number})[];
  const base = states.find(s => s.target === VERSION);
  const grams = states.find(s => s.target === GRAMS);
  if (!base || !grams || base.phase === "repair" || grams.phase === "repair") {
    db.transaction(() => {
      if (recallRevision(db) !== revision) return;
      const rebuildBase = !base || base.phase === "repair";
      if (rebuildBase) db.exec(schema + changeTriggers());
      db.exec("DROP TABLE IF EXISTS recall_grams_v2");
      db.exec(gramSchema);
      if (rebuildBase) {
        resetRecallIndex(db);
      } else {
        db.exec("DELETE FROM recall_grams_pending_v2");
        db.prepare("INSERT OR REPLACE INTO recall_index_state(target) VALUES (?)").run(GRAMS);
      }
    }).immediate();
    return false;
  }
  const gramsOnly = recallMetadataReady(db);
  if (gramsOnly && gramsReady(db)) return true;
  const state = gramsOnly ? grams : base;
  const batch = readBatch(db, state, gramsOnly);
  return db.transaction(() => {
    // Another writer, including another process building the same generation,
    // won the race. Re-read that writer's checkpoint on the next tick.
    if (recallRevision(db) !== revision) return false;
    for (const entry of batch) {
      if (gramsOnly) replaceGrams(db, "recall_grams_v2", entry.docid!, entry.terms);
      else publish(db, entry.id!, entry.row, entry.terms);
    }
    if (batch.length) {
      verifyBatch(db, batch, gramsOnly);
      if (state.phase === "scan") {
        db.prepare("UPDATE recall_index_state SET cursor=? WHERE target=?").run(batch.at(-1)!.id, state.target);
      }
      return false;
    }
    const pending = gramsOnly ? "recall_grams_pending_v2" : "recall_pending_v1";
    db.prepare(`UPDATE recall_index_state SET phase='ready',
      readable=CASE WHEN EXISTS (SELECT 1 FROM ${pending}) THEN 0 ELSE target END
      WHERE target=?`).run(state.target);
    return recallIndexReady(db);
  }).immediate();
}

const running = new WeakSet<Database.Database>();

export function startRecallIndexMaintenance(db: Database.Database, signal: AbortSignal, busy: () => boolean): void {
  if (running.has(db) || signal.aborted || !db.open || db.readonly) return;
  if (!initialized.has(db) && !pendingInstalls.has(db)) return;
  running.add(db);
  let timer: NodeJS.Timeout;
  let failures = 0;
  const stop = () => {
    clearTimeout(timer);
    running.delete(db);
    signal.removeEventListener("abort", stop);
  };
  const schedule = (delay: number) => {
    timer = setTimeout(tick, delay);
    timer.unref();
  };
  const tick = () => {
    if (signal.aborted || !db.open) return stop();
    if (db.inTransaction || busy() || Date.now() - (lastWrite.get(db) ?? 0) < 100) return schedule(500);
    if (pendingInstalls.has(db)) {
      installRecallIndex(db);
      if (pendingInstalls.has(db)) return schedule(500);
      if (!initialized.has(db)) return stop();
    }
    const start = performance.now();
    try {
      const finished = withoutLockWait(db, () => buildRecallIndexBatch(db));
      failures = 0;
      schedule(finished ? 5_000 : Math.max(20, (performance.now() - start) * 12));
    } catch (error) {
      const code = errorCode(error);
      if (!isLockConflict(code)) {
        if (failures++ === 0) logger.warn("recall_index.retry", {code});
        repairOnError(db, error, true);
      }
      schedule(Math.min(60_000, 500 * 2 ** Math.min(failures, 7)));
    }
  };
  signal.addEventListener("abort", stop, {once: true});
  schedule(500);
}
