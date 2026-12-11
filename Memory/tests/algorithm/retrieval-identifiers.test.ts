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

function trace(id: string, number: string, at: string): MemoryRow {
  const summary = "订单 金额 付款记录";
  const userText = `请查订单 ${number} 的金额`;
  return {
    id, timeline: at, userId: "identifier-user", memoryType: "LongTermMemory",
    status: "activated", visibility: "private", memoryKey: id,
    memoryValue: `Summary: ${summary}\nUser: ${userText}\nAgent: 已付款`,
    tags: [], info: {}, memoryLayer: "L1", version: 1, createdAt: at, updatedAt: at,
    properties: { internal_info: { memory_layer: "L1", memory_kind: "trace", trace: {
      key: id, ts: Date.parse(at), summary, userText, agentText: "已付款",
      tool_calls: [], value: 0.5, priority: 0.5, vec_summary: [1, 0], vec_action: [0, 1]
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
