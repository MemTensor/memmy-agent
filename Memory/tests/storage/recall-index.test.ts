import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileRetrievalQuery } from "../../src/algorithm/plugin-algorithms.js";
import { CandidateReads } from "../../src/service/retrieval/candidate-reads.js";
import { IndexedCandidatePool } from "../../src/service/retrieval/indexed-candidate-pool.js";
import { retryFtsRepairs } from "../../src/storage/fts-maintenance.js";
import { MemoryDb } from "../../src/storage/db.js";
import {
  bigramMatch, buildRecallIndexBatch, installRecallIndex, recallIndexReady, recallMetadataReady,
  resetRecallIndex, startRecallIndexMaintenance
} from "../../src/storage/recall-index.js";
import { RecallVectorWindows } from "../../src/storage/recall-vector-window.js";
import { chooseVectorRoute, dropRouting, l1TagRoutingThreshold, tagConditions } from "../../src/storage/recall-routing.js";
import { RecallValueCache, recallValues } from "../../src/storage/recall-values.js";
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
  for (let i = 0; i < 500; ++i) {
    retryFtsRepairs(db, 32);
    if (buildRecallIndexBatch(db) && !db.prepare("SELECT 1 FROM fts_repair_queue").get()) return;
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
  it("intersects all runs of an identifier and unions independent terms on both routes", () => {
    const {m, db} = open();
    const number = "AB-20261030-419";
    expect(bigramMatch([number, "订单"], "recall_grams_v2")).toBe(
      '("ab" AND "20" AND "02" AND "26" AND "61" AND "10" AND "03" AND "30" AND "41" AND "19") OR ("订单")'
    );
    const compiled = compileRetrievalQuery("请查订单 AB-20261030-419 的订单金额、发票抬头、付款日期、退款状态和银行流水");
    expect(compiled.structuralFragments).toEqual([number]);
    m.insert(memory("a", "plain", {info: {order: {value: number.toLowerCase()}}}));
    m.insert(memory("b", "仅订单"));
    m.insert(memory("c", "青松FFCD00"));
    m.insert(memory("d", "only 419"));
    // All pairs exist, but the complete number is split across values.
    m.insert(memory("e", "plain", {info: {order: ["AB-20261030-", "419"]}}));
    m.insert(memory("f", "AB/20261030/419"));
    const sql = vi.spyOn(db, "prepare");
    const usesGrams = () => sql.mock.calls.some(([s]) => s.includes("recall_grams_v3 MATCH"));
    expect(m.searchPatternIds(compiled.patternTerms, l1).map(hit => hit.id)).toEqual(["b", "a"]);
    expect(usesGrams()).toBe(true);
    sql.mockClear();
    expect(m.searchStructuralIds(compiled.structuralFragments, l1, 1)).toEqual([{id: "a", channel: "structural", score: 1}]);
    expect(usesGrams()).toBe(true);
    expect(m.searchStructuralIds([number, "青松ffcd00"], l1)).toEqual([
      {id: "c", channel: "structural", score: 1}, {id: "a", channel: "structural", score: 0.5}
    ]);
    expect(m.searchStructuralIds(["419"], l1).map(hit => hit.id)).toEqual(["f", "e", "d", "a"]);
    for (const extra of ["单", "A", "x".repeat(129)]) {
      sql.mockClear();
      const hits = m.searchPatternIds([number, extra], l1);
      expect(usesGrams()).toBe(false);
      expect(hits).toEqual(m.searchPatternIds([number, extra], l1, 20, false, false));
    }
  });

  it("encodes overlapping separator triples and boundary pairs without joining scalar values", () => {
    const {m, db} = open();
    const terms = ["1.3.1", "P-1", "A:2", "3/4", "C++", "第3章", "#5", "a b", "a_b", "A%Z", "💾2"];
    expect(bigramMatch(["1.3.1"])).toBe('("x31z2e" AND "x2ez33" AND "t12e3" AND "x33z2e" AND "x2ez31" AND "t32e1")');
    expect(bigramMatch(["1.3.1"], "recall_grams_v2")).toBeUndefined();
    expect(bigramMatch(["1.3.1", "1"])).toBeUndefined();
    expect(bigramMatch(["a\0b"])).toBeUndefined();
    expect(bigramMatch(Array.from({length: 10}, (_, i) => Array.from({length: 60},
      (_, j) => i + String.fromCharCode(0x5000 + j)).join("")))).toBeUndefined();
    m.insert(memory("a", "v1.3.1-beta AP-123 A:2 3/4 C++ 第3章 #5 a b a_b A%Z 💾2"));
    m.insert(memory("b", "x", {memoryKey: "P-", info: {refs: ["1", "1.3", "3.1"]}}));
    m.insert(memory("c", "a%b aZb"));
    for (const term of terms) {
      expect(bigramMatch([term]), term).toBeDefined();
      const structural = m.searchStructuralIds([term], l1);
      expect(structural, term).toEqual(m.searchStructuralIds([term], l1, 20, false));
      expect(structural.map(h => h.id), term).toEqual(["a"]);
      expect(m.searchPatternIds([term], l1)).toEqual(m.searchPatternIds([term], l1, 20, false, false));
    }
    expect(db.prepare("SELECT rowid FROM recall_grams_v3 WHERE recall_grams_v3 MATCH ?")
      .pluck().all(bigramMatch(["P-1"]))).toEqual([1]);
  });

  it("rejects impossible raw JSON, decodes escapes and number changes and reuses only identical inputs", () => {
    const {m, db} = open();
    for (const id of ["a", "b", "c", "d"]) m.insert(memory(id, "plain"));
    const set = db.prepare("UPDATE memories SET info_json=? WHERE id=?");
    set.run('{"code":"P\\u002d1","path":"b\\/23"}', "a");
    set.run('{"code":["P-1x","1.3","3.1"],"number":0.0000001}', "b");
    set.run('{"code":"1.3.1","turn_id":"Z-888"}', "c");
    set.run('{"turn_id":"1.3.1"}', "d");
    drain(db);
    const values = new RecallValueCache();
    const read = () => m.searchStructuralIds(["1.3.1"], l1, 10, true, undefined, values).map(h => h.id);
    expect(read()).toEqual(["c"]);
    expect(values.rejected).toBe(1);
    expect(values.parsed).toBe(1);
    expect(m.searchPatternIds(["1.3.1"], l1, 10, false, true, undefined, values).map(h => h.id)).toEqual(["c"]);
    expect(values.parsed).toBe(1);
    for (const indexed of [true, false]) {
      for (const [term, ids] of [["P-1", ["b", "a"]], ["b/23", ["a"]], ["1e-7", ["b"]], ["Z-888", []]] as const) {
        expect(m.searchStructuralIds([term], l1, 10, indexed).map(h => h.id), term).toEqual(ids);
      }
    }
    set.run('{"turn_id":"1.3.1"}', "c");
    expect(read()).toEqual([]);
    expect(values.parsed).toBe(1);
    drain(db);
    expect(m.searchStructuralIds(["1.3.1"], l1, 10, false, undefined, values)).toEqual([]);
    expect(values.parsed).toBeGreaterThan(1);
  });

  it("keeps literal punctuation, long numeric values and short ASCII scope intact", () => {
    const {m, db} = open();
    m.insert(memory("a", "plain", {tags: ["xy"], info: {code: "qx", reference: "AB%_\\42", confirmed: true}}));
    m.insert(memory("b", "ABxy\\42"));
    db.prepare("UPDATE memories SET info_json=? WHERE id='b'").run('{"numbers":[null,12345678901234567890123456]}');
    const check = () => {
      expect(m.searchPatternIds(["xy"], l1).map(hit => hit.id)).toEqual(["b", "a"]);
      expect(m.searchStructuralIds(["xy"], l1).map(hit => hit.id)).toEqual(["b"]);
      expect(m.searchPatternIds(["qx"], l1)).toEqual([]);
      expect(m.searchPatternIds(["AB%_\\42"], l1).map(hit => hit.id)).toEqual(["a"]);
      expect(m.searchStructuralIds(["true"], l1).map(hit => hit.id)).toEqual(["a"]);
      expect(m.searchStructuralIds(["12345678901234567890123456"], l1).map(hit => hit.id)).toEqual(["b"]);
      expect(m.searchStructuralIds(["12345678901234568000000000"], l1)).toEqual([]);
    };
    expect(recallIndexReady(db)).toBe(false);
    expect(m.searchPatternIds(["xy"], l1).map(hit => hit.id)).toEqual(["a"]);
    drain(db);
    check();
  });

  it("shares path-scoped JSON visibility between indexing, verification, fallback and mixed layers", () => {
    const {db, m} = open();
    const tags = ["trace", "compact", "derived", "work_memory", "业务标签"];
    const info = {tags, turn_id: "隐编号", project_id: "隐项目", "字段名": null,
      order: {value: "值-B123", source: "源-C123", status: "态-D123", newField: [{numbers: [321456]}]}};
    m.insert(memory("a", "正文", {tags, info, properties: {tags, info, internal_info: {
      memory_layer: "L1", memory_kind: "trace", source_raw_turn_id: "隐来源", error_signatures: ["顶层错误"],
      span: {source_trace_id: "隐关联", span_goal: "分段内容", reward: "隐奖励"},
      trace: {tags, key: "隐键值", agent_thinking: "隐推理", signature: "隐签名", value: "隐评分",
        reflection: "隐反思", vec_action: ["隐向量"], error_signatures: ["追踪报错"],
        userText: "用户原文", agentText: "回答原文", tool_calls: [
          {id: "隐标识", status: "隐状态", startedAt: "隐时间", thinkingBefore: "隐思考",
            input: {deep: ["隐输入"]}, output: [{text: "隐输出"}], name: "工具名称",
            errorCode: "ERROR-504", error: "错误描述"}, {thinking_before: "隐历史"}
        ]}
    }}}));
    const check = () => {
      for (const term of ["值-B123", "源-C123", "态-D123", "321456", "业务标签", "顶层错误", "追踪报错",
        "分段内容", "用户原文", "回答原文", "工具名称", "ERROR-504", "错误描述"]) {
        expect(m.searchPatternIds([term], l1), term).toHaveLength(1);
        expect(m.searchStructuralIds([term], l1), term).toHaveLength(1);
      }
      for (const term of ["隐", "字段名", "memory_layer", "compact", "trace", "derived", "work_memory", "隐输出"]) {
        expect(m.searchPatternIds([term], l1), term).toEqual([]);
        expect(m.searchStructuralIds([term], {memoryLayer: ["L1", "L2"]}), term).toEqual([]);
        expect(m.searchPatternIds([term]), term).toEqual([]);
      }
      // Tags continue to participate in eligibility filters.
      expect(m.searchPatternIds(["正文"], {...l1, tags: ["trace"]})).toHaveLength(1);
    };
    check();
    expect(db.prepare("SELECT rowid FROM recall_grams_v3 WHERE recall_grams_v3 MATCH ?")
      .all("隐输 OR 隐编 OR 隐签 OR 字段 OR 隐推 OR 隐反 OR 隐评 OR 隐历 OR 隐思")).toEqual([]);
    db.exec("DROP TABLE recall_grams_v3");
    check();
    drain(db);
    check();
  });

  it("fails closed on unreadable properties and excludes malformed observation fields", () => {
    expect(recallValues('{"title":"private"}', "{", '["secret"]')).toEqual({tags: [], info: [], properties: []});
    const {m, db} = open();
    m.insert(memory("obs", "plain", {
      tags: ["隐标签"], info: {title: "OK-774", history: "隐历史"},
      properties: {info: {summary: "隐副本"}, internal_info: {
        memory_layer: "L1", memory_kind: "observed_activity", summary: "OK-775",
        title: {raw: "隐嵌套"}, external_evidence: {source_content: "隐正文"}
      }}
    }));
    for (const enabled of [true, false]) {
      expect(m.searchPatternIds(["隐"], l1, 20, false, enabled)).toEqual([]);
      expect(m.searchStructuralIds(["OK-774"], l1, 20, enabled)).toHaveLength(1);
      expect(m.searchStructuralIds(["OK-775"], l1, 20, enabled)).toHaveLength(1);
    }
    expect(db.prepare("SELECT rowid FROM recall_grams_v3 WHERE recall_grams_v3 MATCH ?")
      .all("隐标 OR 隐历 OR 隐副 OR 隐嵌 OR 隐正")).toEqual([]);
  });

  it("excludes legacy provenance and mirrored reward fields only at their storage paths", () => {
    const info = {value: 0.99532, priority: 0.66328, r_human: 0.4321, native_origin_v1: {profileId: "private"},
      tenantId: "tenant", source_feedback_ids: ["feedback"], order: {value: 542, priority: "urgent"}};
    const properties = {info, internal_info: {legacy_import: {source_path: "secret"},
      trace: {reward_reason: "reason", r_human: 0.4321, error_signatures: ["ERROR-013"]}}};
    expect(recallValues(JSON.stringify(info), JSON.stringify(properties), "[]")).toEqual({
      info: ["542", "urgent"], properties: ["542", "urgent", "ERROR-013"], tags: []
    });
  });

  it("never puts pending History bodies in postings and switches to the processed text on update", () => {
    const {m, db} = open();
    const observed = memory("screen", "屏幕原始内容-702", {
      properties: {internal_info: {memory_layer: "L1", memory_kind: "observed_activity",
        observation_memory: {schema_version: 1, status: "pending"},
        external_evidence: {source: "computer_history", source_content: "屏幕原始内容-702"}}}
    });
    m.insert(observed);
    const raw = () => db.prepare("SELECT rowid FROM recall_grams_v3 WHERE recall_grams_v3 MATCH '屏幕'").all();
    expect(raw()).toEqual([]);
    for (const enabled of [true, false]) {
      expect(m.searchPatternIds(["屏幕"], l1, 20, false, enabled)).toEqual([]);
      expect(m.searchStructuralIds(["屏幕原始内容-702"], l1, 20, enabled)).toEqual([]);
    }
    m.update({...observed, memoryValue: "提炼内容-705", properties: {internal_info: {
      ...observed.properties.internal_info, observation_memory: {schema_version: 1, status: "processed"}
    }}});
    expect(m.searchStructuralIds(["提炼内容-705"], l1)).toHaveLength(1);
    expect(m.searchStructuralIds(["屏幕原始内容-702"], l1)).toEqual([]);
    expect(raw()).toEqual([]);
  });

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
    expect(statements.mock.calls.some(([sql]) => sql.includes("recall_grams_v3 MATCH"))).toBe(true);
    statements.mockClear();
    search(["记忆", "只"]);
    expect(statements.mock.calls.some(([sql]) => sql.includes("recall_grams_v3 MATCH"))).toBe(false);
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
    expect(db.prepare("SELECT rowid FROM recall_grams_v3 WHERE recall_grams_v3 MATCH ?").all("绝密 OR 隐私 OR qx")).toEqual([]);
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
  function legacyDatabase(path: string) {
    const {db, m, repos} = open(path);
    for (let n = 0; n < 70; n++) {
      m.insert(memory("m" + String(n).padStart(2, "0"), "旧版", {
        info: {order: "FOO-" + (3000 + n), project_id: "隐项目"}
      }));
    }
    repos.vectors.upsert("m00", {vectorField: "vec_summary", vector: [1, 0]}, at);
    // Reproduce v1's postings: CJK includes raw JSON, ASCII omits JSON.
    db.exec(`DROP TRIGGER recall_v3_insert;
      DROP TRIGGER recall_v3_update;
      DROP TRIGGER recall_v3_delete;
      DROP TABLE recall_grams_pending_v3;
      DROP TABLE recall_grams_v3;
      DROP TABLE recall_stats_v3;
      ${dropRouting}
      DELETE FROM recall_index_state WHERE target IN (3,4);
      CREATE VIRTUAL TABLE recall_grams_v1 USING fts5(
        terms, content='', contentless_delete=1, detail=none, tokenize='ascii'
      );
      INSERT INTO recall_grams_v1(rowid,terms) SELECT docid,'旧版 隐项 项目' FROM recall_meta_v1;
      CREATE TRIGGER protect_meta_delete BEFORE DELETE ON recall_meta_v1 WHEN OLD.id='m00'
        BEGIN SELECT RAISE(ABORT, 'metadata reset'); END;
      CREATE TRIGGER protect_meta_insert BEFORE INSERT ON recall_meta_v1 WHEN NEW.id='m00'
        BEGIN SELECT RAISE(ABORT, 'metadata rebuilt'); END;
      CREATE TRIGGER protect_vectors BEFORE DELETE ON recall_vectors_v1
        BEGIN SELECT RAISE(ABORT, 'vectors reset'); END;`);
    db.close();
  }

  it("upgrades v2 postings and both routing tables together, then retires the previous generation off the read path", () => {
    const path = temporaryDatabase();
    const first = open(path);
    for (let i=0; i<50; i++) first.m.insert(memory("m"+i, "AB-123 1.3.1", {tags: ["RELEASE"]}));
    first.repos.vectors.upsert("m0", {vectorField: "vec_summary", vector: [1, 0]}, at);
    first.db.exec(`DROP TRIGGER recall_v3_insert; DROP TRIGGER recall_v3_update; DROP TRIGGER recall_v3_delete;
      DROP TABLE recall_grams_pending_v3; DROP TABLE recall_grams_v3; DROP TABLE recall_stats_v3;
      ${dropRouting}
      DELETE FROM recall_index_state WHERE target IN (3,4);
      CREATE VIRTUAL TABLE recall_grams_v2 USING fts5(terms,content='',contentless_delete=1,detail=none,tokenize='ascii');
      INSERT INTO recall_grams_v2(rowid,terms) SELECT docid,'ab 12 23' FROM recall_meta_v1;
      CREATE TABLE recall_grams_pending_v2(docid INTEGER PRIMARY KEY);
      CREATE TRIGGER recall_v2_insert AFTER INSERT ON recall_meta_v1 BEGIN
        INSERT OR IGNORE INTO recall_grams_pending_v2 VALUES (NEW.docid); END;
      CREATE TRIGGER recall_v2_delete AFTER DELETE ON recall_meta_v1 BEGIN
        INSERT OR IGNORE INTO recall_grams_pending_v2 VALUES (OLD.docid); END;
      CREATE TRIGGER recall_v2_update AFTER UPDATE ON recall_meta_v1 BEGIN
        INSERT OR IGNORE INTO recall_grams_pending_v2 VALUES (NEW.docid); END;
      INSERT INTO recall_index_state(target,readable,phase) VALUES(2,2,'ready');`);
    first.db.close();
    const {db, m, repos} = open(path);
    const pinned = new CandidateReads(repos);
    expect(pinned.grams).toBe("recall_grams_v2");
    expect(pinned.useRouting).toBe(false);
    expect(buildRecallIndexBatch(db)).toBe(false);
    expect(db.prepare("SELECT DISTINCT cursor FROM recall_index_state WHERE target IN (3,4)").all()).toHaveLength(1);
    expect(m.searchPatternIds(["1.3.1"], l1, 100)).toHaveLength(50);
    expect(m.searchStructuralIds(["AB-123"], l1, 100)).toHaveLength(50);
    m.updateMaintenance({...m.get("m0")!, tags:["new"], memoryValue:"1.4.0"});
    m.softDelete("m1");
    expect(m.searchPatternIds(["AB-123"], l1, 100)).toHaveLength(48);
    drain(db);
    expect(new CandidateReads(repos).useRouting).toBe(true);
    expect(db.prepare("SELECT l1_count FROM recall_stats_v3").pluck().get()).toBe(49);
    expect(m.searchVectorIds([1,0],"vec_summary",{...l1,tags:["new"]})).toHaveLength(1);
    expect(m.searchStructuralIds(["1.3.1"], l1, 100)).toHaveLength(48);
    expect(new CandidateReads(repos).grams).toBe("recall_grams_v3");
    vi.useFakeTimers();
    const controller = new AbortController();
    startRecallIndexMaintenance(db, controller.signal, () => false);
    vi.advanceTimersByTime(1500);
    controller.abort();
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_grams_v2'").get()).toBeUndefined();
    expect(m.searchStructuralIds(["AB-123"], l1, 100, true, pinned.grams)).toHaveLength(48);
  });

  it("upgrades only postings, pins the old route across cutover and resumes after concurrent edits", () => {
    const path = temporaryDatabase();
    legacyDatabase(path);
    const first = open(path);
    const {db, m} = first;
    const cursor = "SELECT cursor FROM recall_index_state WHERE target=3";
    const pinned = new CandidateReads(first.repos);
    expect(pinned.useIndex).toBe(true);
    expect(pinned.grams).toBe("recall_grams_v1");
    expect(recallIndexReady(db)).toBe(false);
    expect(db.prepare(cursor).pluck().get()).toBeNull();
    expect(db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(0);
    expect(buildRecallIndexBatch(db)).toBe(false);
    const progress = db.prepare(cursor).pluck().get();
    expect(progress).toMatch(/^m[0-3]\d$/);
    const spy = vi.spyOn(db, "prepare");
    expect(m.searchPatternIds(["旧版"], l1, 100)).toHaveLength(70);
    expect(spy.mock.calls.some(([sql]) => sql.includes("recall_grams_v1 MATCH"))).toBe(true);
    expect(m.searchPatternIds(["隐项目"], l1)).toEqual([]);
    spy.mockClear();
    expect(m.searchStructuralIds(["FOO-3069"], l1)).toHaveLength(1);
    expect(spy.mock.calls.some(([sql]) => sql.includes(" MATCH "))).toBe(false);
    spy.mockRestore();
    db.close();
    const next = open(path);
    expect(next.db.prepare(cursor).pluck().get()).toBe(progress);
    const writer = open(path);
    writer.m.insert(memory("earlier", "新增-739"));
    writer.m.updateMaintenance({...writer.m.get("m01")!, info: {order: "changed-219"}});
    writer.m.softDelete("m02");
    writer.db.exec(`UPDATE memories SET memory_layer='L2' WHERE id='m03';
      UPDATE memories SET info_json='{"id":"RAW-375"}' WHERE id='m04';
      DELETE FROM memories WHERE id='m05'`);
    drain(next.db);
    expect(new CandidateReads(next.repos).grams).toBe("recall_grams_v3");
    expect(pinned.grams).toBe("recall_grams_v1");
    expect(next.m.searchStructuralIds(["FOO-3001", "FOO-3002", "FOO-3003", "FOO-3004", "FOO-3005"], l1)).toEqual([]);
    expect(next.m.searchStructuralIds(["新增-739", "changed-219", "RAW-375"], l1).map(x => x.id))
      .toEqual(["m04", "m01", "earlier"]);
    expect(next.m.searchStructuralIds(["FOO-3000"], l1, 1, true, pinned.grams)).toHaveLength(1);
    expect(next.db.prepare("SELECT count(*) FROM recall_vectors_v1").pluck().get()).toBe(1);
    expect(next.db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(68);
    expect(next.db.prepare("SELECT count(*) FROM recall_grams_v1").pluck().get()).toBe(68);
    installRecallIndex(next.db);
    expect(buildRecallIndexBatch(next.db)).toBe(true);
  });

  it("replays legacy publishes after the cursor, including deletion and docid reuse", () => {
    const path = temporaryDatabase();
    legacyDatabase(path);
    const {db, m} = open(path);
    expect(buildRecallIndexBatch(db)).toBe(false);
    // An old process updates metadata and clears its own dirty marker, but
    // does not know about v3. No version bump is required for this replay.
    const legacy = new Database(path);
    cleanup.push(() => legacy.close());
    legacy.exec(`BEGIN IMMEDIATE;
      UPDATE memories SET info_json='{"order":"legacy-207"}' WHERE id='m01';
      UPDATE recall_meta_v1 SET updated_at=updated_at WHERE id='m01';
      DELETE FROM memories WHERE id IN ('m02','m03');
      DELETE FROM recall_meta_v1 WHERE id IN ('m02','m03');
      UPDATE recall_meta_v1 SET docid=3 WHERE id='m04';
      DELETE FROM recall_pending_v1;
      COMMIT`);
    expect(recallMetadataReady(db)).toBe(true);
    expect(db.prepare("SELECT count(*) FROM recall_grams_pending_v3").pluck().get()).toBe(4);
    drain(db);
    expect(m.searchStructuralIds(["legacy-207"], l1).map(hit => hit.id)).toEqual(["m01"]);
    expect(m.searchStructuralIds(["FOO-3004"], l1).map(hit => hit.id)).toEqual(["m04"]);
    expect(db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(68);
    expect(db.prepare("SELECT 1 FROM recall_grams_pending_v3").get()).toBeUndefined();
  });

  it("delays a locked v1 upgrade and recovers in the same process after foreground work ends", () => {
    const path = temporaryDatabase();
    legacyDatabase(path);
    const writer = new Database(path);
    cleanup.push(() => writer.close());
    writer.exec("BEGIN IMMEDIATE");
    const {db} = new MemoryDb({path, skipMigrations: true});
    cleanup.push(() => db.close());
    const {memories} = new Repositories(db);
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    vi.useFakeTimers();
    let busy = false;
    startRecallIndexMaintenance(db, controller.signal, () => busy);
    vi.advanceTimersByTime(1000);
    expect(memories.searchStructuralIds(["FOO-3000"], l1)).toHaveLength(1);
    expect(memories.searchPatternIds(["隐项目"], l1)).toEqual([]);
    busy = true;
    writer.exec(`UPDATE memories SET info_json='{"value":"new-775"}' WHERE id='m01'; COMMIT`);
    vi.advanceTimersByTime(1000);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_grams_v3'").get()).toBeUndefined();
    busy = false;
    vi.advanceTimersByTime(2000);
    expect(recallIndexReady(db)).toBe(true);
    expect(memories.searchStructuralIds(["new-775"], l1)).toHaveLength(1);
    expect(memories.searchStructuralIds(["FOO-3001"], l1)).toEqual([]);
    expect(db.pragma("busy_timeout", {simple: true})).toBe(5000);
  });

  it("rolls back failed pages and repairs a damaged v3 without resetting metadata, vectors or v1", () => {
    const path = temporaryDatabase();
    legacyDatabase(path);
    const {db, m} = open(path);
    db.exec(`CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF cursor ON recall_index_state
      WHEN NEW.target=3 BEGIN SELECT RAISE(ABORT, 'checkpoint failed'); END`);
    expect(() => buildRecallIndexBatch(db)).toThrow("checkpoint failed");
    expect(db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(0);
    expect(db.prepare("SELECT cursor FROM recall_index_state WHERE target=3").pluck().get()).toBeNull();
    db.exec("DROP TRIGGER fail_checkpoint");
    drain(db);
    db.exec("DROP TABLE recall_grams_v3");
    const spy = vi.spyOn(db, "prepare");
    expect(m.searchPatternIds(["旧版"], l1, 100)).toHaveLength(70);
    expect(spy.mock.calls.some(([sql]) => sql.includes("recall_grams_v1 MATCH"))).toBe(true);
    spy.mockRestore();
    expect(m.searchPatternIds(["FOO-3000"], l1)).toHaveLength(1);
    expect(recallIndexReady(db)).toBe(false);
    expect(recallMetadataReady(db)).toBe(true);
    expect(m.searchPatternIds(["隐项目"], l1)).toEqual([]);
    drain(db);
    expect(m.searchStructuralIds(["FOO-3000"], l1)).toHaveLength(1);
    db.exec("DELETE FROM recall_index_state WHERE target=3");
    installRecallIndex(db);
    expect(recallMetadataReady(db)).toBe(true);
    expect(db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(70);
    drain(db);
    expect(db.prepare("SELECT count(*) FROM recall_grams_v1").pluck().get()).toBe(70);
    expect(db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(70);
  });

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
    expect(db.prepare("SELECT rowid FROM recall_grams_v3 WHERE recall_grams_v3 MATCH '并发'").all()).toHaveLength(1);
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
    const mark = db.prepare("SELECT cursor FROM recall_index_state WHERE target=1").pluck().get();
    expect(mark).toMatch(/^m[0-3]\d$/);
    expect(m.searchPatternIds(["检索"], l1, 100)).toHaveLength(68);
    db.close();
    const next = open(path);
    expect(next.db.prepare("SELECT cursor FROM recall_index_state WHERE target=1").pluck().get()).toBe(mark);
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
    expect(next.db.prepare("SELECT count(*) FROM recall_grams_v3").pluck().get()).toBe(0);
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
    expect(db.prepare("SELECT cursor FROM recall_index_state WHERE target=1").pluck().get()).toBeNull();
    drain(db);
    expect(m.searchPatternIds(["记忆"], l1)).toEqual([]);
    expect(m.searchPatternIds(["并发"], l1)).toHaveLength(1);
  });

  it("keeps checkpoints and canonical reads intact on SQLITE_FULL, then resumes when space returns", () => {
    const {db,m} = open(temporaryDatabase());
    for (let i=0; i<70; i++) m.insert(memory("m"+i,"version 1.3.1"));
    resetRecallIndex(db);
    expect(buildRecallIndexBatch(db)).toBe(false);
    const cursor = () => db.prepare("SELECT cursor FROM recall_index_state WHERE target=1").pluck().get();
    const before = cursor();
    db.exec(`CREATE TABLE pressure(payload BLOB);
      CREATE TRIGGER full_checkpoint BEFORE UPDATE OF cursor ON recall_index_state WHEN NEW.target=1
      BEGIN INSERT INTO pressure VALUES(zeroblob(4194304)); END;`);
    const pages = Number(db.pragma("page_count", {simple:true}));
    db.pragma(`max_page_count=${pages+16}`);
    expect(() => buildRecallIndexBatch(db)).toThrow(/database or disk is full/);
    expect(cursor()).toBe(before);
    expect(recallIndexReady(db)).toBe(false);
    expect(m.searchPatternIds(["1.3.1"],l1,100)).toHaveLength(70);
    db.pragma(`max_page_count=${pages+4096}`);
    db.exec("DROP TRIGGER full_checkpoint");
    drain(db);
    expect(m.searchPatternIds(["1.3.1"],l1,100)).toHaveLength(70);
    expect(db.prepare("SELECT l1_count FROM recall_stats_v3").pluck().get()).toBe(70);
  });

  it("isolates a failed publication and keeps healthy rows indexed until recovery", () => {
    const {m, db, repos} = open();
    m.insert(memory("healthy", "正常内容"));
    db.exec(`CREATE TRIGGER fail_posting BEFORE INSERT ON recall_meta_v1 BEGIN SELECT RAISE(ABORT,'failed'); END`);
    m.insert(memory("kept"));
    expect(recallIndexReady(db)).toBe(false);
    expect(m.get("kept")?.memoryValue).toContain("记忆");
    expect(m.searchPatternIds(["记忆"], l1)).toEqual([]);
    expect(m.searchPatternIds(["正常"], l1).map(h => h.id)).toEqual(["healthy"]);
    expect(new CandidateReads(repos)).toMatchObject({useIndex: true, useRouting: true, grams: "recall_grams_v3"});
    vi.useFakeTimers({toFake: ["Date"]});
    expect(buildRecallIndexBatch(db)).toBe(false);
    expect(db.prepare("SELECT id FROM recall_pending_v1").pluck().get()).toBe("kept");
    db.exec("DROP TRIGGER fail_posting");
    vi.advanceTimersByTime(60_000);
    drain(db);
    expect(recallIndexReady(db)).toBe(true);
    db.exec("DROP TABLE recall_grams_v3");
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
    expect(db.prepare("SELECT cursor FROM recall_index_state WHERE target=1").pluck().get()).toBeNull();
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
  it.each([[0,2000],[3366,2000],[10000,3000],[25000,5000],[50000,7000],[75000,8500],
    [100000,10000],[109223,10500],[200000,14000]])("rounds the routing threshold for %i rows", (n, threshold) => {
    expect(l1TagRoutingThreshold(n)).toBe(threshold);
  });

  it("probes distinct tags before filtering, preserves both sides of the cutoff and uses a memory ID seek", () => {
    const {db, m, repos} = open();
    const insert = db.prepare(`INSERT INTO memories(id, timeline, user_id, memory_value, memory_layer,
      created_at,updated_at,tags_json,info_json,properties_json) VALUES(?,'now','local','body','L1','0','0',?,?,?)`);
    const vector = db.prepare(`INSERT INTO memory_vector_entries(memory_id,vector_field,embedding_dim,updated_at)
      VALUES(?,'vec_summary',2,?)`);
    db.transaction(() => {
      for (let i=0; i<2010; i++) {
        const id = String(i).padStart(4,"0");
        insert.run(id, JSON.stringify(["all", ...(i<1999 ? ["t-1"] : []), ...(i<2000 ? ["T"] : [])]),
          JSON.stringify({tags:["ALL", ...(i<2001 ? ["t+1"] : [])]}),
          JSON.stringify({tags:["ALL", i<5 ? "early" : "late"]}));
        vector.run(id, String(Math.floor(i/3)).padStart(4,"0"));
      }
    })();
    drain(db);
    const route = (all: string[], any?: string[]) => chooseVectorRoute(db, tagConditions(all, any));
    expect(route(["none"])).toEqual({path: "ids", ids: []});
    expect(route(["t-1"]).path).toBe("ids");
    expect(route([], [" t ", "T", "early"]).path).toBe("ids");
    expect(route(["T+1"]).path).toBe("recent");
    expect(route(["ALL", "early"], ["missing", "t"])).toEqual({
      path: "ids", ids: ["0000","0001","0002","0003","0004"]
    });
    vi.spyOn(repos.vectors, "search").mockReturnValue([]);
    const spy = vi.spyOn(db,"prepare");
    const window = (tags: string[], anyOfTags: string[], useIndex: boolean) => {
      let result: {ids:string[];more:boolean} | undefined;
      m.searchVectorIds([1,0], "vec_summary", {...l1, tags, excludedIds:["0001"]}, 10, {
        useIndex, anyOfTags, onWindow: (ids,more) => {result={ids,more};}
      });
      return result!;
    };
    for (const tags of [[], ["t-1"], ["t"], ["t+1"], ["all"], ["absent"], ["early","all"], ["late"]]) {
      for (const any of [[], ["t", "early"], ["all", "t+1"]]) {
        expect(window(tags,any,true)).toEqual(window(tags,any,false));
      }
    }
    expect(window(["all"],[],true).ids[0]).toBe("2009");
    expect(window(["all"],[],true).more).toBe(true);
    const sql = spy.mock.calls.map(([s]) => s).find(s => s.includes("INDEXED BY recall_cover_memory_v3"))!;
    expect(sql).toContain("CROSS JOIN");
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(sql.split("?").length-1).fill(null));
    expect(JSON.stringify(plan)).toMatch(/SEARCH v USING .*recall_cover_memory_v3 .*memory_id=/);
  });

  it("repairs missing tags and covering rows without disabling a valid fragment index", () => {
    const {db, m, repos} = open();
    m.insert(memory("a", "P-1", {tags: ["ABC"]}));
    repos.vectors.upsert("a", {vectorField: "vec_summary", vector: [1,0]}, at);
    const read = () => m.searchVectorIds([1,0], "vec_summary", {...l1,tags:["abc"]}).map(hit=>hit.id);
    expect(read()).toEqual(["a"]);
    db.exec("DELETE FROM recall_tags_v3");
    expect(new CandidateReads(repos).useRouting).toBe(true);
    expect(read()).toEqual([]);
    drain(db);
    expect(read()).toEqual(["a"]);
    db.exec("DROP TRIGGER recall_route_recall_tags_v3_DELETE; DELETE FROM recall_tags_v3");
    expect(new CandidateReads(repos).useRouting).toBe(false);
    expect(read()).toEqual(["a"]);
    drain(db);
    expect(read()).toEqual(["a"]);
    db.exec("DROP TABLE recall_cover_v3");
    expect(read()).toEqual(["a"]);
    expect(new CandidateReads(repos).grams).toBe("recall_grams_v3");
    expect(new CandidateReads(repos).useRouting).toBe(false);
    drain(db);
    expect(read()).toEqual(["a"]);
    db.exec("UPDATE memories SET memory_layer='L2' WHERE id='a'");
    drain(db);
    expect(read()).toEqual([]);
    expect(db.prepare("SELECT 1 FROM recall_tags_v3").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM recall_cover_v3").get()).toBeUndefined();
    expect(db.prepare("SELECT l1_count FROM recall_stats_v3").pluck().get()).toBe(0);
  });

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
    const queries = () => spy.mock.calls.filter(([sql]) => sql.includes("recall_cover_v3 v") && sql.includes("AS vector_updated_at"));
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
    // Use the source tables to publish both the mapping and covering rows.
    const insert = db.prepare(`INSERT INTO memories(id,timeline,user_id,memory_value,memory_layer,created_at,updated_at)
      VALUES(?,?,'local','entry','L1',?,?)`);
    const vector = db.prepare(`INSERT INTO memory_vector_entries(id,memory_id,vector_field,embedding_dim,updated_at)
      VALUES(?,?,'vec_summary',2,?)`);
    db.transaction(() => {
      for (let i=1; i<=2004; i++) {
        insert.run(String(i), at, at, at);
        vector.run(i, String(i), at);
      }
    })();
    drain(db);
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
    db.exec("INSERT INTO recall_route_pending_v3 VALUES ('2004')");
    expect(read([]).ids.at(-1)).toBe("4");
    expect(read([]).ids).not.toContain("2004");
    drain(db);
    expect(read([]).ids[0]).toBe("2004");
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

  it("reuses Skill windows across vectors, caches full distances per query and refreshes after an edit", () => {
    const {db, repos, m} = open();
    const reads = new CandidateReads(repos);
    const vector = (i: number) => [1,i,...Array<number>(382).fill(0)];
    for (const [i, id] of ["a","b","c"].entries()) {
      m.insert(memory(id, id, {memoryLayer:"Skill", properties:{internal_info:{memory_layer:"Skill"}}}));
      repos.vectors.upsert(id,{vectorField:"vec",vector:vector(i)},at);
    }
    db.exec(`WITH RECURSIVE seq(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM seq WHERE i < 8291)
      INSERT INTO recall_vectors_v1(id,memory_id,embedding_dim,vector_field,updated_at)
      SELECT i,'aux'||i,384,'vec_summary','' FROM seq`);
    const spy = vi.spyOn(db,"prepare");
    const read = (i: number, k: number) => m.searchVectorIds(vector(i), "vec", {memoryLayer:"Skill"}, k, {skills:reads.skills});
    const count = (text: string) => spy.mock.calls.filter(([sql])=>sql.includes(text)).length;
    expect(read(0,1).map(row=>row.id)).toEqual(["a"]);
    expect(read(0,3).map(row=>row.id)).toEqual(["a","b","c"]);
    expect(count("vec_distance_cosine")).toBe(1);
    expect(read(1,1).map(row=>row.id)).toEqual(["b"]);
    expect(count("vec_distance_cosine")).toBe(2);
    expect(count("memory_vector_entries.id AS vector_id")).toBe(1);
    repos.vectors.upsert("c",{vectorField:"vec",vector:vector(1)},at);
    expect(read(0,1).map(row=>row.id)).toEqual(["a"]);
    expect(count("vec_distance_cosine")).toBe(3);
    expect(read(0,2)).toHaveLength(2);
    expect(count("vec_distance_cosine")).toBe(3);
    expect(count("embedding MATCH")).toBe(1);
    expect(count("memory_vector_entries.id AS vector_id")).toBe(2);
  });

  it("keeps twelve reserves private and invalidates exhausted keyword pages on changes", () => {
    const {repos, m} = open();
    const reads = new CandidateReads(repos);
    const fetch = vi.fn((take: number) => Array.from({length: Math.min(26, take)}, (_, i) => ({id:String(i), score:1/(i+1)})));
    expect(reads.skillRoute("fts",12,fetch)).toHaveLength(12);
    expect(fetch).toHaveBeenCalledWith(24);
    expect(reads.skillRoute("fts",15,fetch).at(-1)?.id).toBe("14");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reads.skillRoute("fts",25,fetch)).toHaveLength(25);
    expect(reads.skillRoute("fts",27,fetch)).toHaveLength(26);
    expect(reads.skillRoute("fts",28,fetch)).toHaveLength(26);
    expect(fetch).toHaveBeenCalledTimes(3);
    m.insert(memory("change"));
    reads.skillRoute("fts",12,fetch);
    expect(fetch).toHaveBeenCalledTimes(4);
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

describe("incremental index availability", () => {
  it.each([
    "INSERT INTO recall_pending_v1 VALUES ('b',1)",
    "INSERT INTO recall_pending_v1 VALUES ('b',0)",
    "INSERT INTO recall_grams_pending_v3 SELECT docid FROM recall_meta_v1 WHERE id='b'",
    "INSERT INTO recall_route_pending_v3 VALUES ('b')",
    "INSERT INTO fts_repair_queue VALUES ('memories','b')"
  ])("excludes before LIMIT across channels while other rows stay indexed for %s", sql => {
    const {m, db, repos, pool} = open();
    const reads = new CandidateReads(repos);
    for (const id of ["a", "b", "c", "d"]) {
      m.insert(memory(id, "release 订单 AB-4781", {tags: ["all", id]}));
      repos.vectors.upsert(id, {vectorField: "vec_summary", vector: [1, id.charCodeAt(0) - 97]}, at);
    }
    const channels = (filter: MemoryFilter) => [
      m.searchPatternIds(["订单"], filter, 3),
      m.searchPatternIds(["单"], filter, 3),
      m.searchStructuralIds(["AB-4781"], filter, 3),
      m.searchFtsIds("release", filter, 3, true),
      m.searchVectorIds([1,0], "vec_summary", filter, 3, {windows: reads.windows}),
      m.searchVectorIds([1,0], "vec_summary", {...filter, tags:["all"]}, 3, {windows: reads.windows, anyOfTags:["all","b"]}),
      m.searchPatternIds(["订单"], filter, 3, false, false),
      m.searchFtsIds("release", filter, 3, true, false),
      m.searchVectorIds([1,0], "vec_summary", filter, 3, {useIndex:false})
    ];
    const full = channels(l1);
    expect(reads.read(["b"])).toHaveLength(1);
    db.exec("INSERT INTO fts_repair_queue VALUES ('user_memories','b')");
    expect(channels(l1)).toEqual(full);
    const reference = channels({...l1, excludedIds: ["b"]});
    expect(reference.every(hits => hits.length === 3 && hits.every(hit => hit.id !== "b"))).toBe(true);
    db.exec(sql);
    expect(new CandidateReads(repos)).toMatchObject({useIndex:true, useRouting:true, grams:"recall_grams_v3"});
    expect(channels(l1)).toEqual(reference);
    const scope = {userId:"local", layers:["L1" as const], tags:["b"]};
    expect(pool.hasRetrievalCandidates(scope)).toBe(false);
    expect(pool.hasRetrievalVectorCandidates(scope)).toBe(false);
    expect(m.list({...l1, tags:["b"]})).toHaveLength(1);
    expect(reads.read(["b"])).toEqual([]);
    drain(db);
    expect(channels(l1)).toEqual(full);
    expect(reads.read(["b"])).toHaveLength(1);
  });

  it("commits source changes, fences both versions, and repairs from the latest non-deleted row", () => {
    const {db,m,repos} = open();
    for (const id of ["changed", "gone", "moved"]) m.insert(memory(id,"previous111"));
    db.exec(`CREATE TRIGGER stop_tags BEFORE INSERT ON recall_tags_v3 BEGIN SELECT RAISE(ABORT,'fault'); END`);
    for (const id of ["changed", "gone", "moved"]) {
      m.update({...m.get(id)!, memoryValue:"changed222", tags:["new"]});
      repos.vectors.upsert(id, {vectorField:"vec_summary", vector:[1,0]}, at);
    }
    expect(db.prepare("SELECT content FROM recall_pending_v1").pluck().all()).toEqual([1,1,1]);
    expect(m.searchFtsIds("changed222",l1)).toEqual([]);
    expect(m.searchPatternIds(["previous111","changed222"],l1)).toEqual([]);
    expect(m.searchVectorIds([1,0],"vec_summary",l1)).toEqual([]);
    db.exec(`DROP TRIGGER stop_tags; DELETE FROM memories WHERE id='gone';
      UPDATE memories SET memory_layer='L2' WHERE id='moved';
      UPDATE memories SET memory_value='latest333' WHERE id='changed'`);
    drain(db);
    expect(m.searchFtsIds("changed222",l1)).toEqual([]);
    expect(m.searchFtsIds("latest333",l1).map(h => h.id)).toEqual(["changed"]);
    expect(m.searchPatternIds(["latest333"],l1).map(h => h.id)).toEqual(["changed"]);
    expect(db.prepare("SELECT id FROM recall_meta_v1").pluck().all()).toEqual(["changed"]);
  });

  it("invalidates affected replayed search and turn results without rerunning writes", () => {
    const {db, m, repos: {runtime}} = open();
    m.insert(memory("member"));
    runtime.saveIdempotency("turn.start:x", "hash", { hits: [{id: "group", memberMemoryIds: ["member"]}] });
    runtime.saveIdempotency("memory.search:x", "hash", { candidateMemoryIds: ["member"] });
    runtime.saveIdempotency("memory.search:y", "hash", { sourceMemoryIds: ["healthy"] });
    runtime.saveIdempotency("memory.add:x", "hash", { id: "member", memoryLayer: "L1" });
    expect(runtime.getIdempotency("turn.start:x")).toBeDefined();
    db.exec("INSERT INTO recall_pending_v1 VALUES('member',0)");
    expect(runtime.getIdempotency("turn.start:x")).toBeUndefined();
    expect(runtime.getIdempotency("memory.search:x")).toBeUndefined();
    expect(runtime.getIdempotency("memory.search:y")).toBeDefined();
    expect(runtime.getIdempotency("memory.add:x")).toBeDefined();
  });

  it.each(["grams", "vector", "fts"] as const)("isolates a real %s write failure until the latest state is published", stage => {
    const {db, m, repos} = open();
    m.insert(memory("healthy", "otherorder"));
    m.insert(memory("broken", "oldorder"));
    const fault = {
      grams: "BEFORE DELETE ON recall_grams_pending_v3",
      vector: "BEFORE INSERT ON recall_vectors_v1",
      fts: "BEFORE DELETE ON fts_repair_queue WHEN OLD.kind='memories' AND OLD.memory_id='broken'"
    }[stage];
    db.exec(`CREATE TRIGGER fail_write ${fault} BEGIN SELECT RAISE(ABORT,'fault'); END`);
    if (stage === "vector") {
      repos.vectors.upsert("broken", {vectorField:"vec_summary", vector:[1,0]}, at);
      expect(db.prepare("SELECT content FROM recall_pending_v1 WHERE id='broken'").pluck().get()).toBe(0);
    } else {
      m.update({...m.get("broken")!, memoryValue: "neworder"});
      expect(m.get("broken")?.memoryValue).toBe("neworder");
    }
    expect(m.searchFtsIds("oldorder", l1)).toEqual([]);
    expect(m.searchFtsIds("neworder", l1)).toEqual([]);
    expect(m.searchPatternIds(["oldorder","neworder","otherorder"],l1).map(h => h.id)).toEqual(["healthy"]);
    expect(m.searchVectorIds([1,0], "vec_summary", l1)).toEqual([]);
    db.exec("DROP TRIGGER fail_write");
    drain(db);
    if (stage === "vector") {
      expect(m.searchVectorIds([1,0], "vec_summary", l1).map(h => h.id)).toEqual(["broken"]);
    } else {
      expect(m.searchFtsIds("oldorder", l1)).toEqual([]);
      expect(m.searchFtsIds("neworder", l1).map(h => h.id)).toEqual(["broken"]);
    }
  });

  it("skips a failed source read during preparation and retries from fresh data", () => {
    const {db,m} = open();
    vi.useFakeTimers({toFake:["Date"]});
    for (const id of ["a","b"]) m.insert(memory(id));
    db.exec("UPDATE memories SET version=version+1");
    const prepare = db.prepare.bind(db);
    let failed = false;
    const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (!failed && sql.includes("AS searchable_info")) {
        expect(db.inTransaction).toBe(false);
        failed = true;
        throw new Error("source unavailable");
      }
      return prepare(sql);
    });
    buildRecallIndexBatch(db);
    spy.mockRestore();
    buildRecallIndexBatch(db);
    expect(failed).toBe(true);
    expect(db.prepare("SELECT id FROM recall_pending_v1").pluck().all()).toEqual(["a"]);
    db.exec("UPDATE memories SET memory_value='freshbody' WHERE id='a'");
    vi.advanceTimersByTime(60_000);
    drain(db);
    expect(m.searchPatternIds(["freshbody"],l1).map(h => h.id)).toEqual(["a"]);
  });

  it("splits a rolled-back page after verification fails, then retries only the faulty row", () => {
    const {db,m} = open();
    vi.useFakeTimers({toFake:["Date"]});
    for (const id of ["a","b"]) m.insert(memory(id));
    db.exec(`UPDATE memories SET version=version+1;
      CREATE TRIGGER stale AFTER INSERT ON recall_meta_v1 WHEN NEW.id='a' BEGIN
        UPDATE recall_meta_v1 SET version=version-1 WHERE id=NEW.id;
      END`);
    expect(() => buildRecallIndexBatch(db)).toThrow("Inconsistent recall index page");
    expect(db.prepare("SELECT COUNT(*) FROM recall_pending_v1").pluck().get()).toBe(2);
    buildRecallIndexBatch(db);
    expect(db.prepare("SELECT id FROM recall_pending_v1").pluck().all()).toEqual(["a"]);
    expect(m.searchPatternIds(["记忆"],l1).map(h => h.id)).toEqual(["b"]);
    db.exec("DROP TRIGGER stale");
    vi.advanceTimersByTime(60_000);
    drain(db);
  });

  it("does not let a failing queue head block the other 4999 records or dependent queues", () => {
    const {db,m} = open();
    vi.useFakeTimers({toFake:["Date"]});
    m.insert(memory("independent"));
    db.exec(`UPDATE recall_meta_v1 SET updated_at=updated_at;
      WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<4999)
      INSERT INTO recall_pending_v1 SELECT printf('row-%04d',n),1 FROM seq;
      CREATE TRIGGER fail_one BEFORE DELETE ON recall_pending_v1 WHEN OLD.id='row-0000'
        BEGIN SELECT RAISE(ABORT,'one'); END`);
    for (let i=0; i<240; i++) buildRecallIndexBatch(db);
    expect(db.prepare("SELECT id FROM recall_pending_v1").pluck().all()).toEqual(["row-0000"]);
    expect(db.prepare("SELECT 1 FROM recall_grams_pending_v3").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM recall_route_pending_v3").get()).toBeUndefined();
    expect(m.searchPatternIds(["记忆"],l1)).toHaveLength(1);
    db.exec("DROP TRIGGER fail_one");
    expect(buildRecallIndexBatch(db)).toBe(false);
    vi.advanceTimersByTime(60_000);
    drain(db);
  }, 15_000);
});
