import type Database from "better-sqlite3";
import { recallRevision } from "./recall-index.js";
import { VECTOR_SEARCH_WINDOW } from "./sqlite-vec-store.js";

interface Entry {
  id: string;
  vector_id: number;
  embedding_dim: number;
  vector_updated_at: string;
}

interface Page {
  excluded: Set<string>;
  rows: Entry[];
}

type Param = string | number | Buffer | null;
type Predicate = { where: string; params: Param[] };

/** Only live for one search, including its rewrites and refill rounds. */
export class RecallVectorWindows {
  private revision?: string;
  private readonly pages = new Map<string, Page>();

  read(db: Database.Database, scope: Predicate, excludedIds: readonly string[] = []): Entry[] {
    const revision = recallRevision(db);
    if (this.revision !== revision) {
      this.pages.clear();
      this.revision = revision;
    }
    // The compiled predicate includes expanded project membership, model,
    // vector field and every tag. Only exclusions may grow between pages.
    const key = JSON.stringify([scope.where, scope.params]);
    const previous = this.pages.get(key);
    const excluded = new Set(excludedIds);
    const extend = previous && [...previous.excluded].every(id => excluded.has(id));
    if (extend && previous.excluded.size === excluded.size) return previous.rows;

    const size = VECTOR_SEARCH_WINDOW + 1;
    const rows = extend ? previous.rows.filter(row => !excluded.has(row.id)) : [];
    if (!extend || (previous.rows.length === size && rows.length < size)) {
      // Keep the look-ahead row if still eligible. Advance from the *old*
      // last vector even when it has just been excluded.
      const after = extend ? previous.rows.at(-1) : undefined;
      const more = db.prepare(`SELECT memories.id, v.id AS vector_id, v.embedding_dim, v.updated_at AS vector_updated_at
        FROM recall_vectors_v1 v CROSS JOIN recall_meta_v1 memories ON memories.id=v.memory_id
        WHERE ${scope.where}
          ${excluded.size ? "AND memories.id NOT IN (SELECT value FROM json_each(?))" : ""}
          ${after ? "AND (v.updated_at, v.id) < (?, ?)" : ""}
        ORDER BY v.updated_at DESC, v.id DESC LIMIT ?`)
        .all(...scope.params, ...(excluded.size ? [JSON.stringify([...excluded])] : []),
          ...(after ? [after.vector_updated_at, after.vector_id] : []), size - rows.length) as Entry[];
      rows.push(...more);
    }
    this.pages.set(key, {rows, excluded});
    return rows;
  }
}
