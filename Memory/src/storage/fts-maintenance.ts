import type Database from "better-sqlite3";
import { cachedStatement } from "./cached-statement.js";
import { clearRetry, deferIndexRow, delayedKeys } from "./index-retry.js";
import { createMemoryLogger } from "../logging/logger.js";
import { retrievalDocumentForMemory } from "../algorithm/plugin-algorithms.js";
import type { MemoryRow } from "../types.js";
import { hasRestrictedImportedSkillContent, isIdentityOnlyImportedSkill } from "./imported-skill.js";
import { isL3FieldSnapshotMemory } from "../service/l3-field/snapshot-memory.js";

const logger = createMemoryLogger("fts-maintenance");

type Kind = "memories" | "user_memories";
/** A savepoint also protects callers already inside a business transaction. */
export function writeFts(db: Database.Database, kind: Kind, id: string, values?: readonly string[]): void {
  db.transaction(() => {
    cachedStatement(db, `INSERT OR IGNORE INTO ${kind}_fts_ids(memory_id) VALUES(?)`).run(id);
    const {fts_rowid: rowid} = cachedStatement(db, `SELECT fts_rowid FROM ${kind}_fts_ids WHERE memory_id=?`).get(id) as {fts_rowid: number};
    cachedStatement(db, `DELETE FROM ${kind}_fts WHERE rowid=?`).run(rowid);
    if (values) {
      const columns = kind === "memories" ? "identifier,memory_value,tags" : "content,memory_types";
      cachedStatement(db, `INSERT INTO ${kind}_fts(rowid,id,${columns}) VALUES(${Array(values.length + 2).fill("?").join(",")})`).run(rowid,id,...values);
    }
    cachedStatement(db, "DELETE FROM fts_repair_queue WHERE kind=? AND memory_id=?").run(kind,id);
  })();
  clearRetry(db, kind, id);
}

/** Rebuild only on schema upgrade; canonical source rows repair missing/duplicate/orphan FTS entries. */
export function installFtsMappings(db: Database.Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS fts_repair_queue(kind TEXT NOT NULL,memory_id TEXT NOT NULL,PRIMARY KEY(kind,memory_id))");
  for (const kind of ["memories", "user_memories"] as const) {
    const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(`${kind}_fts_ids`));
    db.exec(`CREATE TABLE IF NOT EXISTS ${kind}_fts_ids(fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,memory_id TEXT NOT NULL UNIQUE)`);
    if (!exists) {
      db.exec(`INSERT INTO ${kind}_fts_ids(fts_rowid,memory_id) SELECT min(f.rowid),f.id FROM ${kind}_fts f JOIN ${kind} s ON s.id=f.id GROUP BY f.id;
        DELETE FROM ${kind}_fts;`);
      let after = "";
      while (true) {
        const ids = db.prepare(`SELECT id FROM ${kind} WHERE id>? ORDER BY id LIMIT 256`).pluck().all(after) as string[];
        if (!ids.length) break;
        for (const id of ids) repairFts(db,kind,id);
        after = ids.at(-1)!;
      }
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${kind}_fts_delete AFTER DELETE ON ${kind} BEGIN
      DELETE FROM ${kind}_fts WHERE rowid=(SELECT fts_rowid FROM ${kind}_fts_ids WHERE memory_id=OLD.id);
      DELETE FROM ${kind}_fts_ids WHERE memory_id=OLD.id;
      DELETE FROM fts_repair_queue WHERE kind='${kind}' AND memory_id=OLD.id;
    END`);
  }
  // Direct SQL and older clients may never call writeFts. Register the repair
  // in the source transaction. L1 topic-only JSON edits do not change its
  // rendered document (identifier, body and tags).
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_fts_pending_insert AFTER INSERT ON memories BEGIN
      INSERT INTO fts_repair_queue VALUES('memories',NEW.id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS memories_fts_pending_update
      AFTER UPDATE OF id,memory_layer,memory_value,tags_json,status,deleted_at,memory_key,info_json,properties_json ON memories
      WHEN OLD.id IS NOT NEW.id OR OLD.memory_layer IS NOT NEW.memory_layer
        OR OLD.memory_value IS NOT NEW.memory_value OR OLD.tags_json IS NOT NEW.tags_json
        OR OLD.status IS NOT NEW.status OR OLD.deleted_at IS NOT NEW.deleted_at
        OR (NEW.memory_layer IN ('L3','Skill') AND (
          OLD.memory_key IS NOT NEW.memory_key OR OLD.info_json IS NOT NEW.info_json OR OLD.properties_json IS NOT NEW.properties_json))
      BEGIN
        INSERT INTO fts_repair_queue VALUES('memories',NEW.id) ON CONFLICT DO NOTHING;
        INSERT INTO fts_repair_queue SELECT 'memories',OLD.id WHERE OLD.id IS NOT NEW.id ON CONFLICT DO NOTHING;
      END;`);
}

