import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CandidateReads } from "../../src/service/retrieval/candidate-reads.js";
import { IndexedCandidatePool } from "../../src/service/retrieval/indexed-candidate-pool.js";
import { MemoryDb } from "../../src/storage/db.js";
import {
  bigramMatch, buildRecallIndexBatch, installRecallIndex, recallIndexReady,
  resetRecallIndex, startRecallIndexMaintenance
} from "../../src/storage/recall-index.js";
import { RecallVectorWindows } from "../../src/storage/recall-vector-window.js";
import { Repositories } from "../../src/storage/repositories.js";
import { migrate } from "../../src/storage/schema.js";
import { vectorToBuffer } from "../../src/storage/sqlite-vec-store.js";
import type { MemoryFilter, MemoryRow } from "../../src/types.js";

const at = "2026-11-01T00:00:00.000Z";
const l1: MemoryFilter = {memoryLayer: "L1"};
const identity = {provider: "openai_compatible", model: "test"};
const cleanup: Array<() => void> = [];

function open(path = ":memory:") {
  const owner = new MemoryDb({path});
  const db = owner.db;
  cleanup.push(() => { if (db.open) owner.close(); });
  const repos = new Repositories(db);
  const pool = new IndexedCandidatePool({repos, memoryHasImportPipeline: () => false});
  return {db, repos, pool, m: repos.memories};
}

function temporaryDatabase() {
  const root = mkdtempSync(join(tmpdir(), "recall-index-"));
  cleanup.push(() => rmSync(root, {recursive: true, force: true}));
  return join(root, "memory.sqlite");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const task of cleanup.splice(0).reverse()) task();
});

function memory(id: string, body = "记忆检索 release", patch: Partial<MemoryRow> = {}): MemoryRow {
  return {
    id, memoryLayer: "L1", userId: "local", memoryType: "LongTermMemory",
    timeline: at, status: "activated", visibility: "private", createdAt: at, updatedAt: at,
    memoryKey: id, memoryValue: body, tags: [], version: 1, deletedAt: null, info: {},
    properties: {internal_info: {memory_layer: "L1", memory_kind: "trace"}}, ...patch
  };
}

function drain(db: MemoryDb["db"]) {
  for (let i = 0; i < 100; ++i) {
    if (buildRecallIndexBatch(db)) return;
  }
  throw new Error("Recall indexing did not converge");
}

describe("candidate existence", () => {
  it("short-circuits the empty scope and applies the same eligibility predicates as the exact count", () => {
    const {pool, repos, m, db} = open();
    const scope = {userId: "local", layers: ["L1" as const], projectId: "a"};
    const exact = vi.spyOn(m, "count");
    expect(pool.hasRetrievalCandidates({...scope, layers: []})).toBe(false);
    expect(pool.hasRetrievalCandidates(scope)).toBe(false);
    m.insert(memory("work", "release", {
      status: "resolving", tags: ["typescript"], info: {project_id: "b"},
      properties: {internal_info: {memory_layer: "L1", memory_kind: "work_memory"}}
    }));
    expect(pool.hasRetrievalCandidates(scope)).toBe(false);
    expect(pool.hasRetrievalCandidates({...scope, projectId: "b", tags: ["missing"]})).toBe(false);
    expect(pool.hasRetrievalCandidates({...scope, projectId: "b", tags: ["TYPESCRIPT"]})).toBe(true);
    expect(pool.hasRetrievalVectorCandidates({...scope, projectId: "b"})).toBe(false);
    expect(exact).not.toHaveBeenCalled();
    expect(pool.retrievalCandidateCount({...scope, projectId: "b"})).toBe(1);
    expect(m.count({...l1, createdAtGte: at})).toBe(1);
    expect(repos.userMemories.hasActive("local")).toBe(false);
    db.prepare(`INSERT INTO user_memories (id,source_turn_id,user_id,content,normalized_user_text_hash,created_at,updated_at)
      VALUES ('u','t','local','fact','hash',?,?)`).run(at, at);
    expect(repos.userMemories.hasActive("local")).toBe(true);
    db.exec("UPDATE user_memories SET status='archived'");
    expect(repos.userMemories.hasActive("local")).toBe(false);
  });
});

