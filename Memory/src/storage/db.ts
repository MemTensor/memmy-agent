import Database from "better-sqlite3";
import { panelSourceForStatsRow } from "../utils/panel-source.js";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { getLoadablePath as getSqliteVecLoadablePath } from "sqlite-vec";
import { attachRecallReader, installRecallIndex } from "./recall-index.js";
import { getSchemaVersion, migrate, SCHEMA_VERSION } from "./schema.js";
import { SQLITE_VEC_VERSION } from "./sqlite-vec-store.js";
import { protectJobLeaseWrites } from "./job-lease-context.js";
import { createMemoryLogger } from "../logging/logger.js";

const startupLogger = createMemoryLogger("storage");

export interface MemoryDbOptions {
  path?: string;
  readonly?: boolean;
  /** The caller already prepared and verified this database in an isolated startup worker. */
  skipMigrations?: boolean;
  onStartupStage?: (stage: MemoryDbStartupStage) => void;
}

export interface MemoryDbStartupStage {
  phase: string;
  elapsedMs: number;
  currentSchemaVersion?: number;
  targetSchemaVersion: number;
}

// Reuse the paths resolved at startup. In the packaged binary, resolving the
// native binding again would copy the addon on every interactive search.
const readerBindings = new WeakMap<Database.Database, { nativeBinding?: string; extension: string }>();

