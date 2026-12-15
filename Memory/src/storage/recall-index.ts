import type Database from "better-sqlite3";
import type { MemoryFilter } from "../types.js";
import { cachedStatement } from "./cached-statement.js";
import { createMemoryLogger } from "../logging/logger.js";

const logger = createMemoryLogger("recall-index");
const VERSION = 1;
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
  CREATE VIRTUAL TABLE IF NOT EXISTS recall_grams_v1 USING fts5(
    terms, content='', contentless_delete=1, detail=none, tokenize='ascii'
  );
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
      const tables = db.prepare(`SELECT count(*) FROM sqlite_master WHERE type='table'
        AND name IN ('recall_meta_v1','recall_vectors_v1','recall_grams_v1','recall_pending_v1')`).pluck().get();
      const triggers = db.prepare(`SELECT count(*) FROM sqlite_master
        WHERE type='trigger' AND name GLOB 'recall_v1_*'`).pluck().get();
      db.exec(schema + changeTriggers());
      const state = db.prepare("SELECT 1 FROM recall_index_state WHERE target=?").get(VERSION);
      if (!state) {
        resetRecallIndex(db);
      } else if (tables !== 4 || triggers !== 6) {
        // Never clear a partially surviving index on the startup path.
        db.prepare("UPDATE recall_index_state SET phase='repair', readable=0 WHERE target=?").run(VERSION);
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

export function resetRecallIndex(db: Database.Database): void {
  db.exec(`DELETE FROM recall_grams_v1;
    DELETE FROM recall_vectors_v1;
    DELETE FROM recall_meta_v1;
    DELETE FROM recall_pending_v1;`);
  const empty = !db.prepare("SELECT 1 FROM memories WHERE memory_layer='L1' LIMIT 1").get();
  db.prepare("INSERT OR REPLACE INTO recall_index_state(target,readable,phase,cursor) VALUES (?,?,?,NULL)")
    .run(VERSION, empty ? VERSION : 0, empty ? "ready" : "scan");
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "unknown";
}

// Match exactly the projection inspected by LIKE. In particular, never tokenize
// raw History fields for observed_activity, even as a loose prefilter.
export function searchableJsonSql(column: "properties_json" | "info_json"): string {
  const source = `memories.${column}`;
  const path = column === "properties_json" ? "$.internal_info" : "$";
  return `CASE WHEN json_extract(memories.properties_json, '$.internal_info.memory_kind') = 'observed_activity'
    THEN json_object('title', json_extract(${source}, '${path}.title'),
      'summary', json_extract(${source}, '${path}.summary'))
    ELSE ${source} END`;
}

const sourceFields = `id, memory_key, memory_value, tags_json, memory_layer, status, deleted_at,
  created_at, updated_at, version,
  COALESCE(json_extract(properties_json, '$.internal_info.memory_kind'), 'trace') AS kind,
  NULLIF(TRIM(CAST(json_extract(info_json, '$.project_id') AS TEXT)), '') AS project_id,
  json_object('tags', info_json -> '$.tags') AS info_json,
  json_object('tags', properties_json -> '$.tags') AS properties_json,
  ${searchableJsonSql("info_json")} AS searchable_info,
  ${searchableJsonSql("properties_json")} AS searchable_properties`;

interface SourceRow {
  id: string;
  memory_key: string | null;
  memory_value: string;
  tags_json: string;
  searchable_info: string;
  searchable_properties: string;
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

function addPairs(terms: Set<string>, run: string): void {
  for (let i = 1; i < run.length; i++) terms.add(run.slice(i - 1, i + 1));
}

function encode(row: SourceRow): string {
  const terms = new Set<string>();
  const fields = [row.id, row.memory_key ?? "", row.memory_value, row.tags_json];
  for (const value of fields) {
    for (const match of value.matchAll(/[A-Za-z0-9]+/g)) addPairs(terms, match[0].toLowerCase());
  }
  for (const value of [...fields, row.searchable_info, row.searchable_properties]) {
    for (const match of value.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) addPairs(terms, match[0]);
  }
  return [...terms].join(" ");
}

export function bigramMatch(terms: readonly string[]): string | undefined {
  const branches: string[] = [];
  for (const term of terms) {
    // Never drop an unsupported OR branch. Long identifiers and single
    // characters use the original scan, as do expressions too large for FTS.
    if (term.length > 128 || !/^(?:[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}|[a-z0-9]{2})$/.test(term)) return;
    const pairs = new Set<string>();
    addPairs(pairs, term);
    branches.push("(" + [...pairs].map(pair => `"${pair}"`).join(" AND ") + ")");
  }
  return branches.length ? branches.join(" OR ") : undefined;
}

function syncVectors(db: Database.Database, id: string): void {
  cachedStatement(db, "DELETE FROM recall_vectors_v1 WHERE memory_id=?").run(id);
  cachedStatement(db, `INSERT OR REPLACE INTO recall_vectors_v1
    SELECT id, memory_id, vector_field, embedding_dim, embedding_provider, embedding_model, updated_at
    FROM memory_vector_entries WHERE memory_id=? AND EXISTS(SELECT 1 FROM recall_meta_v1 WHERE id=?)`).run(id, id);
}

function publish(db: Database.Database, id: string, row?: SourceRow, terms?: string): void {
  const prior = cachedStatement(db, "SELECT docid FROM recall_meta_v1 WHERE id=?").get(id) as {docid: number} | undefined;
  if (prior) cachedStatement(db, "DELETE FROM recall_grams_v1 WHERE rowid=?").run(prior.docid);
  if (!row) {
    cachedStatement(db, "DELETE FROM recall_meta_v1 WHERE id=?").run(id);
  } else {
    const result = cachedStatement(db, `INSERT OR REPLACE INTO recall_meta_v1
      (docid,id,memory_layer,status,deleted_at,updated_at,created_at,kind,project_id,tags_json,info_json,properties_json,version)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(prior?.docid ?? null, id, row.memory_layer, row.status, row.deleted_at,
        row.updated_at, row.created_at, row.kind, row.project_id, row.tags_json, row.info_json, row.properties_json, row.version);
    cachedStatement(db, "INSERT INTO recall_grams_v1(rowid,terms) VALUES(?,?)").run(result.lastInsertRowid, terms);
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
        publish(db, id, row, row && encode(row));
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

export function recallIndexReady(db: Database.Database): boolean {
  return initialized.has(db) && Boolean(cachedStatement(db, `SELECT 1 FROM recall_index_state
    WHERE target=? AND readable=target AND phase='ready' AND NOT EXISTS (SELECT 1 FROM recall_pending_v1)`).get(VERSION));
}

const slimFields = new Set<keyof MemoryFilter>([
  "memoryLayer", "status", "tags", "workMemoryProjectId", "workMemoryUserId", "ids", "excludedIds", "userId"
]);

export function supportsSlimFilter(filter: MemoryFilter): boolean {
  return filter.memoryLayer === "L1" && Object.keys(filter).every(key => slimFields.has(key as keyof MemoryFilter));
}

// Read readiness and the actual candidates in a single snapshot. If a derived
// table is missing or corrupt, still run the authoritative query on this request.
export function indexedRead<T>(db: Database.Database, read: () => T): T | undefined {
  if (!initialized.has(db)) return;
  try {
    return db.transaction(() => recallIndexReady(db) ? read() : undefined)();
  } catch (error) {
    const code = errorCode(error);
    if (code.startsWith("SQLITE_CORRUPT") || (error instanceof Error && /no such table: .*recall_/.test(error.message))) {
      requestRepair(db);
    }
  }
}

function requestRepair(db: Database.Database): void {
  try {
    db.prepare("UPDATE recall_index_state SET phase='repair', readable=0 WHERE target=?").run(VERSION);
  } catch {
    initialized.delete(db);
  }
}

interface Prepared {
  id: string;
  row?: SourceRow;
  terms?: string;
}

function readBatch(db: Database.Database, state: BuildState): Prepared[] {
  // Walk the stable text primary key, independent of VACUUM and rowid reuse.
  const scan = state.phase === "scan";
  const ids = scan
    ? db.prepare(`SELECT id FROM memories ${state.cursor === null ? "" : "WHERE id > ?"} ORDER BY id LIMIT ?`)
      .pluck().all(...(state.cursor === null ? [] : [state.cursor]), BATCH_SIZE)
    : db.prepare("SELECT id FROM recall_pending_v1 ORDER BY id LIMIT ?").pluck().all(BATCH_SIZE);
  const batch: Prepared[] = [];
  let bytes = 0;
  const start = performance.now();
  for (const id of ids as string[]) {
    const row = source(db, id);
    const terms = row && encode(row);
    batch.push({id, row, terms});
    if (row) bytes += row.memory_value.length + row.searchable_info.length + row.searchable_properties.length;
    if (bytes >= 256 * 1024 || performance.now() - start >= 8) break;
  }
  return batch;
}

// Check mappings in bounded pages. The pending triggers fence any subsequent
// changes, including a mutation that did not bump the memory's version.
function verifyBatch(db: Database.Database, batch: Prepared[]): void {
  const ids = JSON.stringify(batch.map(entry => entry.id));
  const mismatch = cachedStatement(db, `SELECT 1 FROM json_each(?) b
    LEFT JOIN memories m ON m.id=b.value AND m.memory_layer='L1' AND m.deleted_at IS NULL
    LEFT JOIN recall_meta_v1 d ON d.id=b.value
    WHERE m.id IS NOT d.id OR m.version IS NOT d.version
      OR (d.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM recall_grams_v1 WHERE rowid=d.docid))
      OR (SELECT count(*) FROM recall_vectors_v1 v WHERE v.memory_id=b.value) !=
        (SELECT count(*) FROM memory_vector_entries e WHERE e.memory_id=m.id)
    LIMIT 1`).get(ids);
  if (mismatch) throw new Error("Inconsistent recall index page");
  const sample = batch.find(item => item.terms);
  if (sample?.terms) {
    const term = sample.terms.split(" ", 1)[0];
    if (!cachedStatement(db, `SELECT 1 FROM recall_grams_v1
      WHERE rowid=(SELECT docid FROM recall_meta_v1 WHERE id=?) AND recall_grams_v1 MATCH ?`)
      .get(sample.id, `"${term}"`)) throw new Error("Missing recall index posting");
  }
}

/** One synchronous slice. No source reads or tokenization under the writer lock. */
export function buildRecallIndexBatch(db: Database.Database): boolean {
  if (!initialized.has(db) || db.inTransaction) return false;
  const revision = recallRevision(db);
  const state = db.prepare("SELECT phase,cursor FROM recall_index_state WHERE target=?").get(VERSION) as BuildState;
  if (state.phase === "repair") {
    db.transaction(() => {
      if (recallRevision(db) !== revision) return;
      db.exec("DROP TABLE IF EXISTS recall_grams_v1");
      db.exec(schema);
      resetRecallIndex(db);
    }).immediate();
    return false;
  }
  if (recallIndexReady(db)) return true;
  const batch = readBatch(db, state);
  return db.transaction(() => {
    // Another writer, including another process building the same generation,
    // won the race. Re-read that writer's checkpoint on the next tick.
    if (recallRevision(db) !== revision) return false;
    for (const entry of batch) publish(db, entry.id, entry.row, entry.terms);
    if (batch.length) {
      verifyBatch(db, batch);
      if (state.phase === "scan") {
        db.prepare("UPDATE recall_index_state SET cursor=? WHERE target=?").run(batch.at(-1)!.id, VERSION);
      }
      return false;
    }
    if (state.phase === "scan") {
      db.prepare("UPDATE recall_index_state SET phase='ready' WHERE target=?").run(VERSION);
    }
    db.prepare(`UPDATE recall_index_state SET readable=target
      WHERE target=? AND NOT EXISTS (SELECT 1 FROM recall_pending_v1)`).run(VERSION);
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
        if (code.startsWith("SQLITE_CORRUPT") || (error instanceof Error && /no such table: .*recall_/.test(error.message))) {
          requestRepair(db);
        }
      }
      schedule(Math.min(60_000, 500 * 2 ** Math.min(failures, 7)));
    }
  };
  signal.addEventListener("abort", stop, {once: true});
  schedule(500);
}
