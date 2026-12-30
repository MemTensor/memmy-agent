import type Database from "better-sqlite3";
import { cachedStatement } from "./cached-statement.js";

// Older clients populate recall_vectors_v1 positionally. Read their mapping
// into a clustered covering index instead of altering it or scanning vector
// blobs. The primary key serves both model-specific and unqualified scans.
const inputs = [
  ["recall_meta_v1", "id"], ["recall_vectors_v1", "memory_id"],
  ["recall_tags_v3", "memory_id"], ["recall_cover_v3", "memory_id"]
] as const;
const changeTriggers = inputs.flatMap(([table, column]) =>
  ["INSERT", "DELETE", "UPDATE"].map(op => {
    const refs = op === "UPDATE" ? ["OLD", "NEW"] : [op === "DELETE" ? "OLD" : "NEW"];
    const name = `recall_route_${table}_${op}`;
    // Changes made by an older client (including vector-only writes) survive
    // its own checkpoint. Our publication clears the marker in the same txn.
    return {name, sql: `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${op} ON ${table}
      BEGIN INSERT INTO recall_route_pending_v3(id) VALUES ${refs.map(ref => `(${ref}.${column})`).join(",")}
        ON CONFLICT(id) DO NOTHING; END;`};
  })
);

export const routingObjects = ["recall_route_pending_v3", "recall_tags_v3", "recall_tags_memory_v3",
  "recall_cover_v3", "recall_cover_memory_v3", ...changeTriggers.map(t => t.name)];

export const routingSchema = `
  CREATE TABLE IF NOT EXISTS recall_route_pending_v3(id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS recall_tags_v3(
    tag TEXT NOT NULL, memory_id TEXT NOT NULL, PRIMARY KEY(tag, memory_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS recall_tags_memory_v3 ON recall_tags_v3(memory_id, tag);
  CREATE TABLE IF NOT EXISTS recall_cover_v3(
    vector_field TEXT NOT NULL, embedding_dim INTEGER NOT NULL, updated_at TEXT NOT NULL,
    id INTEGER NOT NULL, memory_id TEXT NOT NULL, embedding_provider TEXT, embedding_model TEXT,
    memory_layer TEXT NOT NULL, status TEXT NOT NULL, deleted_at TEXT, kind, project_id TEXT,
    PRIMARY KEY(vector_field, embedding_dim, updated_at DESC, id DESC)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS recall_cover_memory_v3 ON recall_cover_v3(memory_id);
  ${changeTriggers.map(t => t.sql).join("\n")}
`;

export const dropRouting = `
  ${changeTriggers.map(t => `DROP TRIGGER IF EXISTS ${t.name};`).join("\n")}
  DROP TABLE IF EXISTS recall_tags_v3;
  DROP TABLE IF EXISTS recall_cover_v3;
  DROP TABLE IF EXISTS recall_route_pending_v3;
`;

// Use SQLite's lower(CAST(... AS TEXT)) on stored values exactly as the
// legacy json_each predicate does. Only the query side trims its input.
const tagSource = ["tags_json", "info_json", "properties_json"].map(column =>
  `SELECT lower(CAST(t.value AS TEXT)) AS tag, m.id FROM recall_meta_v1 m,
    json_each(m.${column}${column === "tags_json" ? "" : ", '$.tags'"}) t
    WHERE m.id=? AND t.value IS NOT NULL`).join(" UNION ");

export function publishRouting(db: Database.Database, id: string, vectorsOnly = false): void {
  if (!vectorsOnly) {
    cachedStatement(db, "DELETE FROM recall_tags_v3 WHERE memory_id=?").run(id);
    cachedStatement(db, "INSERT INTO recall_tags_v3(tag,memory_id) " + tagSource).run(id, id, id);
  }
  cachedStatement(db, "DELETE FROM recall_cover_v3 WHERE memory_id=?").run(id);
  cachedStatement(db, `INSERT INTO recall_cover_v3
    SELECT v.vector_field, v.embedding_dim, v.updated_at, v.id, v.memory_id, v.embedding_provider, v.embedding_model,
      m.memory_layer, m.status, m.deleted_at, m.kind, m.project_id
    FROM recall_vectors_v1 v JOIN recall_meta_v1 m ON m.id=v.memory_id WHERE v.memory_id=?`).run(id);
  cachedStatement(db, "DELETE FROM recall_route_pending_v3 WHERE id=?").run(id);
}

