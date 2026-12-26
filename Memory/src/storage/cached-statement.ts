import type Database from "better-sqlite3";

const maxStatementsPerConnection = 96;
const caches = new WeakMap<Database.Database, {
  prepare: Database.Database["prepare"];
  statements: Map<string, Database.Statement>;
}>();

/** Reuse compiled SQL for immediate calls. Values and lease checks are evaluated on each execution. */
export function cachedStatement(
  db: Database.Database, sql: string
): Pick<Database.Statement, "get" | "all" | "run"> {
  let cache = caches.get(db);
  // Installing a connection-level prepare wrapper (e.g. lease fencing) invalidates old handles.
  if (!cache || cache.prepare !== db.prepare) {
    cache = { prepare: db.prepare, statements: new Map() };
    caches.set(db, cache);
  }
  const { statements } = cache;
  const existing = statements.get(sql);
  if (existing) {
    if (existing.busy) return db.prepare(sql);
    statements.delete(sql);
    statements.set(sql, existing);
    return existing;
  }
  const statement = db.prepare(sql);
  if (statements.size >= maxStatementsPerConnection) {
    statements.delete(statements.keys().next().value!);
  }
  statements.set(sql, statement);
  return statement;
}
