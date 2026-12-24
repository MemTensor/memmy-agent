import type Database from "better-sqlite3";
import { createMemoryLogger } from "../logging/logger.js";

const logger = createMemoryLogger("index-retry");
type Queue = number | "memories" | "user_memories";
type Key = number | string;
interface Failure { attempts: number; code: string; next: number }

// Only the delay is connection-local. The actual work stays in the SQLite
// queues across shutdown, rollback and retries by a different process.
const failures = new WeakMap<Database.Database, Map<Queue, Map<Key, Failure>>>();

export function delayedKeys(db: Database.Database, queue: Queue): Key[] {
  const blocked: Key[] = [];
  const now = Date.now();
  for (const [key, failure] of failures.get(db)?.get(queue) ?? []) {
    if (failure.next > now) blocked.push(key);
  }
  return blocked;
}

export function clearRetry(db: Database.Database, queue: Queue, key?: Key): void {
  if (key === undefined) failures.get(db)?.delete(queue);
  else failures.get(db)?.get(queue)?.delete(key);
}

export function deferIndexRow(db: Database.Database, queue: Queue, key: Key, error: unknown): void {
  const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
  // A lock, storage error, damaged index or expired job affects the operation
  // as a whole. Do not give every row its own retry for a connection failure.
  if (/^SQLITE_(BUSY|LOCKED|FULL|IOERR|READONLY|CORRUPT|NOTADB|NOMEM|INTERRUPT|SCHEMA|CANTOPEN)/.test(code)
    || (error instanceof Error && (/no such (table|index|column)|worker lease is no longer held/.test(error.message)))) {
    throw error;
  }
  let queues = failures.get(db);
  if (!queues) failures.set(db, queues = new Map());
  let rows = queues.get(queue);
  if (!rows) queues.set(queue, rows = new Map());
  const attempts = (rows.get(key)?.attempts ?? 0) + 1;
  const delay = Math.min(60_000, 500 * 2 ** Math.min(attempts - 1, 7));
  rows.set(key, {attempts, code, next: Date.now() + delay});
  if (attempts === 1) logger.warn("index.row_retry", {queue, code, delay});
}