describe("L1 text projections", () => {
  it("keeps all OR branches, verifies substrings, deduplicates grams and preserves LIKE order", () => {
    const {m, db} = open();
    m.insert(memory("a", "记忆检索记忆检索"));
    m.insert(memory("b", "只含检索"));
    m.insert(memory("c", "记忆，忆检，检索"));
    m.insert(memory("d", "other", {tags: ["中文"]}));
    m.insert(memory("e", "foo", {info: {title: "上海"} }));
    m.insert(memory("标识", "other"));
    m.insert(memory("x", "foo", {memoryKey: "边界拼"}));
    expect(recallIndexReady(db)).toBe(true);
    const search = (terms: string[]) => m.searchPatternIds(terms, l1, 20);
    expect(search(["记忆检索"]).map(x => x.id)).toEqual(["a"]);
    expect(search(["记忆检索", "检索"]).map(x => x.id)).toEqual(["c", "b", "a"]);
    expect(search(["中文", "上海", "标识"]).map(x => x.id)).toEqual(["标识", "e", "d"]);
    expect(m.searchStructuralIds(["中文"], l1)).toEqual([]);
    expect(search(["边界拼foo"])).toEqual([]);
    expect(search(["空白"])).toEqual([]);
    expect(bigramMatch(["记忆", "记"])).toBeUndefined();
    for (const terms of [["记忆", "只"], ["记忆检索"], ["foo"], ["OO"], ["foo%"], ["_"], ["\\"]]) {
      expect(search(terms)).toEqual(m.searchPatternIds(terms, l1, 20, false, false));
    }
    const statements = vi.spyOn(db, "prepare");
    search(["记忆"]);
    expect(statements.mock.calls.some(([sql]) => sql.includes("recall_grams_v1 MATCH"))).toBe(true);
    statements.mockClear();
    search(["记忆", "只"]);
    expect(statements.mock.calls.some(([sql]) => sql.includes("recall_grams_v1 MATCH"))).toBe(false);
  });

  it("keeps dense postings in canonical order after exclusions and verifies long mixed identifiers", () => {
    const {m, db} = open();
    db.transaction(() => {
      for (let n = 0; n < 310; ++n) m.insert(memory(String(n).padStart(3, "0"), "记忆记录 ERR_A-12"));
    })();
    const scope = {...l1, excludedIds: ["309", "307"]};
    for (const terms of [["记忆"], ["记忆", "ERR_A-12"], ["ERR_A-12"], ["记", "记录"]]) {
      const actual = m.searchPatternIds(terms, scope, 3);
      expect(actual).toEqual(m.searchPatternIds(terms, scope, 3, false, false));
      expect(actual.map(hit => hit.id)).toEqual(["308", "306", "305"]);
    }
  });

  it("does not truncate tied FTS rows and keeps the original ID order across the probe boundary", () => {
    const {m, db} = open();
    db.transaction(() => {
      for (let n = 200; n > 100; n--) m.insert(memory(String(n), "release test"));
    })();
    const exact = m.searchFtsIds("release", l1, 3, true, false);
    expect(exact.map(hit => hit.id)).toEqual(["101", "102", "103"]);
    expect(m.searchFtsIds("release", l1, 3, true)).toEqual(exact);
  });

  it("keeps unmapped legacy FTS rows and rechecks actual IDs in the small layers", () => {
    const {m, db} = open();
    for (const layer of ["Skill", "L2", "L3"] as const) {
      m.insert(memory(layer, "release", {memoryLayer: layer,
        properties: {internal_info: {memory_layer: layer}}}));
      db.prepare("DELETE FROM memories_fts_ids WHERE memory_id=?").run(layer);
      const scope = {memoryLayer: layer};
      const expected = m.searchFtsIds("release", scope, 10, true, false);
      expect(expected.map(hit => hit.id)).toEqual([layer]);
      expect(m.searchFtsIds("release", scope, 10, true)).toEqual(expected);
      expect(m.searchFtsIds("release", {...scope, excludedIds: [layer]}, 10, true)).toEqual([]);
    }
  });

  it("omits raw observation fields and short ASCII in JSON but indexes allowed summaries", () => {
    const {db, m} = open();
    m.insert(memory("obs", "plain", {
      properties: {internal_info: {memory_layer: "L1", memory_kind: "observed_activity", summary: "允许摘要", raw: "隐私"}},
      info: {title: "可查标题", history: "绝密", extra: "qx"}
    }));
    expect(m.searchPatternIds(["摘要"], l1)).toHaveLength(1);
    expect(m.searchPatternIds(["标题"], l1)).toHaveLength(1);
    expect(m.searchPatternIds(["绝密", "隐私", "qx"], l1)).toEqual([]);
    expect(db.prepare("SELECT rowid FROM recall_grams_v1 WHERE recall_grams_v1 MATCH ?").all("绝密 OR 隐私 OR qx")).toEqual([]);
  });

  it("keeps text-only and dual-vector FTS rows once, with exact project, tags, exclusion and date semantics", () => {
    const {db, repos, m} = open();
    for (const id of ["empty", "one", "two"]) {
      m.insert(memory(id, "release 版本", {
        info: {project_id: id === "empty" ? "  " : id, tags: ["Beta"]}, tags: ["Alpha"],
        properties: {internal_info: {memory_layer: "L1", memory_kind: "work_memory"}, tags: ["Gamma"]}
      }));
    }
    for (const field of ["vec_summary", "vec_action"] as const) {
      repos.vectors.upsert("two", {vectorField: field, vector: [1, 0]}, at);
    }
    expect(db.prepare("SELECT * FROM recall_vectors_v1").all()).toHaveLength(2);
    const filters: MemoryFilter[] = [{}, {workMemoryProjectId: null}, {workMemoryProjectId: "one"},
      {tags: ["Alpha", "gamma", " beta "]}, {tags: ["missing"]}, {excludedIds: ["two"]}, {createdAtLt: at}];
    for (const filter of filters) {
      const scope = {...filter, ...l1};
      const actual = m.searchFtsIds('"release"', scope, 10, true);
      expect(actual).toEqual(m.searchFtsIds('"release"', scope, 10, true, false));
      expect(m.searchPatternIds(["版本"], scope, 10)).toEqual(m.searchPatternIds(["版本"], scope, 10, false, false));
    }
    expect(m.searchFtsIds("release", l1)).toHaveLength(3);
    expect(m.searchFtsIds("release", {...l1, workMemoryProjectId: null}).map(hit => hit.id)).toEqual(["empty"]);
    expect(m.searchFtsIds("release", {...l1, tags: ["beta", "gamma"]})).toHaveLength(3);
    expect(() => m.searchFtsIds('"', l1, 10, true)).toThrow();
    expect(m.searchFtsIds('"', l1)).toEqual([]);
  });
});

