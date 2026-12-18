import { syncRecallIndex } from "./recall-index.js";
import type Database from "better-sqlite3";
import type { MemoryVectorField, MemoryVectorValue } from "./memory-vector-state.js";

export const SQLITE_VEC_VERSION = "0.1.9";
export const VECTOR_SEARCH_WINDOW = 2_000;
const DIRECT_COSINE_LIMIT = 600;
// sqlite-vec 0.1.9 can accumulate scalar and KNN distances differently
// for trailing lanes (e.g. 2- and 3-dimensional vectors). Keep unmeasured
// dimensions on KNN; changing even a low bit can change a tie.
const DIRECT_COSINE_DIMS = new Set([384, 512, 768, 1024, 1536, 2048, 3072]);

interface VectorEntryRow {
  id: number;
  memory_id: string;
  vector_field: MemoryVectorField;
  embedding_model: string | null;
  embedding_provider: string | null;
  embedding_dim: number;
}

export interface VectorSearchCandidate {
  id: number;
  memoryId: string;
  embeddingDim: number;
}

export type DirectDistances = Map<string, Array<{rowid: number; distance: number | null}>>;

export interface VectorSearchHit {
  id: string;
  score: number;
}

export interface SerializedMemoryVector {
  memory_id: string;
  vector_field: MemoryVectorField;
  embedding: string;
  embedding_model: string | null;
  embedding_provider: string | null;
  embedding_dim: number;
  updated_at: string;
}

export interface EmbeddingMaintenanceEntry {
  id: string;
  kind: "memory" | "user_memory";
  dimension: number;
  vectorField?: MemoryVectorField;
  embeddingModel: string | null;
  embeddingProvider: string | null;
}

export interface EmbeddingDimensionCounts {
  totalSlots: number;
  dimensions: Array<{ dimension: number; count: number }>;
}

/** Keeps sqlite-vec details out of the repository and retrieval layers. */
export class SqliteVecStore {
  constructor(private readonly db: Database.Database) {}

  maintenanceEntries(): EmbeddingMaintenanceEntry[] {
    const pageSize = 500;
    const entries: EmbeddingMaintenanceEntry[] = [];
    const primary = this.db.prepare(`
      SELECT m.id AS id, 'memory' AS kind,
             CASE WHEN m.memory_layer = 'L1' THEN 'vec_summary' ELSE 'vec' END AS vectorField,
             COALESCE(v.embedding_dim, 0) AS dimension,
             v.embedding_model AS embeddingModel, v.embedding_provider AS embeddingProvider
      FROM memories m LEFT JOIN memory_vector_entries v
        ON v.memory_id = m.id
        AND v.vector_field = CASE WHEN m.memory_layer = 'L1' THEN 'vec_summary' ELSE 'vec' END
      WHERE m.deleted_at IS NULL AND m.status != 'deleted' AND m.id > ?
      ORDER BY m.id LIMIT ?
    `);
    let afterId = "";
    while (true) {
      const page = primary.all(afterId, pageSize) as EmbeddingMaintenanceEntry[];
      entries.push(...page);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!.id;
    }

    const actions = this.db.prepare(`
      SELECT m.id AS id, 'memory' AS kind, 'vec_action' AS vectorField, v.embedding_dim AS dimension,
             v.embedding_model AS embeddingModel, v.embedding_provider AS embeddingProvider
      FROM memories m JOIN memory_vector_entries v ON v.memory_id = m.id AND v.vector_field = 'vec_action'
      WHERE m.memory_layer = 'L1' AND m.deleted_at IS NULL AND m.status != 'deleted' AND m.id > ?
      ORDER BY m.id LIMIT ?
    `);
    afterId = "";
    while (true) {
      const page = actions.all(afterId, pageSize) as EmbeddingMaintenanceEntry[];
      entries.push(...page);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!.id;
    }
    return entries.sort((left, right) => {
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      const leftField = left.vectorField ?? "";
      const rightField = right.vectorField ?? "";
      return leftField === rightField ? 0 : leftField < rightField ? -1 : 1;
    });
  }