export function repairFts(db: Database.Database, kind: Kind, id: string): void {
  if (kind === "user_memories") {
    const row = db.prepare("SELECT content,memory_types_json,status,deleted_at FROM user_memories WHERE id=?").get(id) as
      {content:string;memory_types_json:string;status:string;deleted_at:string|null} | undefined;
    writeFts(db,kind,id,row && row.status === "active" && !row.deleted_at ? [row.content,stringArray(row.memory_types_json).join(" ")] : undefined);
  } else {
    const row = cachedStatement(db, "SELECT id,memory_layer,memory_key,memory_value,tags_json,info_json,properties_json,status,deleted_at FROM memories WHERE id=?").get(id) as
      {id:string;memory_layer:MemoryRow["memoryLayer"];memory_key:string|null;memory_value:string;tags_json:string;info_json:string;properties_json:string;status:string;deleted_at:string|null} | undefined;
    const memory = row && {id:row.id,memoryLayer:row.memory_layer,memoryKey:row.memory_key,memoryValue:row.memory_value,
      tags:stringArray(row.tags_json),info:jsonObject(row.info_json),properties:jsonObject(row.properties_json)} as MemoryRow | undefined;
    writeFts(db,kind,id,row && memory && row.status !== "deleted" && !row.deleted_at
      && !isIdentityOnlyImportedSkill(memory) && !hasRestrictedImportedSkillContent(memory)
      && !isL3FieldSnapshotMemory(memory)
      ? [id,retrievalDocumentForMemory(memory),memory.tags.join(" ")] : undefined);
  }
}

/** The source transaction must survive an error confined to its FTS savepoint. */
export function maintainMemoryFts(db: Database.Database, id: string, write: () => void): void {
  const nested = db.inTransaction;
  try {
    write();
  } catch (error) {
    if (!db.inTransaction && (nested || isBusy(error))) throw error;
    db.prepare("INSERT OR IGNORE INTO fts_repair_queue(kind,memory_id) VALUES('memories',?)").run(id);
    logger.warn("fts.write_deferred", {code: error instanceof Error && "code" in error ? String(error.code) : "unknown"});
  }
}

export function retryFtsRepairs(db: Database.Database, limit = 16): void {
  for (const kind of ["memories", "user_memories"] as const) {
    if (limit <= 0) break;
    const delayed = delayedKeys(db, kind);
    const ids = db.prepare(`SELECT memory_id FROM fts_repair_queue WHERE kind=?
      ${delayed.length ? "AND memory_id NOT IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY memory_id LIMIT ?`).pluck().all(kind, ...(delayed.length ? [JSON.stringify(delayed)] : []), limit) as string[];
    if (!ids.length && !delayed.length) clearRetry(db, kind);
    for (const id of ids) {
      try {
        // Do not clear a marker for a newer document written while repairing.
        db.transaction(() => repairFts(db, kind, id)).immediate();
      } catch (error) {
        deferIndexRow(db, kind, id, error);
      }
      limit--;
    }
  }
}
export function isBusy(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && String(error.code).startsWith("SQLITE_BUSY");
}

function stringArray(text:string):string[] {try{const value:unknown=JSON.parse(text);return Array.isArray(value)?value.filter((x):x is string=>typeof x==="string"):[];}catch{return [];}}
function jsonObject(text:string):Record<string,unknown> {try{const value:unknown=JSON.parse(text);return value && typeof value==="object" && !Array.isArray(value)?value as Record<string,unknown>:{};}catch{return {};}}
