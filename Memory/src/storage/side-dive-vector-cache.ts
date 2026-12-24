import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { packagedNativeBindingPath } from "./db.js";

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// Bump the cache format if the model, quantization, pooling or normalization changes.
export function sideDiveCachePath(directory: string, source: string, owner: string) {
  return join(directory, "minilm-l6-v2-q8-v1-" + digest(JSON.stringify([source, owner])).slice(0, 16) + ".sqlite");
}

export function clearSideDiveCache(path: string, id?: string) {
  if (!existsSync(path)) return;
  const cache = new SideDiveVectorCache(path);
  try { cache.clear(id); } finally { cache.close(); }
}

interface CachedVector { key: string; fingerprint: string; vector: Float32Array }

// This connection never opens or attaches the source database. Store no text,
// queries or source IDs. Each committed batch can be reused after interruption.
export class SideDiveVectorCache {
  private db: Database.Database;
  private select: Database.Statement;
  private insert: Database.Statement;
  private remove: Database.Statement;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const nativeBinding = packagedNativeBindingPath();
    const open = () => {
      const db = new Database(path, { timeout: 50, ...(nativeBinding ? { nativeBinding } : {}) });
      try {
        chmodSync(path, 0o600);
        db.pragma("journal_mode = WAL");
        db.pragma("synchronous = NORMAL");
        db.exec("CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, data BLOB NOT NULL) WITHOUT ROWID");
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    };
    try {
      this.db = open();
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "SQLITE_CORRUPT" && code !== "SQLITE_NOTADB") throw error;
      const suffix = ".corrupt-" + Date.now();
      for (const ext of ["", "-wal", "-shm"]) {
        if (existsSync(path + ext)) renameSync(path + ext, path + suffix + ext);
      }
      this.db = open();
    }
    try {
      this.select = this.db.prepare("SELECT data FROM vectors WHERE key=? AND fingerprint=?").pluck();
      this.insert = this.db.prepare("INSERT OR REPLACE INTO vectors VALUES (?,?,?)");
      this.remove = this.db.prepare("DELETE FROM vectors WHERE key=?");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  read(key: string, fingerprint: string, passages = 1) {
    const data = this.select.get(key, fingerprint);
    if (!Buffer.isBuffer(data) || data.length !== passages * 384 * Float32Array.BYTES_PER_ELEMENT) return;
    const vector = new Float32Array(Uint8Array.from(data).buffer);
    if (vector.every(Number.isFinite)) return vector;
  }

  write(rows: CachedVector[]) {
    this.db.transaction(() => {
      for (const { key, fingerprint, vector } of rows) {
        this.insert.run(key, fingerprint, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
      }
    })();
  }

  prune(keep: Set<string>) {
    const keys = this.db.prepare("SELECT key FROM vectors").pluck().all() as string[];
    this.db.transaction(() => {
      for (const key of keys) if (!keep.has(key)) this.remove.run(key);
    })();
  }

  clear(id?: string) {
    if (id !== undefined) this.remove.run(digest(id));
    else this.db.exec("DELETE FROM vectors");
  }

  close() { this.db.close(); }
}