  maintenanceEntriesForTargets(
    targets: ReadonlyArray<{ id: string; vectorField?: MemoryVectorField }>
  ): EmbeddingMaintenanceEntry[] {
    if (targets.length === 0) return [];
    const statement = this.db.prepare(`
      WITH requested AS (
        SELECT CAST(json_extract(value, '$.id') AS TEXT) AS id,
               CAST(json_extract(value, '$.vectorField') AS TEXT) AS requested_field
        FROM json_each(?)
      ), selected AS (
        SELECT requested.id AS id,
               COALESCE(requested.requested_field,
                 CASE WHEN memories.memory_layer = 'L1' THEN 'vec_summary' ELSE 'vec' END) AS vector_field
        FROM requested JOIN memories ON memories.id = requested.id
        WHERE memories.deleted_at IS NULL AND memories.status != 'deleted'
      )
      SELECT selected.id AS id, 'memory' AS kind, selected.vector_field AS vectorField,
             COALESCE(v.embedding_dim, 0) AS dimension,
             v.embedding_model AS embeddingModel, v.embedding_provider AS embeddingProvider
      FROM selected LEFT JOIN memory_vector_entries v
        ON v.memory_id = selected.id AND v.vector_field = selected.vector_field
      ORDER BY selected.id, selected.vector_field
    `);
    const entries: EmbeddingMaintenanceEntry[] = [];
    for (let offset = 0; offset < targets.length; offset += 500) {
      entries.push(...statement.all(JSON.stringify(targets.slice(offset, offset + 500).map(target => ({
        id: target.id,
        vectorField: target.vectorField ?? null
      })))) as EmbeddingMaintenanceEntry[]);
    }
    return entries.sort((left, right) => {
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      const leftField = left.vectorField ?? "";
      const rightField = right.vectorField ?? "";
      return leftField === rightField ? 0 : leftField < rightField ? -1 : 1;
    });
  }

  provenanceUpgradeEntries(): EmbeddingMaintenanceEntry[] {
    const statement = this.db.prepare(`
      SELECT m.id AS id, 'memory' AS kind, v.vector_field AS vectorField,
             v.embedding_dim AS dimension,
             v.embedding_model AS embeddingModel, v.embedding_provider AS embeddingProvider
      FROM memories m JOIN memory_vector_entries v ON v.memory_id = m.id
      WHERE m.deleted_at IS NULL AND m.status != 'deleted' AND v.embedding_dim > 0
        AND (
          (m.memory_layer = 'L1' AND v.vector_field = 'vec_action')
          OR (
            m.memory_layer = 'L2' AND v.vector_field = 'vec'
            AND (
              json_extract(m.properties_json, '$.internal_info.source') = 'feedback.experience.v1'
              OR json_extract(m.properties_json, '$.internal_info.plugin_algorithm') = 'feedback.experience.v1'
            )
          )
        )
        AND m.id > ?
      ORDER BY m.id, v.vector_field LIMIT ?
    `);
    const entries: EmbeddingMaintenanceEntry[] = [];
    let afterId = "";
    const pageSize = 500;
    while (true) {
      const page = statement.all(afterId, pageSize) as EmbeddingMaintenanceEntry[];
      entries.push(...page);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!.id;
    }
    return entries;
  }

  replace(memoryId: string, vectors: MemoryVectorValue[], updatedAt: string): void {
    this.db.transaction(() => {
      this.removeVectors(memoryId);
      for (const vector of vectors) this.writeVector(memoryId, vector, updatedAt);
      syncRecallIndex(this.db, memoryId, true);
    })();
  }

  // The sqlite-vec payload and its entry are one source write. Only the
  // derived recall projection may fail independently, inside its savepoint.
  private mutate(memoryId: string, change: () => void): void {
    const run = () => {
      change();
      syncRecallIndex(this.db, memoryId, true);
    };
    if (this.db.inTransaction) run();
    else this.db.transaction(run)();
  }