/** Pin a WAL read view without putting the service writer in a transaction. */
export function openRecallReader(writer: Database.Database): Database.Database | undefined {
  const paths = readerBindings.get(writer);
  if (!paths || writer.memory || writer.inTransaction) return undefined;
  const reader = new Database(writer.name, {
    readonly: true, fileMustExist: true, timeout: 0,
    ...(paths.nativeBinding ? { nativeBinding: paths.nativeBinding } : {})
  });
  try {
    if (reader.pragma("journal_mode", { simple: true }) !== "wal") {
      reader.close();
      return undefined;
    }
    reader.loadExtension(paths.extension);
    // BEGIN alone is deferred until the first read.
    reader.exec("BEGIN; SELECT 1 FROM memories LIMIT 1");
    attachRecallReader(writer, reader);
    return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
}

export class MemoryDb {
  readonly path: string;
  readonly db: Database.Database;

  constructor(options: MemoryDbOptions = {}) {
    const startedAt = Date.now();
    const stage = (phase: string, currentSchemaVersion?: number): void => {
      const snapshot: MemoryDbStartupStage = {
        phase,
        elapsedMs: Date.now() - startedAt,
        ...(currentSchemaVersion === undefined ? {} : { currentSchemaVersion }),
        targetSchemaVersion: SCHEMA_VERSION
      };
      startupLogger.info("storage.startup_stage", { ...snapshot });
      options.onStartupStage?.(snapshot);
    };
    this.path = options.path ?? defaultDatabasePath();
    if (!options.readonly) mkdirSync(dirname(this.path), { recursive: true });
    stage("database.opening");
    const nativeBinding = packagedNativeBindingPath();
    this.db = new Database(this.path, {
      readonly: options.readonly ?? false,
      fileMustExist: options.readonly ?? false,
      ...(nativeBinding ? { nativeBinding } : {})
    });
    stage("database.opened");
    const extensionPath = packagedNativeAssetPath(getSqliteVecLoadablePath());
    const unpackedPath = extensionPath.replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
    const extension = existsSync(unpackedPath) ? unpackedPath : extensionPath;
    this.db.loadExtension(extension);
    readerBindings.set(this.db, { nativeBinding, extension });
    stage("sqlite_vec.loaded");
    const loadedVersion = (this.db.prepare(`SELECT vec_version() AS version`).get() as { version: string }).version;
    if (loadedVersion !== `v${SQLITE_VEC_VERSION}`) {
      this.db.close();
      throw new Error(`sqlite-vec version mismatch: expected v${SQLITE_VEC_VERSION}, got ${loadedVersion}`);
    }
    try {
      this.db.function("panel_source", { deterministic: true }, (infoSource, internalSource, sessionId, conversationId, agentId, appId) => panelSourceForStatsRow({
        infoSource, internalSource,
        sessionId: typeof sessionId === "string" ? sessionId : undefined,
        conversationId: typeof conversationId === "string" ? conversationId : undefined,
        agentId: typeof agentId === "string" ? agentId : undefined,
        appId: typeof appId === "string" ? appId : undefined
      }));
      this.configure(options.readonly ?? false);
      stage("database.configured");
      if (!options.readonly) {
        const currentSchemaVersion = this.currentSchemaVersion();
        stage("schema.detected", currentSchemaVersion);
        if (options.skipMigrations) {
          if (currentSchemaVersion !== SCHEMA_VERSION) {
            throw new Error(`Memory database preparation did not reach schema ${SCHEMA_VERSION}; received ${currentSchemaVersion}`);
          }
          stage("migration.prepared", currentSchemaVersion);
        } else {
          stage("backup.checking", currentSchemaVersion);
          this.createPreMigrationBackup(currentSchemaVersion);
          stage("backup.completed", currentSchemaVersion);
          stage("migration.starting", currentSchemaVersion);
          migrate(this.db);
          stage("migration.completed", SCHEMA_VERSION);
        }
        installRecallIndex(this.db);
      }
      protectJobLeaseWrites(this.db);
      stage("database.ready");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  schemaVersion(): {
    version: number;
    lastMigrationId?: string;
  } {
    return getSchemaVersion(this.db);
  }

  private configure(readonly: boolean): void {
    this.db.pragma("foreign_keys = ON");
    if (!readonly) {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = NORMAL");
    } else {
      this.db.pragma("query_only = ON");
    }
    this.db.pragma("busy_timeout = 5000");
  }

  private currentSchemaVersion(): number {
    try {
      return getSchemaVersion(this.db).version;
    } catch {
      return 0;
    }
  }

  private createPreMigrationBackup(version = this.currentSchemaVersion()): void {
    if (this.path === ":memory:" || !existsSync(this.path)) return;
    if (version <= 0 || version >= SCHEMA_VERSION) return;
    const backupPath = `${this.path}.pre-v${SCHEMA_VERSION}.bak`;
    if (existsSync(backupPath)) {
      const backup = new Database(backupPath, {readonly:true,fileMustExist:true});
      try {
        if (backup.pragma("quick_check", {simple:true}) !== "ok" || getSchemaVersion(backup).version !== version) {
          throw new Error(`Invalid migration backup: ${backupPath}; preserve it and choose a new backup location`);
        }
      } finally { backup.close(); }
      return;
    }
    const partial = `${backupPath}.${process.pid}.partial`;
    try {
      this.db.pragma("wal_checkpoint(FULL)");
      this.db.prepare("VACUUM INTO ?").run(partial);
      renameSync(partial, backupPath);
    } catch (error) {
      rmSync(partial, {force:true});
      throw error;
    }
  }
}

export function packagedNativeBindingPath(): string | undefined {
  if (!(process as NodeJS.Process & { pkg?: unknown }).pkg) return undefined;
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "../../../node_modules/better-sqlite3/build/Release/better_sqlite3.node"),
    resolve(moduleDir, "node_modules/better-sqlite3/build/Release/better_sqlite3.node")
  ];
  const source = candidates.find((candidate) => existsSync(candidate));
  if (!source) return undefined;
  const targetDirectory = join(tmpdir(), "memmy-memory-native");
  const target = join(targetDirectory, "better_sqlite3.node");
  // Refresh on every start so an upgraded package cannot reuse a stale
  // native addon left by a previous executable with the same temp path.
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  copyFileSync(source, target);
  return target;
}

export function packagedNativeAssetPath(source: string): string {
  if (!(process as NodeJS.Process & { pkg?: unknown }).pkg) return source;
  if (!existsSync(source)) return source;
  const targetDirectory = join(tmpdir(), "memmy-memory-native");
  const target = join(targetDirectory, basename(source));
  if (!existsSync(target)) {
    mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
    copyFileSync(source, target);
  }
  return target;
}

export function defaultDatabasePath(): string {
  const baseDir =
    process.env.MEMMY_MEMORY_HOME ??
    process.env.MEMORY_SERVICE_HOME ??
    join(homedir(), ".memmy", "memory-service");
  return join(baseDir, "memory.sqlite");
}
