import { expect, it } from "vitest";
import { compileRetrievalQuery, retrievePluginMemories } from "../../src/algorithm/plugin-algorithms.js";
import { MemoryDb } from "../../src/storage/db.js";
import { Repositories } from "../../src/storage/repositories.js";
import { IndexedCandidatePool } from "../../src/service/retrieval/indexed-candidate-pool.js";
import { DEFAULT_MEMMY_CONFIG } from "../../src/config/index.js";
import type { MemoryRow } from "../../src/types.js";

const rewrite = { queryVecText: "订单金额", keywords: ["订单", "金额"] };

it.each([
  ["7", "7"],
  ["请查编号 3", "3"],
  ["请查编号“3”", "3"],
  ["给出3条建议，并查编号 3", "3"],
  ["查询编号 419", "419"],
  ["查订单 青松ffcd00 的金额", "青松ffcd00"],
  ["请查订单 AB-20261030-419 的金额", "AB-20261030-419"],
  ["请查订单AB-20261030-419的金额", "AB-20261030-419"],
  ["记得版本 v1.2.401 的问题吗？", "v1.2.401"],
  ["查询订单 rc_42:beta.", "rc_42:beta"],
  ["搜索“订单青松 9e24ac”的记录", "订单青松 9e24ac"],
  ["search for 'batch 7'", "batch 7"],
])("keeps the original identifier in an untruncated query: %s", (raw, identifier) => {
  const compiled = compileRetrievalQuery(raw, rewrite);
  expect(compiled).toMatchObject({ text: rewrite.queryVecText, truncated: false });
  expect(compiled.keywords.indexOf(identifier)).toBeGreaterThanOrEqual(0);
  expect(compiled.keywords.indexOf(identifier)).toBeLessThan(compiled.keywords.indexOf("订单"));
  expect(compiled.patternTerms).toContain(identifier);
  expect(compiled.structuralFragments).toContain(identifier);
});

it("deduplicates identifiers, prioritizes them within eight keywords and retains error signatures", () => {
  const compiled = compileRetrievalQuery("ID01 ID02 ID03 ID04 ID05 ID06 ID01", {
    queryVecText: "TypeError: invalid payment request",
    keywords: ["id01", "订单", "金额", "商家", "结算"]
  });
  expect(compiled.keywords).toEqual(["ID01", "ID02", "ID03", "ID04", "ID05", "ID06", "订单", "金额"]);
  expect(compiled.structuralFragments).toContain("TypeError: invalid payment request");
  expect(compiled.structuralFragments.filter(term => term === "ID01")).toHaveLength(1);
});

it("keeps a literal identifier from the middle of a truncated query without a model extract", () => {
  const compiled = compileRetrievalQuery(`${"context ".repeat(200)} AB-20261030-419 ${"context ".repeat(200)}`);
  expect(compiled.truncated).toBe(true);
  expect(compiled.text).not.toContain("AB-20261030-419");
  expect(compiled.keywords[0]).toBe("AB-20261030-419");
  expect(compiled.patternTerms).toContain("AB-20261030-419");
  expect(compiled.structuralFragments).toContain("AB-20261030-419");
});

it("uses the original turn when a prebuilt or rewritten query already removed the identifier", () => {
  const compiled = compileRetrievalQuery("订单金额", rewrite, {
    identifierSource: "原始问题是请查订单 AB-20261030-419 的金额"
  });
  expect(compiled.structuralFragments).toContain("AB-20261030-419");
});

function trace(id: string, number: string, at: string, details?: {
  summary: string; userText: string; value: number;
}): MemoryRow {
  const summary = details?.summary ?? "订单 金额 付款记录";
  const userText = details?.userText ?? `请查订单 ${number} 的金额`;
  const value = details?.value ?? 0.5;
  return {
    id, timeline: at, userId: "identifier-user", memoryType: "LongTermMemory",
    status: "activated", visibility: "private", memoryKey: id,
    memoryValue: `Summary: ${summary}\nUser: ${userText}\nAgent: 已付款`,
    tags: [], info: {}, memoryLayer: "L1", version: 1, createdAt: at, updatedAt: at,
    properties: { internal_info: { memory_layer: "L1", memory_kind: "trace", trace: {
      key: id, ts: Date.parse(at), summary, userText, agentText: "已付款",
      tool_calls: [], value, priority: value, vec_summary: [1, 0], vec_action: [0, 1]
    } } }
  };
}