  upsert(memoryId: string, value: MemoryVectorValue, updatedAt: string): void {
    this.mutate(memoryId, () => this.writeVector(memoryId, value, updatedAt));
  }

  private writeVector(memoryId: string, value: MemoryVectorValue, updatedAt: string): void {
    assertVector(value.vector);
    const prior = this.db
      .prepare(
        `SELECT id, embedding_dim
         FROM memory_vector_entries
         WHERE memory_id = ? AND vector_field = ?`
      )
      .get(memoryId, value.vectorField) as { id: number; embedding_dim: number } | undefined;

    if (prior && prior.embedding_dim !== value.vector.length) {
      this.deleteVectorRow(prior.id, prior.embedding_dim);
      this.db.prepare(`DELETE FROM memory_vector_entries WHERE id = ?`).run(prior.id);
    }

    this.db
      .prepare(
        `INSERT INTO memory_vector_entries (
          memory_id, vector_field, embedding_model, embedding_provider, embedding_dim, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(memory_id, vector_field) DO UPDATE SET
          embedding_model = excluded.embedding_model,
          embedding_provider = excluded.embedding_provider,
          embedding_dim = excluded.embedding_dim,
          updated_at = excluded.updated_at`
      )
      .run(
        memoryId,
        value.vectorField,
        value.embeddingModel ?? null,
        value.embeddingProvider ?? null,
        value.vector.length,
        updatedAt
      );
    const entry = this.db
      .prepare(
        `SELECT id
         FROM memory_vector_entries
         WHERE memory_id = ? AND vector_field = ?`
      )
      .get(memoryId, value.vectorField) as { id: number };
    const table = this.ensureVectorTable(value.vector.length);
    this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(BigInt(entry.id));
    this.db
      .prepare(`INSERT INTO ${table} (rowid, embedding) VALUES (?, ?)`)
      .run(BigInt(entry.id), vectorToBuffer(value.vector));
  }

  deleteMemory(memoryId: string): void {
    this.mutate(memoryId, () => this.removeVectors(memoryId));
  }

  private removeVectors(memoryId: string, field?: MemoryVectorField): void {
    const where = "memory_id = ?" + (field ? " AND vector_field = ?" : "");
    const params = field ? [memoryId, field] : [memoryId];
    const rows = this.db.prepare(`SELECT id, embedding_dim FROM memory_vector_entries WHERE ${where}`)
      .all(...params) as Array<{ id: number; embedding_dim: number }>;
    for (const row of rows) this.deleteVectorRow(row.id, row.embedding_dim);
    if (rows.length) this.db.prepare(`DELETE FROM memory_vector_entries WHERE ${where}`).run(...params);
  }

  delete(memoryId: string, vectorField: MemoryVectorField): void {
    this.mutate(memoryId, () => this.removeVectors(memoryId, vectorField));
  }

