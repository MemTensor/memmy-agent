import type Database from "better-sqlite3";
import type { MemoryFilter } from "../types.js";
import { encodeGrams, type GramSource, type GramTable } from "./recall-grams.js";
import { recallBodyVisibleSql } from "./recall-values.js";
import { dropRouting, publishRouting, routingObjects, routingSchema, verifyRouting } from "./recall-routing.js";
import { clearRetry, deferIndexRow, delayedKeys } from "./index-retry.js";
import { retryFtsRepairs } from "./fts-maintenance.js";
import { cachedStatement } from "./cached-statement.js";
import { createMemoryLogger } from "../logging/logger.js";

export { bigramMatch } from "./recall-grams.js";

const logger = createMemoryLogger("recall-index");
// Targets 3 and 4 share a scan and cutover, but can be repaired independently.
// Never change the positional v1 mappings or publish partial v3 indexes.
const VERSION = 1;
const GRAMS = 3;
const ROUTING = 4;
const BATCH_SIZE = 32;
const gramObjects = ["recall_grams_v3", "recall_grams_pending_v3", "recall_stats_v3",
  "recall_v3_insert", "recall_v3_update", "recall_v3_delete"];
const legacyObjects = ["recall_grams_v2", "recall_grams_pending_v2",
  "recall_v2_insert", "recall_v2_update", "recall_v2_delete"];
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
  CREATE TABLE IF NOT EXISTS recall_stats_v3(id INTEGER PRIMARY KEY, l1_count INTEGER NOT NULL);
  INSERT OR IGNORE INTO recall_stats_v3 VALUES (1,0);
  CREATE VIRTUAL TABLE IF NOT EXISTS recall_grams_v3 USING fts5(
    terms, content='', contentless_delete=1, detail=none, tokenize='ascii'
  );
  CREATE TABLE IF NOT EXISTS recall_grams_pending_v3 (docid INTEGER PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS recall_v3_insert AFTER INSERT ON recall_meta_v1 BEGIN
    INSERT OR IGNORE INTO recall_grams_pending_v3 VALUES (NEW.docid);
  END;
  CREATE TRIGGER IF NOT EXISTS recall_v3_update AFTER UPDATE ON recall_meta_v1 BEGIN
    INSERT OR IGNORE INTO recall_grams_pending_v3 VALUES (OLD.docid), (NEW.docid);
  END;
  CREATE TRIGGER IF NOT EXISTS recall_v3_delete AFTER DELETE ON recall_meta_v1 BEGIN
    INSERT OR IGNORE INTO recall_grams_pending_v3 VALUES (OLD.docid);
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

function recallObjects(db: Database.Database) {
  return new Set(db.prepare(`SELECT name FROM sqlite_master
    WHERE type IN ('table','trigger','index') AND name GLOB 'recall_*'`).pluck().all());
}

// Do not interpret a missing trigger as proof of an empty delta queue. Recheck
// the catalog only after DDL, including DDL on another connection.
const structures = new WeakMap<Database.Database, {
  version: number; grams: boolean; routing: boolean; legacy: boolean; stats: boolean;
}>();

function structure(db: Database.Database) {
  const version = db.pragma("schema_version", {simple: true}) as number;
  const previous = structures.get(db);
  if (previous?.version === version) return previous;
  const objects = recallObjects(db);
  const state = {version, stats: objects.has("recall_stats_v3"), grams: gramObjects.every(t => objects.has(t)),
    routing: routingObjects.every(t => objects.has(t)), legacy: legacyObjects.every(t => objects.has(t))};
  structures.set(db, state);
  return state;
}

export function installRecallIndex(db: Database.Database): void {
  if (db.readonly) return;
  try {
    const install = db.transaction(() => {
      const tables = recallObjects(db);
      db.exec(schema + changeTriggers() + gramSchema);
      const state = db.prepare("SELECT 1 FROM recall_index_state WHERE target=?");
      const base = state.get(VERSION);
      const grams = state.get(GRAMS);
      const routing = state.get(ROUTING);
      const baseTables = ["recall_meta_v1", "recall_vectors_v1", "recall_pending_v1"];
      const complete = baseTables.every(t => tables.has(t)) &&
        [...tables].filter(t => String(t).startsWith("recall_v1_")).length === 6;
      const newRouting = !routing && !routingObjects.some(t => tables.has(t));
      const routingComplete = routingObjects.every(t => tables.has(t));
      // CREATE INDEX on a surviving, populated table could stall startup.
      if (newRouting || routingComplete) db.exec(routingSchema);
      if (!base && !baseTables.some(t => tables.has(t)) && !grams && newRouting) {
        initializeState(db);
      } else {
        if (!base || !complete) markRepair(db, VERSION);
        const scan = db.prepare("INSERT INTO recall_index_state(target) VALUES (?)");
        if (!grams && !tables.has("recall_grams_v3")) scan.run(GRAMS);
        else if (!grams || !gramObjects.every(t => tables.has(t))) markRepair(db, GRAMS);
        if (newRouting) scan.run(ROUTING);
        else if (!routing || !routingComplete) markRepair(db, ROUTING);
      }
    });
    withoutLockWait(db, install);
    pendingInstalls.delete(db);
    initialized.add(db);
  } catch (error) {
    initialized.delete(db);
    const code = errorCode(error);
    if (isLockConflict(code) || code === "SQLITE_FULL" || code.startsWith("SQLITE_IOERR")) {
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
  // A full metadata scan publishes all three projections per row.
  for (const target of [GRAMS, ROUTING]) init.run(target, empty ? target : 0, "ready");
}

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(cachedStatement(db, "SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name));
}

function legacyGrams(db: Database.Database, pinned?: GramTable): GramTable | null {
  if (pinned !== "recall_grams_v1" && structure(db).legacy &&
    cachedStatement(db, `SELECT 1 FROM recall_index_state WHERE target=2 AND readable=2 AND phase='ready'
      AND NOT EXISTS(SELECT 1 FROM recall_grams_pending_v2)`).get()) return "recall_grams_v2";
  return hasTable(db, "recall_grams_v1") ? "recall_grams_v1" : null;
}

function retireLegacyGrams(db: Database.Database): void {
  if (!hasTable(db, "recall_grams_v1") && !hasTable(db, "recall_grams_v2")) return;
  db.transaction(() => {
    if (!recallIndexReady(db)) return;
    db.exec(`DROP TRIGGER IF EXISTS recall_v2_insert;
      DROP TRIGGER IF EXISTS recall_v2_update;
      DROP TRIGGER IF EXISTS recall_v2_delete;
      DROP TABLE IF EXISTS recall_grams_v1;
      DROP TABLE IF EXISTS recall_grams_v2;
      DROP TABLE IF EXISTS recall_grams_pending_v2;
      DELETE FROM recall_index_state WHERE target=2;`);
  }).immediate();
}

export function resetRecallIndex(db: Database.Database): void {
  for (const table of ["recall_grams_v1", "recall_grams_v2"]) {
    if (hasTable(db, table)) db.exec(`DELETE FROM ${table}`);
  }
  db.exec(`DELETE FROM recall_grams_v3;
    UPDATE recall_stats_v3 SET l1_count=0;
    DELETE FROM recall_vectors_v1;
    DELETE FROM recall_meta_v1;
    DELETE FROM recall_pending_v1;
    DELETE FROM recall_grams_pending_v3;
    DELETE FROM recall_tags_v3;
    DELETE FROM recall_cover_v3;
    DELETE FROM recall_route_pending_v3;`);
  if (hasTable(db, "recall_grams_pending_v2")) db.exec("DELETE FROM recall_grams_pending_v2");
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
  const deleted = cachedStatement(db, `DELETE FROM ${table} WHERE rowid=?`).run(docid).changes;
  if (terms !== undefined) cachedStatement(db, `INSERT INTO ${table}(rowid,terms) VALUES(?,?)`).run(docid, terms);
  if (table === "recall_grams_v2") {
    cachedStatement(db, "DELETE FROM recall_grams_pending_v2 WHERE docid=?").run(docid);
  }
  if (table === "recall_grams_v3") {
    const delta = Number(terms !== undefined) - deleted;
    if (delta) cachedStatement(db, "UPDATE recall_stats_v3 SET l1_count=l1_count+? WHERE id=1").run(delta);
    cachedStatement(db, "DELETE FROM recall_grams_pending_v3 WHERE docid=?").run(docid);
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
    // v3 is a superset of the old searchable atoms. Keep legacy postings
    // current until the asynchronous retirement tick.
    if (hasTable(db, "recall_grams_v1")) replaceGrams(db, "recall_grams_v1", docid, terms);
    if (structure(db).legacy) {
      replaceGrams(db, "recall_grams_v2", docid, terms);
    }
    replaceGrams(db, "recall_grams_v3", docid, terms);
  }
  syncVectors(db, id);
  publishRouting(db, id);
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
  const nested = db.inTransaction;
  try {
    // Skip savepoints for other layers and for vectors nested in an L1
    // memory write. The closing memory write publishes both atomically.
    const pending = cachedStatement(db, "SELECT content FROM recall_pending_v1 WHERE id=?");
    if (nested) {
      const dirty = pending.get(id) as {content: number} | undefined;
      if (!dirty || (vectorsOnly && dirty.content)) return;
    }
    db.transaction(() => {
      const dirty = pending.get(id) as {content: number} | undefined;
      if (!dirty || (vectorsOnly && dirty.content)) return;
      if (dirty.content) {
        const row = source(db, id);
        publish(db, id, row, row && encodeGrams(row));
      } else {
        // A previous client may have left a pending metadata edit.
        const dirtyRoute = cachedStatement(db, "SELECT 1 FROM recall_route_pending_v3 WHERE id=?").get(id);
        syncVectors(db, id);
        publishRouting(db, id, !dirtyRoute);
        cachedStatement(db, "DELETE FROM recall_pending_v1 WHERE id=?").run(id);
      }
    })();
    clearRetry(db, VERSION, id);
    clearRetry(db, ROUTING, id);
  } catch (error) {
    if (nested && !db.inTransaction) throw error;
    repairOnError(db, error);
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

// A published generation stays readable while individual writes are pending.
// Only maintenance, cutover and legacy retirement require an empty queue.
function published(db: Database.Database, target: number): boolean {
  return Boolean(cachedStatement(db, `SELECT 1 FROM recall_index_state
    WHERE target=? AND readable=target AND phase='ready'`).get(target));
}

/** A pinned WAL reader shares the writer's installed schema, never its write privileges. */
export function attachRecallReader(writer: Database.Database, reader: Database.Database): void {
  if (initialized.has(writer)) initialized.add(reader);
}

export function recallMetadataReadable(db: Database.Database): boolean {
  return initialized.has(db) && published(db, VERSION);
}

export function recallMetadataReady(db: Database.Database): boolean {
  return recallMetadataReadable(db) && !cachedStatement(db, "SELECT 1 FROM recall_pending_v1 LIMIT 1").get();
}

function gramsReadable(db: Database.Database): boolean {
  return structure(db).grams && published(db, GRAMS);
}

export function routingReadable(db: Database.Database): boolean {
  const catalog = structure(db);
  return catalog.routing && catalog.stats && published(db, ROUTING) &&
    Boolean(cachedStatement(db, "SELECT 1 FROM recall_stats_v3 WHERE id=1").get());
}

export function recallIndexReady(db: Database.Database): boolean {
  return recallMetadataReady(db) && gramsReadable(db) && routingReadable(db) &&
    !cachedStatement(db, "SELECT 1 FROM recall_grams_pending_v3 LIMIT 1").get() &&
    !cachedStatement(db, "SELECT 1 FROM recall_route_pending_v3 LIMIT 1").get();
}

type RecallId = "memories.id" | "v.memory_id" | "s.memory_id" | "candidate.value";

// Build and execute in one read snapshot. With no outstanding work the hot
// queries keep their original plans. Never enumerate the queue per request.
export function recallExclusions(db: Database.Database, id: RecallId = "memories.id", mapped = false): string {
  const clauses: string[] = [];
  if (!recallMetadataReadable(db)) return "";
  if (cachedStatement(db, "SELECT 1 FROM recall_pending_v1 LIMIT 1").get()) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM recall_pending_v1 p WHERE p.id=${id})`);
  }
  if (gramsReadable(db) && cachedStatement(db, "SELECT 1 FROM recall_grams_pending_v3 LIMIT 1").get()) {
    const docid = mapped ? "memories.docid" : `(SELECT d.docid FROM recall_meta_v1 d WHERE d.id=${id})`;
    clauses.push(`NOT EXISTS (SELECT 1 FROM recall_grams_pending_v3 p WHERE p.docid=${docid})`);
  }
  if (routingReadable(db) && cachedStatement(db, "SELECT 1 FROM recall_route_pending_v3 LIMIT 1").get()) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM recall_route_pending_v3 p WHERE p.id=${id})`);
  }
  if (cachedStatement(db, "SELECT 1 FROM fts_repair_queue WHERE kind='memories' LIMIT 1").get()) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM fts_repair_queue p WHERE p.kind='memories' AND p.memory_id=${id})`);
  }
  return clauses.length ? " AND " + clauses.join(" AND ") : "";
}

export function recallSnapshot<T>(db: Database.Database, read: () => T): T {
  return db.inTransaction ? read() : db.transaction(read)();
}

export function pendingRecallIds(db: Database.Database, ids: readonly string[]): Set<string> {
  if (!ids.length) return new Set();
  return recallSnapshot(db, () => {
    const exclusions = recallExclusions(db, "candidate.value");
    if (!exclusions) return new Set<string>();
    const rows = cachedStatement(db, `SELECT candidate.value AS id FROM json_each(?) candidate
      WHERE NOT (1${exclusions})`).all(JSON.stringify(ids)) as {id:string}[];
    return new Set(rows.map(row => row.id));
  });
}

// Never upgrade a request's pinned generation in a later refill.
export function readableGrams(db: Database.Database, pinned?: GramTable | null): GramTable | null {
  if (pinned === null) return null;
  if ((!pinned || pinned === "recall_grams_v3") && gramsReadable(db)) return "recall_grams_v3";
  return legacyGrams(db, pinned);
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
    return recallSnapshot(db, () => recallMetadataReadable(db) ? read() : undefined);
  } catch (error) {
    repairOnError(db, error, gramQuery);
  }
}

// A corrupt MATCH may be the first indication of damage. Retry the current
// request with an older complete generation, then fall back to canonical LIKE.
export function indexedGramRead<T>(
  db: Database.Database, pinned: GramTable | null | undefined, read: (table: GramTable | null) => T
): T | undefined {
  let attempted: GramTable | null = null;
  const result = indexedRead(db, () => {
    attempted = readableGrams(db, pinned);
    return read(attempted);
  }, true);
  if (result !== undefined || !attempted) return result;
  return indexedRead(db, () => read(legacyGrams(db, attempted === "recall_grams_v3" ? undefined : "recall_grams_v1")), true);
}

function markRepair(db: Database.Database, target: number): void {
  db.prepare(`INSERT OR REPLACE INTO recall_index_state(target, phase, readable) VALUES (?, 'repair', 0)`).run(target);
}

function repairOnError(db: Database.Database, error: unknown, gramQuery = false): void {
  if (db.readonly) return;
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : "";
  if (!code.startsWith("SQLITE_CORRUPT") && !/no such (?:table|index): .*recall_/.test(message)) return;
  const routing = /recall_(?:tags|cover|route)_/.test(message);
  const postings = /recall_(?:grams|stats)_/.test(message) || (gramQuery && code.startsWith("SQLITE_CORRUPT"));
  try {
    withoutLockWait(db, () => markRepair(db, routing ? ROUTING : postings ? GRAMS : VERSION));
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

function prepareEntry(db: Database.Database, target: number, key: BatchKey): {entry: Prepared; bytes: number} {
  if (target === ROUTING || key.id === null) return {entry: key, bytes: 0};
  const row = target === VERSION ? source(db, key.id) : undefined;
  const fields = target === GRAMS
    ? cachedStatement(db, `SELECT ${gramFields} FROM memories
        WHERE id=? AND memory_layer='L1' AND deleted_at IS NULL`).get(key.id) as GramSource | undefined
    : row;
  const bytes = fields ? Buffer.byteLength(fields.memory_value) + Buffer.byteLength(fields.searchable_info)
    + Buffer.byteLength(fields.searchable_properties) + Buffer.byteLength(fields.tags_json) : 0;
  return {entry: {...key, row, terms: fields && encodeGrams(fields)}, bytes};
}

function pendingKeys(db: Database.Database, target: number): BatchKey[] {
  const delayed = delayedKeys(db, target);
  const key = target === GRAMS ? "p.docid" : "p.id";
  const source = target === GRAMS
    ? "d.id, p.docid FROM recall_grams_pending_v3 p LEFT JOIN recall_meta_v1 d ON d.docid=p.docid"
    : target === ROUTING ? "p.id FROM recall_route_pending_v3 p" : "p.id FROM recall_pending_v1 p";
  // An older client may have queued a dependent projection for the same
  // ID. Do not validate stale metadata while its source write is in backoff.
  const id = target === GRAMS ? "d.id" : "p.id";
  return cachedStatement(db, `SELECT ${source} WHERE 1
    ${target === VERSION ? "" : `AND NOT EXISTS (SELECT 1 FROM recall_pending_v1 b WHERE b.id=${id})`}
    ${delayed.length ? `AND ${key} NOT IN (SELECT value FROM json_each(?))` : ""}
    ORDER BY ${key} LIMIT ?`).all(...(delayed.length ? [JSON.stringify(delayed)] : []), BATCH_SIZE) as BatchKey[];
}

function retryKey(target: number, key: BatchKey): string | number {
  return target === GRAMS ? key.docid! : key.id!;
}

function readBatch(db: Database.Database, state: BuildState & {target: number}, pending?: BatchKey[]): Prepared[] {
  // Walk the stable text primary key, independent of VACUUM and rowid reuse.
  const keys = pending ?? db.prepare(`SELECT ${state.target !== VERSION ? "id, docid FROM recall_meta_v1" : "id FROM memories"}
    ${state.cursor === null ? "" : "WHERE id > ?"} ORDER BY id LIMIT ?`)
    .all(...(state.cursor === null ? [] : [state.cursor]), BATCH_SIZE) as BatchKey[];
  const batch: Prepared[] = [];
  let bytes = 0;
  const start = performance.now();
  for (const key of keys) {
    try {
      const prepared = prepareEntry(db, state.target, key);
      batch.push(prepared.entry);
      bytes += prepared.bytes;
    } catch (error) {
      if (!pending) throw error; // A full scan must never advance past a failed row.
      deferIndexRow(db, state.target, retryKey(state.target, key), error);
    }
    if (bytes >= 256 * 1024 || performance.now() - start >= 8) break;
  }
  return batch;
}

// Check mappings in bounded pages. The pending triggers fence any subsequent
// changes, including a mutation that did not bump the memory's version.
function verifyBatch(db: Database.Database, batch: Prepared[], target: number, includeRouting: boolean): void {
  if (includeRouting) verifyRouting(db, JSON.stringify(batch.map(entry => entry.id)));
  if (target === ROUTING) return;
  const gramsOnly = target === GRAMS;
  const ids = JSON.stringify(batch.map(entry => entry.id));
  const mismatch = cachedStatement(db, `SELECT 1 FROM json_each(?) b
    LEFT JOIN memories m ON m.id=b.value AND m.memory_layer='L1' AND m.deleted_at IS NULL
    LEFT JOIN recall_meta_v1 d ON d.id=b.value
    WHERE m.id IS NOT d.id OR m.version IS NOT d.version
      OR (d.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM recall_grams_v3 WHERE rowid=d.docid))
      ${gramsOnly ? "" : `OR (SELECT count(*) FROM recall_vectors_v1 v WHERE v.memory_id=b.value) !=
        (SELECT count(*) FROM memory_vector_entries e WHERE e.memory_id=m.id)`}
    LIMIT 1`).get(ids);
  if (mismatch) throw new Error("Inconsistent recall index page");
  const sample = batch.find(item => item.terms);
  if (sample?.terms) {
    const term = sample.terms.split(" ", 1)[0];
    if (!cachedStatement(db, `SELECT 1 FROM recall_grams_v3
      WHERE rowid=(SELECT docid FROM recall_meta_v1 WHERE id=?) AND recall_grams_v3 MATCH ?`)
      .get(sample.id, `"${term}"`)) throw new Error("Missing recall index posting");
  }
}

function writeEntry(db: Database.Database, target: number, entry: Prepared, joint = false): void {
  if (target === VERSION) publish(db, entry.id!, entry.row, entry.terms);
  if (target === GRAMS) replaceGrams(db, "recall_grams_v3", entry.docid!, entry.terms);
  if (joint || target === ROUTING) publishRouting(db, entry.id!);
}

const verifyIndividually = new WeakMap<Database.Database, number>();
const waiting = new WeakSet<Database.Database>();

function repairBatch(db: Database.Database, revision: string, target: number, batch: Prepared[]): void {
  const split = verifyIndividually.get(db) === target || batch.length === 1;
  const written: Prepared[] = [];
  let verifying = false;
  try {
    db.transaction(() => {
      if (recallRevision(db) !== revision) return;
      const publishOne = db.transaction((entry: Prepared) => {
        writeEntry(db, target, entry);
        if (split) verifyBatch(db, [entry], target, target !== GRAMS);
      });
      for (const entry of batch) {
        try {
          publishOne(entry);
          written.push(entry);
        } catch (error) {
          if (!db.inTransaction) throw error;
          deferIndexRow(db, target, retryKey(target, entry), error);
        }
      }
      if (!split && written.length) {
        verifying = true;
        verifyBatch(db, written, target, target !== GRAMS);
        verifying = false;
      }
    }).immediate();
  } catch (error) {
    // A page-level validation failure rolls back the page. Verify its rows
    // separately in the next bounded slice, outside this writer lock.
    if (verifying) verifyIndividually.set(db, target);
    throw error;
  }
  if (split && written.length) verifyIndividually.delete(db);
  for (const entry of written) clearRetry(db, target, retryKey(target, entry));
}

/** One synchronous slice. No source reads or tokenization under the writer lock. */
export function buildRecallIndexBatch(db: Database.Database): boolean {
  if (!initialized.has(db) || db.inTransaction) return false;
  waiting.delete(db);
  const revision = recallRevision(db);
  const states = db.prepare("SELECT target,phase,cursor FROM recall_index_state").all() as (BuildState & {target: number})[];
  const base = states.find(s => s.target === VERSION);
  const grams = states.find(s => s.target === GRAMS);
  const routing = states.find(s => s.target === ROUTING);
  const catalog = structure(db);
  const repairGrams = !catalog.grams || !grams || grams.phase === "repair" ||
    !cachedStatement(db, "SELECT 1 FROM recall_stats_v3 WHERE id=1").get();
  const repairRouting = !catalog.routing || !routing || routing.phase === "repair";
  if (!base || base.phase === "repair" || repairGrams || repairRouting) {
    db.transaction(() => {
      if (recallRevision(db) !== revision) return;
      const rebuildBase = !base || base.phase === "repair";
      if (rebuildBase) db.exec(schema + changeTriggers());
      if (repairGrams || rebuildBase) {
        db.exec("DROP TABLE IF EXISTS recall_grams_v3");
        db.exec(gramSchema);
        db.exec("DELETE FROM recall_grams_pending_v3; UPDATE recall_stats_v3 SET l1_count=0;");
        db.prepare("INSERT OR REPLACE INTO recall_index_state(target) VALUES (?)").run(GRAMS);
      }
      if (repairRouting || rebuildBase) {
        db.exec(dropRouting + routingSchema);
        db.prepare("INSERT OR REPLACE INTO recall_index_state(target) VALUES (?)").run(ROUTING);
      }
      if (rebuildBase) resetRecallIndex(db);
    }).immediate();
    return false;
  }
  if (recallIndexReady(db)) {
    for (const target of [VERSION, GRAMS, ROUTING]) clearRetry(db, target);
    return true;
  }
  const metaReady = recallMetadataReady(db);
  // Drain base writes first. A scan over the existing mapping can build both
  // projections from the same page without rewriting a single v1 row.
  let state = base;
  if (metaReady) {
    if (grams.phase === "scan") state = grams;
    else if (routing.phase === "scan") state = routing;
    else state = cachedStatement(db, "SELECT 1 FROM recall_grams_pending_v3").get() ? grams : routing;
  }
  if (state.phase === "ready") {
    // Ready may also mean a scan just reached its end, before cutover.
    // Never confuse a deferred head with an empty queue.
    let outstanding = false;
    for (const projection of [base, grams, routing]) {
      if (projection.phase !== "ready") continue;
      const table = projection.target === VERSION ? "recall_pending_v1"
        : projection.target === GRAMS ? "recall_grams_pending_v3" : "recall_route_pending_v3";
      if (!cachedStatement(db, `SELECT 1 FROM ${table} LIMIT 1`).get()) continue;
      outstanding = true;
      const keys = pendingKeys(db, projection.target);
      if (keys.length) {
        const batch = readBatch(db, projection, keys);
        if (batch.length) repairBatch(db, revision, projection.target, batch);
        return false;
      }
    }
    if (outstanding) {
      waiting.add(db);
      return false;
    }
  }
  const joint = state.target === GRAMS && grams.phase === "scan" &&
    routing.phase === "scan" && grams.cursor === routing.cursor;
  const batch = state.phase === "scan" ? readBatch(db, state) : [];
  return db.transaction(() => {
    // A concurrent source write (even without a version bump) or checkpoint
    // invalidates the whole page. Nothing from the stale snapshot is published.
    if (recallRevision(db) !== revision) return false;
    for (const entry of batch) writeEntry(db, state.target, entry, joint);
    const targets = joint ? [GRAMS, ROUTING] : [state.target];
    if (batch.length) {
      verifyBatch(db, batch, state.target, joint || state.target !== GRAMS);
      if (state.phase === "scan") {
        for (const target of targets) {
          db.prepare("UPDATE recall_index_state SET cursor=? WHERE target=?").run(batch.at(-1)!.id, target);
        }
      }
      return false;
    }
    for (const target of targets) {
      db.prepare("UPDATE recall_index_state SET phase='ready' WHERE target=?").run(target);
    }
    // The base remains independently readable during upgrades. New targets
    // become visible together only after both deltas have been replayed.
    db.exec(`UPDATE recall_index_state SET readable=target WHERE target=1 AND phase='ready'
        AND NOT EXISTS(SELECT 1 FROM recall_pending_v1);
      UPDATE recall_index_state SET readable=target WHERE target IN (3,4)
        AND NOT EXISTS(SELECT 1 FROM recall_index_state WHERE target IN (1,3,4) AND phase!='ready')
        AND NOT EXISTS(SELECT 1 FROM recall_pending_v1)
        AND NOT EXISTS(SELECT 1 FROM recall_grams_pending_v3)
        AND NOT EXISTS(SELECT 1 FROM recall_route_pending_v3);`);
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
      const finished = withoutLockWait(db, () => {
        if (recallIndexReady(db)) retireLegacyGrams(db);
        const done = buildRecallIndexBatch(db);
        if (done || waiting.has(db)) retryFtsRepairs(db);
        return done;
      });
      failures = 0;
      schedule(finished ? 5_000 : Math.max(waiting.has(db) ? 500 : 20, (performance.now() - start) * 12));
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