it("retains a literal L1 candidate against 40 newer similar records and merges channel scores by ID", async () => {
  const db = new MemoryDb({ path: ":memory:" });
  try {
    const repos = new Repositories(db.db);
    const id = "trace_exact";
    const identifier = "青松B_57EAB";
    repos.memories.insert(trace(id, identifier, "2026-10-01T00:00:00Z"));
    for (let index = 0; index < 40; index++) {
      const at = `2026-10-20T00:00:${String(index).padStart(2, "0")}Z`;
      repos.memories.insert(trace(`trace_similar_${index}`, "青松BX57EAB", at));
    }
    const query = "请查订单 青松B_57EAB 的金额";
    const compiled = compileRetrievalQuery(query, rewrite);
    const config = { ...DEFAULT_MEMMY_CONFIG.algorithm.retrieval,
      tagFilter: "off" as const, tier2TopK: 10, keywordTopK: 10, candidatePoolFactor: 1 };
    const pool = new IndexedCandidatePool({ repos, memoryHasImportPipeline: () => false });
    const layers = ["L1" as const];
    // Narrow the keyword shortlist independently of FTS tokenization.
    const base = { userId: "identifier-user", layers, config };
    const broad = await pool.indexedRetrievalCandidatePool({
      ...base, compiledQuery: { ...compiled, ftsMatch: null, structuralFragments: [] }
    });
    expect(broad.memories.map(memory => memory.id)).not.toContain(id);
    expect(repos.memories.searchStructuralIds([identifier], { userId: "identifier-user" })).toMatchObject([{ id }]);

    const indexed = await pool.indexedRetrievalCandidatePool({ ...base, compiledQuery: compiled });
    expect(indexed.memories.filter(memory => memory.id === id)).toHaveLength(1);
    expect(indexed.channelScoresByMemory.get(id)?.structural).toBe(1);
    const result = retrievePluginMemories({ query, queryExtract: rewrite, memories: indexed.memories,
      channelScoresByMemory: indexed.channelScoresByMemory, layers, limit: 10, config });
    expect(result.hits.map(hit => hit.id)).toContain(id);

    const wide = await pool.indexedRetrievalCandidatePool({
      ...base, compiledQuery: compiled, config: { ...config, keywordTopK: 50 }
    });
    expect(wide.memories.filter(memory => memory.id === id)).toHaveLength(1);
    expect(wide.channelScoresByMemory.get(id)).toMatchObject({ structural: 1, pattern: expect.any(Number) });

    const semantic = compileRetrievalQuery("看看之前的付款记录", rewrite);
    expect(semantic.structuralFragments).toEqual([]);
    expect(semantic.keywords).toEqual(rewrite.keywords);
    const ordinary = await pool.indexedRetrievalCandidatePool({ ...base, compiledQuery: semantic, queryVector: [1, 0] });
    expect(ordinary.memories.length).toBeGreaterThan(0);
    expect([...ordinary.channelScoresByMemory.values()].some(score => score.vec_summary)).toBe(true);
    expect([...ordinary.channelScoresByMemory.values()].every(score => score.structural === undefined)).toBe(true);
  } finally { db.close(); }
});

it.each([
  "给出 3 条地震应急建议",
  "列出3个地震应急例子",
  "Show me 3 tips about earthquake preparedness"
])("skips the short answer count in %s when compiling a rewritten or raw query", query => {
  const compiled = compileRetrievalQuery(query, { queryVecText: "地震 应急", keywords: ["地震", "应急"] });
  expect(compiled.keywords).toEqual(["地震", "应急"]);
  expect(compiled.patternTerms).not.toContain("3");
  expect(compiled.structuralFragments).toEqual([]);
  expect(compileRetrievalQuery(query).structuralFragments).toEqual([]);
});

it("keeps the prior three-digit literal matching behavior", () => {
  expect(compileRetrievalQuery("给出 100 条建议").structuralFragments).toContain("100");
});