  getMany(memoryIds: string[]): Map<string, MemoryVectorValue[]> {
    if (memoryIds.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT id, memory_id, vector_field, embedding_model, embedding_provider, embedding_dim
         FROM memory_vector_entries
         WHERE memory_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
         ORDER BY id`
      )
      .all(JSON.stringify(memoryIds)) as VectorEntryRow[];
    const result = new Map<string, MemoryVectorValue[]>();
    for (const [dimension, grouped] of groupByDimension(rows)) {
      const table = vectorTableName(dimension);
      if (!this.tableExists(table)) continue;
      const ids = grouped.map((row) => row.id);
      const vectorRows = this.db
        .prepare(
          // Drive vec0 by the finite ID list. An IN subquery can scan all chunks.
          `SELECT v.rowid, v.embedding
           FROM json_each(?) AS ids CROSS JOIN ${table} AS v
           WHERE v.rowid = CAST(ids.value AS INTEGER)`
        )
        .all(JSON.stringify(ids)) as Array<{ rowid: number; embedding: Buffer }>;
      const byId = new Map(vectorRows.map((row) => [Number(row.rowid), bufferToVector(row.embedding)]));
      for (const row of grouped) {
        const vector = byId.get(row.id);
        if (!vector) continue;
        const values = result.get(row.memory_id) ?? [];
        values.push({
          vectorField: row.vector_field,
          vector,
          embeddingModel: row.embedding_model,
          embeddingProvider: row.embedding_provider
        });
        result.set(row.memory_id, values);
      }
    }
    return result;
  }

  search(query: number[], candidates: VectorSearchCandidate[], limit: number, distances?: DirectDistances): VectorSearchHit[] {
    if (query.length === 0 || candidates.length === 0 || limit <= 0) return [];
    const compatible = candidates.filter((candidate) => candidate.embeddingDim === query.length);
    if (compatible.length === 0) return [];
    const table = vectorTableName(query.length);
    if (!this.tableExists(table)) return [];
    const ids = compatible.map((candidate) => candidate.id);
    const memoryIdByEntryId = new Map(compatible.map((candidate) => [candidate.id, candidate.memoryId]));
    const k = Math.min(limit, compatible.length);
    const encoded = vectorToBuffer(query);
    const idList = JSON.stringify(ids);
    if (ids.length <= DIRECT_COSINE_LIMIT && ids.length === memoryIdByEntryId.size &&
        DIRECT_COSINE_DIMS.has(query.length) && this.hasLargeSharedTable(query.length)) {
      // The scalar and vec0 paths share sqlite-vec's float32 cosine distance.
      // Only vec0 defines the tie order, including at the K/K+1 boundary.
      try {
        // The caller owns this cache for one candidate page and DB revision.
        // Re-check the actual K/K+1 boundary even on a cache hit.
        const key = distances ? encoded.toString("base64") : "";
        const direct = distances?.get(key) ?? this.db.prepare(
          `SELECT v.rowid, vec_distance_cosine(v.embedding, ?) AS distance
           FROM json_each(?) AS ids CROSS JOIN ${table} AS v
           WHERE v.rowid = CAST(ids.value AS INTEGER)
           ORDER BY distance`
        ).all(encoded, idList) as Array<{rowid: number; distance: number | null}>;
        if (direct.length === ids.length) distances?.set(key, direct);
        if (direct.length === ids.length && direct.slice(0, k + 1).every((row, index) =>
          Number.isFinite(row.distance) && (index === 0 || row.distance !== direct[index - 1]!.distance)
        )) {
          return direct.slice(0, k).map(row => ({
            id: memoryIdByEntryId.get(row.rowid)!, score: 1 - row.distance!
          }));
        }
      } catch {
        // Older bindings may not expose the scalar function. Preserve KNN errors below.
      }
    }
    const rows = this.db
      .prepare(
        `SELECT rowid, distance
         FROM ${table}
         WHERE embedding MATCH ?
           AND k = ?
           AND rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
         ORDER BY distance`
      )
      .all(encoded, k, idList) as Array<{
        rowid: number;
        distance: number;
      }>;
    return rows.flatMap((row) => {
      const id = memoryIdByEntryId.get(Number(row.rowid));
      return id ? [{ id, score: 1 - Number(row.distance) }] : [];
    });
  }

  private hasLargeSharedTable(dimension: number): boolean {
    // Only a cost hint. On small databases scanning the vec0 chunks is
    // cheaper than hundreds of individual seeks. Bound the index walk and
    // never count the whole table or depend on vec0's internal schema.
    try {
      return Boolean(this.db.prepare(`SELECT 1 FROM recall_vectors_v1
        WHERE vector_field='vec_summary' AND embedding_dim=? LIMIT 1 OFFSET 8191`).get(dimension));
    } catch {
      return false;
    }
  }

  exportRows(): SerializedMemoryVector[] {
    const rows = this.db
      .prepare(
        `SELECT id, memory_id, vector_field, embedding_model, embedding_provider, embedding_dim, updated_at
         FROM memory_vector_entries
         ORDER BY id`
      )
      .all() as Array<VectorEntryRow & { updated_at: string }>;
    const vectors = this.getMany([...new Set(rows.map((row) => row.memory_id))]);
    return rows.flatMap((row) => {
      const value = vectors.get(row.memory_id)?.find((entry) => entry.vectorField === row.vector_field);
      return value
        ? [{
            memory_id: row.memory_id,
            vector_field: row.vector_field,
            embedding: vectorToBuffer(value.vector).toString("base64"),
            embedding_model: row.embedding_model,
            embedding_provider: row.embedding_provider,
            embedding_dim: row.embedding_dim,
            updated_at: row.updated_at
          }]
        : [];
    });
  }

  maintenanceDimensionCounts(): EmbeddingDimensionCounts {
    const totalSlots = Number(this.db.prepare(
      `SELECT COUNT(*)
       FROM memories
       WHERE deleted_at IS NULL AND status != 'deleted'`
    ).pluck().get() ?? 0);
    const dimensions = this.db.prepare(
      `SELECT entries.embedding_dim AS dimension, COUNT(DISTINCT entries.memory_id) AS count
       FROM memory_vector_entries AS entries
       INNER JOIN memories ON memories.id = entries.memory_id
       WHERE memories.deleted_at IS NULL AND memories.status != 'deleted'
       GROUP BY entries.embedding_dim
       ORDER BY count DESC, dimension DESC`
    ).all() as Array<{ dimension: number; count: number }>;
    return { totalSlots, dimensions };
  }

  importRows(rows: SerializedMemoryVector[]): void {
    this.db.transaction(() => {
      const changed = new Set<string>();
      for (const row of rows) {
        const vector = bufferToVector(Buffer.from(row.embedding, "base64"));
        if (vector.length !== row.embedding_dim) {
          throw new Error(`invalid vector dimension for ${row.memory_id}:${row.vector_field}`);
        }
        this.writeVector(row.memory_id, {
          vectorField: row.vector_field,
          vector,
          embeddingModel: row.embedding_model,
          embeddingProvider: row.embedding_provider
        }, row.updated_at);
        changed.add(row.memory_id);
      }
      // A deferred or failed content publication keeps content=1 across
      // both import transactions. Vector-only sync cannot spend a new quota.
      for (const id of changed) syncRecallIndex(this.db, id, true);
    })();
  }

  private ensureVectorTable(dimension: number): string {
    const table = vectorTableName(dimension);
    this.db
      .prepare(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${table}
         USING vec0(embedding float[${dimension}] distance_metric=cosine)`
      )
      .run();
    return table;
  }