export function verifyRouting(db: Database.Database, ids: string): void {
  const mismatch = cachedStatement(db, `SELECT 1 FROM json_each(?) b WHERE
    (SELECT count(*) FROM recall_vectors_v1 v WHERE v.memory_id=b.value) !=
    (SELECT count(*) FROM recall_cover_v3 c WHERE c.memory_id=b.value)
    OR EXISTS (SELECT 1 FROM recall_vectors_v1 v JOIN recall_meta_v1 m ON m.id=v.memory_id
      WHERE v.memory_id=b.value AND NOT EXISTS (SELECT 1 FROM recall_cover_v3 c
        WHERE c.memory_id=b.value AND c.id=v.id AND c.vector_field=v.vector_field
        AND c.updated_at=v.updated_at AND c.embedding_dim=v.embedding_dim
        AND c.embedding_provider IS v.embedding_provider AND c.embedding_model IS v.embedding_model
        AND c.status=m.status AND c.deleted_at IS m.deleted_at AND c.memory_layer=m.memory_layer
        AND c.kind IS m.kind AND c.project_id IS m.project_id)) LIMIT 1`).get(ids);
  if (mismatch) throw new Error("Inconsistent recall vector projection");
  const sample = (JSON.parse(ids) as string[])[0];
  if (sample && cachedStatement(db, `SELECT 1 FROM (${tagSource}) t
    WHERE NOT EXISTS (SELECT 1 FROM recall_tags_v3 x WHERE x.tag=t.tag AND x.memory_id=t.id) LIMIT 1`)
    .get(sample, sample, sample)) throw new Error("Missing recall tag posting");
}

export function l1TagRoutingThreshold(l1Count: number): number {
  // N is the maintained L1 row count. M is the number of distinct tag matches.
  // ID lookups scale with M. With evenly distributed tags, a recency scan
  // visits about 2,000 * N / M rows to fill the 2,000-vector window.
  // The factor 1,000 in sqrt(1,000 * N) reflects measured per-row costs.
  // Use a floor of 2,000 and round to the nearest 500 to keep routing stable
  // as the library grows. This threshold never changes the retrieval window.
  const estimate = Math.max(2_000, Math.round(Math.sqrt(1_000 * l1Count)));
  return Math.round(estimate / 500) * 500;
}

export type TagConditions = {all: string[]; any: string[]};
export type VectorRoute = {path: "ids"; ids: string[]} | {path: "recent"; where: string; params: string[]};

export function tagConditions(all?: string[], any?: string[]): TagConditions {
  const normalize = (tags?: string[]) => [...new Set((tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean))];
  return {all: normalize(all), any: normalize(any)};
}

function tagChecks(alias: string, all: string[], any: string[]) {
  const clauses = all.map(() => `EXISTS (SELECT 1 FROM recall_tags_v3 t WHERE t.memory_id=${alias}.memory_id AND t.tag=?)`);
  if (any.length) clauses.push(`EXISTS (SELECT 1 FROM recall_tags_v3 t WHERE t.memory_id=${alias}.memory_id
    AND t.tag IN (${any.map(() => "?").join(",")}))`);
  return {where: clauses.map(s => " AND " + s).join(""), params: [...all, ...any]};
}

export function chooseVectorRoute(db: Database.Database, {all, any}: TagConditions, exclusions = ""): VectorRoute {
  if (all.length || any.length) {
    const stats = cachedStatement(db, "SELECT l1_count FROM recall_stats_v3 WHERE id=1").get() as {l1_count: number};
    const threshold = l1TagRoutingThreshold(stats.l1_count);
    // An explicit tag is a necessary condition. Otherwise probe the union
    // and deduplicate before LIMIT, even when a row matches several tags.
    const seed = all.length ? all.slice(0, 1) : any;
    const rest = all.length ? tagChecks("s", all.slice(1), any) : {where: "", params: []};
    const rows = db.prepare(`SELECT ${seed.length > 1 ? "DISTINCT" : ""} s.memory_id FROM recall_tags_v3 s
      WHERE s.tag IN (${seed.map(() => "?").join(",")})${rest.where}${exclusions} LIMIT ?`)
      .pluck().all(...seed, ...rest.params, threshold + 1) as string[];
    if (rows.length <= threshold) return {path: "ids", ids: rows};
  }
  return {path: "recent", ...tagChecks("v", all, any)};
}
