import type Database from "better-sqlite3";
import { recallExclusions, recallRevision } from "./recall-index.js";
import { chooseVectorRoute, type TagConditions, type VectorRoute } from "./recall-routing.js";
import { VECTOR_SEARCH_WINDOW, type DirectDistances } from "./sqlite-vec-store.js";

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

type SkillPage = {rows: Omit<Entry, "vector_updated_at">[]; distances: DirectDistances};

export class SkillVectorWindows {
  private revision?: string;
  private readonly pages = new Map<string, SkillPage>();

  read(db: Database.Database, key: string, fetch: () => SkillPage["rows"]): SkillPage {
    const revision = recallRevision(db);
    if (revision !== this.revision) {
      this.pages.clear();
      this.revision = revision;
    }
    let page = this.pages.get(key);
    if (!page) {
      page = {rows: fetch(), distances: new Map()};
      this.pages.set(key, page);
    }
    return page;
  }
}

/** Only live for one search, including its rewrites and refill rounds. */
export class RecallVectorWindows {
  private revision?: string;
  private readonly routes = new Map<string, VectorRoute>();
  private readonly pages = new Map<string, Page>();

  read(db: Database.Database, scope: Predicate, excludedIds: readonly string[] = [], tags?: TagConditions): Entry[] {
    const revision = recallRevision(db);
    if (this.revision !== revision) {
      this.routes.clear();
      this.pages.clear();
      this.revision = revision;
    }
    // The compiled predicate includes expanded project membership, model,
    // vector field and every tag. Only exclusions may grow between pages.
    const key = JSON.stringify([scope.where, scope.params, tags]);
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
      let route: VectorRoute | undefined;
      if (tags) {
        const tagKey = JSON.stringify(tags);
        route = this.routes.get(tagKey);
        if (!route) {
          route = chooseVectorRoute(db, tags, tags.all.length || tags.any.length ? recallExclusions(db, "s.memory_id") : "");
          this.routes.set(tagKey, route);
        }
        if (route.path === "ids" && !route.ids.length) return [];
      }
      // CROSS JOIN forces the short list to drive memory_id seeks. On the
      // dense path the clustered key streams candidates in recency order.
      const source = route?.path === "ids"
        ? "json_each(?) AS ids CROSS JOIN recall_cover_v3 v INDEXED BY recall_cover_memory_v3 ON v.memory_id=ids.value"
        : route ? "recall_cover_v3 v" : "recall_vectors_v1 v CROSS JOIN recall_meta_v1 memories ON memories.id=v.memory_id";
      const more = db.prepare(`SELECT v.memory_id AS id, v.id AS vector_id, v.embedding_dim, v.updated_at AS vector_updated_at
        FROM ${source}
        WHERE ${scope.where}${recallExclusions(db, "v.memory_id")}${route?.path === "recent" ? route.where : ""}
          ${excluded.size ? "AND v.memory_id NOT IN (SELECT value FROM json_each(?))" : ""}
          ${after ? "AND (v.updated_at, v.id) < (?, ?)" : ""}
        ORDER BY v.updated_at DESC, v.id DESC LIMIT ?`)
        .all(...(route?.path === "ids" ? [JSON.stringify(route.ids)] : []),
          ...scope.params, ...(route?.path === "recent" ? route.params : []),
          ...(excluded.size ? [JSON.stringify([...excluded])] : []),
          ...(after ? [after.vector_updated_at, after.vector_id] : []), size - rows.length) as Entry[];
      rows.push(...more);
    }
    this.pages.set(key, {rows, excluded});
    return rows;
  }
}