  private deleteVectorRow(id: number, dimension: number): void {
    const table = vectorTableName(dimension);
    if (this.tableExists(table)) {
      this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(BigInt(id));
    }
  }

  private tableExists(table: string): boolean {
    return Boolean(this.db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(table));
  }
}

function vectorTableName(dimension: number): string {
  if (!Number.isSafeInteger(dimension) || dimension <= 0) {
    throw new Error(`invalid vector dimension: ${dimension}`);
  }
  return `memory_vec_${dimension}`;
}

function assertVector(vector: number[]): void {
  if (vector.length === 0 || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("vector must contain finite values");
  }
}

function groupByDimension<T extends { embedding_dim: number }>(rows: T[]): Map<number, T[]> {
  const grouped = new Map<number, T[]>();
  for (const row of rows) {
    const values = grouped.get(row.embedding_dim) ?? [];
    values.push(row);
    grouped.set(row.embedding_dim, values);
  }
  return grouped;
}

export function vectorToBuffer(vector: number[]): Buffer {
  const values = Float32Array.from(vector);
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

export function bufferToVector(buffer: Buffer): number[] {
  if (buffer.byteLength === 0 || buffer.byteLength % 4 !== 0) return [];
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const result: number[] = [];
  for (let offset = 0; offset < buffer.byteLength; offset += 4) {
    result.push(view.getFloat32(offset, true));
  }
  return result;
}
