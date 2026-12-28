import Database from "better-sqlite3";
import { chmodSync, existsSync, renameSync, statSync } from "node:fs";
import { installPanelCache, resetPanelCache } from "./panel-cache.js";
import { packagedNativeBindingPath } from "./db.js";
import { memoryDisplayedSourceSql } from "./panel-source-sql.js";
import { LEGACY_SIDE_DIVE_SOURCE, SIDE_DIVE_SOURCE } from "../utils/agent-source-id.js";

export function openPanelCache(source: Database.Database, path: string): Database.Database {
  if(!source.readonly)throw new Error("Persistent panel cache requires a readonly source connection");
  const cachePath = `${path}.panel-cache.sqlite`;
  const nativeBinding = packagedNativeBindingPath();
  const open = () => new Database(cachePath, { ...(nativeBinding ? {nativeBinding} : {}) });
  let cache: Database.Database | undefined;
  try {
    cache = open();
    cache.pragma("journal_mode = WAL");
    cache.pragma("synchronous = NORMAL");
    cache.pragma("busy_timeout = 100");
    installPanelCache(source,cache);
  } catch (error) {
    cache?.close();
    const code = (error as {code?:string}).code;
    if (code !== "SQLITE_CORRUPT" && code !== "SQLITE_NOTADB") throw error;
    // Only this worker owns the cache. Close before quarantining all SQLite files.
    const suffix = `.corrupt-${Date.now()}`;
    for (const ext of ["", "-wal", "-shm"]) if (existsSync(cachePath+ext)) renameSync(cachePath+ext,cachePath+suffix+ext);
    cache = open();
    cache.pragma("journal_mode = WAL");
    cache.pragma("busy_timeout = 100");
    installPanelCache(source,cache);
  }
  try {
    chmodSync(cachePath,0o600);
    for (const ext of ["-wal","-shm"]) if (existsSync(cachePath+ext)) chmodSync(cachePath+ext,0o600);
    cache.exec(`CREATE TABLE IF NOT EXISTS panel_source_file(singleton INTEGER PRIMARY KEY, identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS panel_cache_migrations(name TEXT PRIMARY KEY);`);
    const stat = statSync(path);
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    const state = cache.prepare(`SELECT identity,
      EXISTS(SELECT 1 FROM panel_cache_migrations WHERE name='work_memory_sources') AS migrated
      FROM panel_source_file WHERE singleton=1`).get() as { identity: string; migrated: number } | undefined;
    if (state?.identity !== identity) {
      resetPanelCache(source);
      cache.prepare("INSERT OR REPLACE INTO panel_source_file VALUES(1,?)").run(identity);
    }
    // This attachment inherits the source connection's readonly open mode.
    // All cross-database joins are reads; only the separate cache handle writes.
    source.prepare("ATTACH DATABASE ? AS panel").run(cachePath);
    if (!state?.migrated) migrateWorkMemorySources(source, cache, state?.identity === identity);
    refreshSideDiveSource(cache);
    return cache;
  } catch (error) { cache.close(); throw error; }
}

// A previous desktop version can populate the same cache again after a downgrade.
// Probe the source index first and leave the original traces and their IDs intact.
function refreshSideDiveSource(cache: Database.Database): void {
  const previous = [LEGACY_SIDE_DIVE_SOURCE, SIDE_DIVE_SOURCE.toLowerCase()];
  if (!cache.prepare("SELECT 1 FROM panel_memory_facts WHERE source IN (?, ?) LIMIT 1").get(...previous)) return;
  cache.transaction(() => {
    cache.prepare("UPDATE panel_memory_facts SET source=? WHERE source IN (?, ?)").run(SIDE_DIVE_SOURCE, ...previous);
    cache.exec("DELETE FROM panel_statistics WHERE section IN ('overview','full')");
  })();
}

// New caches use the corrected projection from the start. Only pre-existing v4
// facts need checking, and the durable queue survives a restart before refilling.
function migrateWorkMemorySources(source: Database.Database, cache: Database.Database, existing: boolean): void {
  const stale = existing ? source.prepare(`SELECT m.id FROM (
      SELECT id, source FROM panel.panel_memory_facts
      WHERE memory_layer='L1' AND session_id IS NOT NULL AND source IN ('unknown','memmy')
    ) f JOIN memories m ON m.id=f.id
    WHERE m.deleted_at IS NULL AND NULLIF(trim(m.app_id),'') IS NULL
      AND json_extract(m.properties_json,'$.internal_info.memory_kind')='work_memory'
      AND f.source <> ${memoryDisplayedSourceSql("NULL", "m")}`).pluck().all() : [];
  cache.transaction(() => {
    const marked = cache.prepare("INSERT OR IGNORE INTO panel_cache_migrations(name) VALUES('work_memory_sources')").run();
    if (!marked.changes || !stale.length) return;
    cache.prepare("INSERT OR IGNORE INTO panel_memory_dirty SELECT value,0 FROM json_each(?)").run(JSON.stringify(stale));
    // Both snapshots include the memory source distribution.
    cache.exec("DELETE FROM panel_statistics WHERE section IN ('overview','full')");
  })();
}