it.each([
  ["帮我总结 3 条地震应急建议", "3"],
  ["请给 3 条地震应急建议", "3"],
  ["总结 3 条", "3"],
  ["请给 3 条", "3"],
  ["Summarize in 12 points", "12"],
  ["帮我整理12条地震应急建议", "12"],
  ["列举 12 个例子", "12"],
  ["归纳成 3 点", "3"],
  ["Show me 12 tips about earthquake preparedness", "12"]
])("omits answer counts from model and fallback terms for %s", (raw, n) => {
  for (const extract of [null, { queryVecText: raw, keywords: [n, "地震", "应急"] }]) {
    const query = compileRetrievalQuery(raw, extract);
    expect(query.text).toBe(raw);
    for (const terms of [query.keywords, query.structuralFragments, query.patternTerms, query.importedSkillTerms]) {
      expect(terms).not.toContain(n);
    }
  }
});

it.each([
  ["查订单 3，帮我总结 3 条建议", "3"],
  ["请给 12 条建议，并查编号“12”", "12"],
  ["总结 3 点钟的会议建议", "3"],
  ["总结 3 月的订单", "3"],
  ["查第 3 条记录", "3"],
  ["他给我 3 个苹果", "3"],
  ["他提供 12 项服务，下一句才提建议", "12"],
  ["查第 12 条建议", "12"],
  ["查找“帮我总结 3 条建议”这句话", "帮我总结 3 条建议"]
])("retains non-count uses in %s", (raw, id) => {
  const query = compileRetrievalQuery(raw, rewrite);
  expect(query.structuralFragments).toContain(id);
  expect(query.keywords).toContain(id);
  expect(query.patternTerms).toContain(id);
});

it("uses the original turn to distinguish IDs from counts even after a rewrite", () => {
  const query = compileRetrievalQuery("订单金额", { queryVecText: "订单金额", keywords: ["12", "3", "金额"] }, {
    identifierSource: "查订单 42，帮我总结 12 条建议，列举 3 个例子"
  });
  expect(query.structuralFragments).toEqual(["42"]);
  expect(query.keywords).toEqual(["42", "金额"]);
  expect(query.patternTerms).not.toContain("12");
  expect(query.patternTerms).not.toContain("3");
});

it("keeps a factual quantity when the same number is also an answer count", () => {
  const query = compileRetrievalQuery("他给我 12 个苹果，帮我总结 12 条建议", {
    queryVecText: "苹果", keywords: ["苹果", "12"]
  });
  expect(query.structuralFragments).toEqual(["12"]);
  expect(query.keywords).toEqual(["12", "苹果"]);
  expect(query.patternTerms).toContain("12");
});

it.each([
  ["给出 3 条地震应急建议", "3", ["earthquake", "preparedness"]],
  ["帮我总结 3 条地震应急建议", "3", ["earthquake", "preparedness"]],
  ["请给 12 条地震应急建议", "12", ["earthquake", "preparedness", "12"]]
])("ranks earthquake preparedness ahead of unrelated inventory for %s", async (query, n, keywords) => {
  const db = new MemoryDb({ path: ":memory:" });
  try {
    const repos = new Repositories(db.db);
    repos.memories.insert(trace("trace-earthquake", "", "2026-10-01T00:00:00Z", {
      summary: "earthquake preparedness", userText: "earthquake preparedness planning", value: 0.2
    }));
    repos.memories.insert(trace("trace-inventory", "", "2026-10-20T00:00:00Z", {
      summary: "unrelated inventory batch " + n, userText: "catalog batch " + n, value: 0.9
    }));
    const queryExtract = { queryVecText: "earthquake preparedness", keywords };
    const config = { ...DEFAULT_MEMMY_CONFIG.algorithm.retrieval,
      tagFilter: "off" as const, tier2TopK: 10, keywordTopK: 10, candidatePoolFactor: 1 };
    const layers = ["L1" as const];
    const pool = new IndexedCandidatePool({ repos, memoryHasImportPipeline: () => false });
    const indexed = await pool.indexedRetrievalCandidatePool({
      userId: "identifier-user", layers, config, compiledQuery: compileRetrievalQuery(query, queryExtract)
    });
    expect(indexed.channelScoresByMemory.get("trace-inventory")?.structural).toBeUndefined();
    const result = retrievePluginMemories({ query, queryExtract, memories: indexed.memories,
      channelScoresByMemory: indexed.channelScoresByMemory, layers, limit: 1, config, now: Date.parse("2026-10-22") });
    expect(result.hits.map(hit => hit.id)).toEqual(["trace-earthquake"]);
  } finally { db.close(); }
});