describe("live index upgrade", () => {
  function lockedFirstInstall(withMemory = false) {
    const path = temporaryDatabase();
    const writer = new Database(path);
    cleanup.push(() => writer.close());
    writer.pragma("journal_mode = WAL");
    migrate(writer);
    if (withMemory) new Repositories(writer).memories.insert(memory("a"));
    writer.exec("BEGIN IMMEDIATE");
    const {db} = new MemoryDb({path, skipMigrations: true});
    cleanup.push(() => { if (db.open) db.close(); });
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    vi.useFakeTimers();
    return {writer, db, controller};
  }

  it("retries a locked first install on the same connection and serves canonical reads until publication", () => {
    const {writer, db, controller} = lockedFirstInstall(true);
    const m = new Repositories(db).memories;
    const search = (term: string) => m.searchPatternIds([term], l1, 10).map(hit => hit.id);
    expect(recallIndexReady(db)).toBe(false);
    expect(search("检索")).toEqual(["a"]);
    db.pragma("busy_timeout = 137");
    let busy = false;
    startRecallIndexMaintenance(db, controller.signal, () => busy);
    startRecallIndexMaintenance(db, controller.signal, () => busy);
    vi.advanceTimersByTime(1500);
    expect(db.pragma("busy_timeout", {simple: true})).toBe(137);
    expect(vi.getTimerCount()).toBe(1);
    writer.exec("UPDATE memories SET memory_value='并发修改' WHERE id='a'; COMMIT");
    busy = true;
    vi.advanceTimersByTime(1000);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_index_state'").get()).toBeUndefined();
    expect(search("并发")).toEqual(["a"]);
    busy = false;
    vi.advanceTimersByTime(2000);
    expect(recallIndexReady(db)).toBe(true);
    expect(db.pragma("busy_timeout", {simple: true})).toBe(137);
    expect(db.prepare("SELECT rowid FROM recall_grams_v1 WHERE recall_grams_v1 MATCH '并发'").all()).toHaveLength(1);
    expect(search("并发")).toEqual(["a"]);
    expect(search("检索")).toEqual([]);
  });

  it("cancels a pending install on shutdown and can resume on an empty database", () => {
    const {writer, db, controller} = lockedFirstInstall();
    startRecallIndexMaintenance(db, controller.signal, () => false);
    controller.abort();
    writer.exec("ROLLBACK");
    vi.advanceTimersByTime(5000);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_index_state'").get()).toBeUndefined();
    const next = new AbortController();
    cleanup.push(() => next.abort());
    startRecallIndexMaintenance(db, next.signal, () => false);
    vi.advanceTimersByTime(1000);
    expect(recallIndexReady(db)).toBe(true);
  });

  it("stops retrying if a lock clears but the schema is incompatible", () => {
    const {writer, db, controller} = lockedFirstInstall(true);
    startRecallIndexMaintenance(db, controller.signal, () => false);
    writer.exec("CREATE TABLE recall_meta_v1 (id TEXT PRIMARY KEY); COMMIT");
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(recallIndexReady(db)).toBe(false);
    expect(db.pragma("busy_timeout", {simple: true})).toBe(5000);
    expect(new Repositories(db).memories.searchPatternIds(["检索"], l1)).toHaveLength(1);
  });

  it("does not retry on read-only or closed connections", () => {
    const {writer, db, controller} = lockedFirstInstall();
    const reader = new MemoryDb({path: db.name, readonly: true});
    cleanup.push(() => reader.close());
    startRecallIndexMaintenance(reader.db, controller.signal, () => false);
    expect(vi.getTimerCount()).toBe(0);
    startRecallIndexMaintenance(db, controller.signal, () => false);
    db.close();
    writer.exec("ROLLBACK");
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(writer.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_index_state'").get()).toBeUndefined();
  });

  it("continues by stable ID after restart and replays changes behind the cursor before publishing", () => {
    const path = temporaryDatabase();
    const {db, m, repos} = open(path);
    for (let i = 0; i < 68; ++i) m.insert(memory("m" + String(i).padStart(2, "0")));
    resetRecallIndex(db);
    const old = new CandidateReads(repos);
    expect(old.useIndex).toBe(false);
    expect(buildRecallIndexBatch(db)).toBe(false);
    const mark = db.prepare("SELECT cursor FROM recall_index_state").pluck().get();
    expect(mark).toMatch(/^m[0-3]\d$/);
    expect(m.searchPatternIds(["检索"], l1, 100)).toHaveLength(68);
    db.close();
    const next = open(path);
    expect(next.db.prepare("SELECT cursor FROM recall_index_state").pluck().get()).toBe(mark);
    next.m.insert(memory("earlier", "补充"));
    next.m.updateMaintenance({...next.m.get("m01")!, memoryValue: "编辑"});
    next.db.exec("UPDATE memories SET memory_value='变更' WHERE id='m02'; DELETE FROM memories WHERE id='m03'");
    next.m.softDelete("m04");
    drain(next.db);
    expect(recallIndexReady(next.db)).toBe(true);
    expect(old.useIndex).toBe(false);
    expect(next.m.searchPatternIds(["检索"], l1, 100)).toHaveLength(64);
    expect(next.m.searchPatternIds(["编辑", "补充", "变更"], l1)).toHaveLength(3);
    expect(next.db.prepare("SELECT 1 FROM recall_meta_v1 WHERE id IN ('m03','m04')").get()).toBeUndefined();
    installRecallIndex(next.db);
    expect(buildRecallIndexBatch(next.db)).toBe(true);
    next.repos.clearAllMemoryData();
    expect(next.db.prepare("SELECT count(*) FROM recall_grams_v1").pluck().get()).toBe(0);
    expect(recallIndexReady(next.db)).toBe(true);
  });

  it("rejects a stale batch even when a second writer did not bump the memory version", () => {
    const path = temporaryDatabase();
    const {m, db} = open(path);
    m.insert(memory("a"));
    const next = open(path);
    resetRecallIndex(db);
    // Force a second connection to commit after tokenization and before
    // BEGIN IMMEDIATE, as can happen with an import from an older client.
    const begin = db.transaction.bind(db);
    const conflict = vi.spyOn(db, "transaction").mockImplementationOnce(fn => {
      const write = begin(fn);
      next.db.exec("UPDATE memories SET memory_value='并发修改' WHERE id='a'");
      return write;
    });
    expect(buildRecallIndexBatch(db)).toBe(false);
    conflict.mockRestore();
    expect(db.prepare("SELECT cursor FROM recall_index_state").pluck().get()).toBeNull();
    drain(db);
    expect(m.searchPatternIds(["记忆"], l1)).toEqual([]);
    expect(m.searchPatternIds(["并发"], l1)).toHaveLength(1);
  });

  it("rolls back the derived write only and serves canonical reads until recovery", () => {
    const {m, db} = open();
    db.exec(`CREATE TRIGGER fail_posting BEFORE INSERT ON recall_meta_v1 BEGIN SELECT RAISE(ABORT,'failed'); END`);
    m.insert(memory("kept"));
    expect(recallIndexReady(db)).toBe(false);
    expect(m.searchPatternIds(["记忆"], l1)).toHaveLength(1);
    expect(() => buildRecallIndexBatch(db)).toThrow("failed");
    expect(db.prepare("SELECT id FROM recall_pending_v1").pluck().get()).toBe("kept");
    db.exec("DROP TRIGGER fail_posting");
    drain(db);
    expect(recallIndexReady(db)).toBe(true);
    db.exec("DROP TABLE recall_grams_v1");
    expect(m.searchPatternIds(["记忆"], l1)).toHaveLength(1);
    expect(recallIndexReady(db)).toBe(false);
    drain(db);
    expect(m.searchPatternIds(["记忆"], l1)).toHaveLength(1);
    expect(recallIndexReady(db)).toBe(true);
  });

  it("yields to foreground work, stops on shutdown and restores the busy timeout", () => {
    const {db, m} = open();
    m.insert(memory("a"));
    resetRecallIndex(db);
    vi.useFakeTimers();
    const controller = new AbortController();
    let busy = true;
    startRecallIndexMaintenance(db, controller.signal, () => busy);
    vi.advanceTimersByTime(1000);
    expect(db.prepare("SELECT cursor FROM recall_index_state").pluck().get()).toBeNull();
    busy = false;
    vi.advanceTimersByTime(1000);
    expect(recallIndexReady(db)).toBe(true);
    expect(db.pragma("busy_timeout", {simple: true})).toBe(5000);
    controller.abort();
    resetRecallIndex(db);
    vi.advanceTimersByTime(10000);
    expect(recallIndexReady(db)).toBe(false);
  });
});

describe("vector reads and request lifetime", () => {
  it("applies compatibility before windowing and invalidates cached pages on vector-only writes", () => {
    const {repos, m, db} = open();
    const windows = new RecallVectorWindows();
    const read = (tags?: string[]) => m.searchVectorIds([1, 0], "vec_summary", l1, 10, {windows, identity, anyOfTags: tags});
    const put = (id: string, vector: number[], embeddingModel = identity.model) => {
      repos.vectors.upsert(id, {vectorField: "vec_summary", vector, embeddingProvider: identity.provider, embeddingModel}, at);
    };
    for (const id of ["a", "b", "c", "d"]) m.insert(memory(id, id, {tags: [id]}));
    put("a", [1, 0]);
    put("b", [0, 1]);
    put("c", [1, 1], "wrong");
    put("d", [1, 0, 0]);
    const spy = vi.spyOn(db, "prepare");
    const queries = () => spy.mock.calls.filter(([sql]) => sql.includes("FROM recall_vectors_v1 v CROSS JOIN"));
    expect(read().map(h => h.id)).toEqual(["a", "b"]);
    expect(m.searchVectorIds([0, 1], "vec_summary", l1, 10, {windows, identity}).map(h => h.id)).toEqual(["b", "a"]);
    expect(queries()).toHaveLength(1);
    expect(read(["b", "c"]).map(h => h.id)).toEqual(["b"]);
    expect(queries()).toHaveLength(2);
    put("c", [1, 1]);
    expect(read().map(h => h.id)).toEqual(["a", "c", "b"]);
    repos.vectors.delete("b", "vec_summary");
    expect(read().map(h => h.id)).toEqual(["a", "c"]);
    expect(m.searchVectorIds([], "vec_summary", l1)).toEqual([]);
    expect(m.searchVectorIds([1, 0], "vec_summary", l1, 0)).toEqual([]);
    expect(m.searchVectorIds([1, 0], "vec_summary", {...l1, createdAtLt: at})).toEqual([]);
    expect(repos.vectors.getMany(["a", "d"]).get("d")?.[0]?.vector).toEqual([1, 0, 0]);
  });

  it("preserves the look-ahead row and resets after an exclusion is withdrawn", () => {
    const {db, m, repos} = open();
    // Metadata alone is enough here. Observe exactly what is handed to KNN.
    const insert = db.prepare(`INSERT INTO recall_meta_v1(id,memory_layer,status,updated_at,created_at,tags_json,
      info_json,properties_json,version) VALUES(?,'L1','activated',?,?,'[]','{}','{}',1)`);
    const vector = db.prepare(`INSERT INTO recall_vectors_v1(id,memory_id,vector_field,embedding_dim,updated_at)
      VALUES(?,?,'vec_summary',2,?)`);
    db.transaction(() => {
      for (let i=1; i<=2004; i++) {
        insert.run(String(i), at, at);
        vector.run(i, String(i), at);
      }
    })();
    vi.spyOn(repos.vectors, "search").mockReturnValue([]);
    const windows = new RecallVectorWindows();
    const read = (excludedIds: string[]) => {
      let page: {ids: string[]; more: boolean} | undefined;
      m.searchVectorIds([1, 0], "vec_summary", {...l1, excludedIds}, 20, {
        windows, onWindow: (ids, more) => {page = {ids, more};}
      });
      return page!;
    };
    expect(read([]).ids.at(-1)).toBe("5");
    const next = read(["2004"]);
    expect(next.more).toBe(true);
    expect(next.ids.at(-1)).toBe("4");
    expect(read(["2004", "3", "8", "7"]).ids.at(-1)).toBe("1");
    expect(read(["2004", "3", "8", "7"]).more).toBe(false);
    expect(read([]).ids[0]).toBe("2004");
    expect(read(["9"]).ids).not.toContain("9");
  });

  it("uses scalar cosine for distinct scores and retries the original KNN for ties, missing entries and errors", () => {
    const {db, repos, m} = open();
    const query = [1, ...Array<number>(383).fill(0)];
    const other = [0, 1, ...Array<number>(382).fill(0)];
    for (const id of ["a", "b", "c"]) {
      m.insert(memory(id));
      repos.vectors.upsert(id, {vectorField: "vec_summary", vector: id === "a" ? query : other}, at);
    }
    const candidates = ["a", "b", "c"].map((memoryId, index) => ({memoryId, id: index + 1, embeddingDim: 384}));
    const original = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare");
    const knnCalls = () => spy.mock.calls.filter(([sql]) => sql.includes("embedding MATCH"));
    expect(repos.vectors.search(query, candidates.slice(0, 2), 1)[0]?.id).toBe("a");
    expect(knnCalls()).toHaveLength(1);
    spy.mockClear();
    // Only the inexpensive cost hint needs a large projection.
    db.exec(`WITH RECURSIVE seq(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM seq WHERE i < 8291)
      INSERT INTO recall_vectors_v1(id,memory_id,embedding_dim,vector_field,updated_at)
      SELECT i, 'aux'||i, 384, 'vec_summary','' FROM seq`);
    expect(repos.vectors.search(query, candidates.slice(0, 2), 1)).toEqual([{id: "a", score: 1}]);
    expect(knnCalls()).toHaveLength(0);
    const expected = original(`SELECT rowid FROM memory_vec_384 WHERE embedding MATCH ? AND k=2
      AND rowid IN (1,2,3) ORDER BY distance`).pluck().all(vectorToBuffer(query)) as number[];
    expect(repos.vectors.search(query, candidates, 2).map(hit => hit.id)).toEqual(expected.map(n => candidates[n-1]!.memoryId));
    expect(knnCalls()).toHaveLength(1);
    db.exec("DELETE FROM memory_vec_384 WHERE rowid=3");
    expect(repos.vectors.search(query, candidates, 1)[0]?.id).toBe("a");
    expect(knnCalls()).toHaveLength(2);
    db.function("vec_distance_cosine", (_left, _right) => { throw new Error("scalar unavailable"); });
    expect(repos.vectors.search(query, candidates.slice(0, 2), 1)[0]?.id).toBe("a");
    expect(knnCalls()).toHaveLength(3);
  });

  it("reuses rows and processing only for the same request and database revision", () => {
    const path = temporaryDatabase();
    const {repos, m} = open(path);
    const other = open(path);
    m.insert(memory("a"));
    m.insert(memory("b"));
    const reads = new CandidateReads(repos);
    const batch = vi.spyOn(m, "getMany");
    const processing = vi.spyOn(repos.processing, "getMany");
    expect(reads.read(["a", "b"])).toHaveLength(2);
    expect(reads.read(["b", "a"]).map(x => x.id)).toEqual(["b", "a"]);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(processing).toHaveBeenCalledTimes(1);
    other.m.updateMaintenance({...other.m.get("a")!, memoryValue: "changed"});
    expect(reads.read(["a"])[0]?.memoryValue).toBe("changed");
    m.softDelete("a");
    expect(reads.read(["a"])).toEqual([]);
    expect(new CandidateReads(repos).read(["b"])).toHaveLength(1);
    expect(batch).toHaveBeenCalledTimes(4);
  });
});
