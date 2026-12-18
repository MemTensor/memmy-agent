import { expect, it } from "vitest";
import { compileRetrievalQuery, extractErrorSignatures, retrievePluginMemories } from "../../src/algorithm/plugin-algorithms.js";
import { bigramMatch, buildRecallIndexBatch, readableGrams } from "../../src/storage/recall-index.js";
import { MemoryDb } from "../../src/storage/db.js";
import { Repositories } from "../../src/storage/repositories.js";
import { IndexedCandidatePool } from "../../src/service/retrieval/indexed-candidate-pool.js";
import { DEFAULT_MEMMY_CONFIG } from "../../src/config/index.js";
import type { MemoryRow } from "../../src/types.js";

const rewrite = { queryVecText: "订单金额", keywords: ["订单", "金额"] };

it.each([
  ["7", "7"],
  ["42", "42"],
  ["请查编号“3”", "3"],
  ["请查编号「3」", "3"],
  ["查询编号 419", "419"],
  ["青松ffcd00", "青松ffcd00"],
  ["查订单 青松ffcd00 的金额", "ffcd00"],
  ["请查订单 AB-20261030-419 的金额", "AB-20261030-419"],
  ["请查订单AB-20261030-419的金额", "AB-20261030-419"],
  ["记得版本 v1.2.401 的问题吗？", "v1.2.401"],
  ["查询订单 rc_42:beta", "rc_42:beta"],
  ["搜索“订单青松 9e24ac”的记录", "订单青松 9e24ac"],
  ['search for "batch 7"', "batch 7"],
])("keeps the original identifier in an untruncated query: %s", (raw, identifier) => {
  const compiled = compileRetrievalQuery(raw, rewrite);
  expect(compiled).toMatchObject({ text: rewrite.queryVecText, truncated: false });
  expect(compiled.keywords.indexOf(identifier)).toBeGreaterThanOrEqual(0);
  expect(compiled.keywords.indexOf(identifier)).toBeLessThan(compiled.keywords.indexOf("订单"));
  expect(compiled.patternTerms).toContain(identifier);
  expect(compiled.structuralFragments).toContain(identifier);
});

it("prioritizes literal identifiers without promoting a generated error into structural search", () => {
  const compiled = compileRetrievalQuery("ID01 ID02 ID03 ID04 ID05 ID06 ID01", {
    queryVecText: "TypeError: invalid payment request",
    keywords: ["id01", "订单", "金额", "商家", "结算"]
  });
  expect(compiled.keywords).toEqual(["ID01", "ID02", "ID03", "ID04", "ID05", "ID06", "订单", "金额"]);
  expect(compiled.structuralFragments).toEqual(["ID01", "ID02", "ID03", "ID04", "ID05", "ID06"]);
  expect(compiled.text).toBe("TypeError: invalid payment request");
});

it.each([128, 129, 160])("keeps both fragment routes indexable for a %i-character generated error", size => {
  const raw = "请查询 AB-20261030-419 和 P-1 的记录";
  const queryVecText = "TypeError: ".padEnd(size, "x");
  const before = compileRetrievalQuery(raw, rewrite);
  const compiled = compileRetrievalQuery(raw, { ...rewrite, queryVecText });
  expect(compiled.text).toBe(queryVecText);
  expect(compiled.patternTerms).toEqual(before.patternTerms);
  expect(compiled.structuralFragments).toEqual(["AB-20261030-419", "P-1"]);
  expect(bigramMatch(compiled.patternTerms)).toBeDefined();
  expect(bigramMatch(compiled.structuralFragments)).toBeDefined();
});

it("keeps a long generated 'not found' sentence out of an otherwise valid identifier search", () => {
  const ids = Array.from({ length: 8 }, (_, i) => "AB-20261030-" + (410 + i));
  const queryVecText = "service: not found in ".padEnd(144, "x");
  const stored = extractErrorSignatures({ agentText: queryVecText, toolCalls: [], rawReflection: null });
  expect(stored).toEqual([queryVecText]);
  expect(bigramMatch([...ids, ...stored])).toBeUndefined();
  const compiled = compileRetrievalQuery(ids.join(" "), { ...rewrite, queryVecText });
  expect(compiled.structuralFragments).toEqual(ids);
  expect(bigramMatch(compiled.structuralFragments)).toBeDefined();
});

it("extracts short original error features even if the model or rewrite removes them", () => {
  const raw = "订单 P-1 发生 SQLException: " + "details ".repeat(240)
    + "\nECONNRESET at checkout.submitPayment (/src/checkout.ts)";
  const expected = ["P-1", "SQLException", "ECONNRESET", "submitPayment", "checkout.ts"];
  for (const compiled of [
    compileRetrievalQuery(raw),
    compileRetrievalQuery(raw, rewrite),
    compileRetrievalQuery("TypeError: generated stack in invented.js", null, { identifierSource: raw })
  ]) {
    expect(compiled.structuralFragments).toEqual(expected);
    expect(bigramMatch(compiled.structuralFragments)).toBeDefined();
  }
  expect(extractErrorSignatures({ agentText: raw, toolCalls: [], rawReflection: null }))
    .toContainEqual(expect.stringMatching(/^SQLException: details/));
});

it("preserves a missing command from the original diagnostic, without the trailing log", () => {
  expect(compileRetrievalQuery("pg_config executable not found " + "details ".repeat(100), rewrite).structuralFragments)
    .toEqual(["pg_config"]);
  expect(compileRetrievalQuery("zsh: command not found: my-cli", rewrite).structuralFragments).toEqual(["my-cli"]);
  expect(compileRetrievalQuery("bash: my-cli: command not found", rewrite).structuralFragments).toEqual(["my-cli"]);
});

it("avoids ordinary function and file mentions, duplicated codes and partial oversized tokens", () => {
  expect(compileRetrievalQuery("Review renderTable() in view.ts and update APP_MODE and TypeError$Factory", rewrite).structuralFragments).toEqual([]);
  expect(compileRetrievalQuery("renderTable is not a function in view.ts", rewrite).structuralFragments)
    .toEqual(["renderTable", "view.ts"]);
  expect(compileRetrievalQuery("file not found in folder (see checkout.ts)", rewrite).structuralFragments).toEqual(["checkout.ts"]);
  const raw = "ERR_CONNECTION_REFUSED ERR_CONNECTION_REFUSED " + "A".repeat(150) + "Error: details";
  expect(compileRetrievalQuery(raw, rewrite).structuralFragments).toEqual(["ERR_CONNECTION_REFUSED"]);
  const invalidId = compileRetrievalQuery("查编号「订单\u00007」的 ECONNRESET", rewrite);
  expect(invalidId.structuralFragments).toEqual(["订单\u00007", "ECONNRESET"]);
  expect(bigramMatch(invalidId.structuralFragments)).toBeUndefined();
});

it("never spends the literal identifiers' posting budget on optional error features", () => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const pairs = [...alphabet].flatMap(a => [...alphabet].map(b => a + b));
  // Six literal IDs consume 483 distinct postings. The exception type would
  // push the combined expression past 512, but is indexable on its own.
  const ids = Array.from({ length: 6 }, (_, i) => "0" + pairs.slice(i * 46, (i + 1) * 46).join(""));
  const longType = "X" + pairs.filter(pair => /^[k-z][a-z]$/.test(pair)).slice(0, 40).join("") + "Exception";
  expect(bigramMatch(ids)).toBeDefined();
  expect(bigramMatch([longType])).toBeDefined();
  expect(compileRetrievalQuery(longType, rewrite).structuralFragments).toEqual([longType]);
  expect(bigramMatch([...ids, longType.toLowerCase()])).toBeUndefined();
  expect(compileRetrievalQuery([...ids, longType].join(" "), rewrite).structuralFragments).toEqual(ids);
  const overBudget = [...ids, longType + "0"];
  expect(compileRetrievalQuery(overBudget.join(" "), rewrite).structuralFragments).toEqual(overBudget);
  expect(bigramMatch(overBudget)).toBeUndefined();
});

it("keeps a literal identifier from the middle of a truncated query without a model extract", () => {
  const compiled = compileRetrievalQuery(`${"context ".repeat(200)} AB-20261030-419 ${"context ".repeat(200)}`);
  expect(compiled.truncated).toBe(true);
  expect(compiled.text).not.toContain("AB-20261030-419");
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

it("recalls an L1 error by its original code from indexed and fallback storage", () => {
  const db = new MemoryDb({ path: ":memory:" });
  try {
    const repos = new Repositories(db.db);
    repos.memories.insert(trace("trace-error", "", "2026-10-01T00:00:00Z", {
      summary: "Network connection", userText: "ECONNRESET while connecting", value: 0.5
    }));
    repos.memories.insert(trace("trace-other", "", "2026-10-02T00:00:00Z", {
      summary: "TypeError: generated message", userText: "review", value: 0.5
    }));
    expect(buildRecallIndexBatch(db.db)).toBe(true);
    expect(readableGrams(db.db)).toBe("recall_grams_v3");
    const compiled = compileRetrievalQuery("排查 ECONNRESET", { ...rewrite, queryVecText: "TypeError: generated message" });
    for (const useIndex of [true, false]) {
      const hits = repos.memories.searchStructuralIds(compiled.structuralFragments, { memoryLayer: "L1" }, 10, useIndex);
      expect(hits.map(hit => hit.id)).toEqual(["trace-error"]);
    }
  } finally { db.close(); }
});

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
  "请查订单 7 的金额",
  "帮我总结 3 条地震应急建议",
  "请给 3 条地震应急建议",
  "列出 3 个地震应急物品",
  "给出 3 条地震应急预案",
  "他给我 3 个苹果",
  "请查订单 42 的金额",
  "查订单 3，给出 3 条地震应急预案",
  "请给 12 条建议",
  "查找『7』",
  "search for 'batch 7'",
  "查订单 ７ 的金额",
  "Show me 3 tips about earthquake preparedness"
])("does not turn short fragments inside prose into literal identifiers: %s", raw => {
  const compiled = compileRetrievalQuery(raw, rewrite);
  expect(compiled.keywords).toEqual(rewrite.keywords);
  expect(compiled.patternTerms).toEqual(rewrite.keywords);
  expect(compiled.structuralFragments).toEqual([]);
  expect(compileRetrievalQuery(raw).structuralFragments).toEqual([]);
});

it("retains the existing model and fallback keywords without classifying answer counts", () => {
  const raw = "请给 12 条建议";
  const compiled = compileRetrievalQuery(raw, { queryVecText: raw, keywords: ["地震", "12"] });
  expect(compiled.keywords).toEqual(["地震", "12"]);
  expect(compiled.patternTerms).toContain("12");
  expect(compiled.importedSkillTerms).toContain("12");
  expect(compiled.structuralFragments).toEqual([]);
  expect(compileRetrievalQuery(raw).keywords).toContain("12");
});

it("keeps the original whole-input, quoted, and ASCII fragment boundaries", () => {
  const fragments = (raw: string) => compileRetrievalQuery(raw, rewrite).structuralFragments;
  expect(fragments("给出3条建议")).toEqual(["给出3条建议"]);
  expect(fragments("查订单 青松B_57EAB 的金额")).toEqual(["B_57EAB"]);
  expect(fragments("请查订单42的金额")).toEqual(["请查订单42的金额"]);
  expect(fragments("请查编号“3”，并列出 3 条建议")).toEqual(["3"]);
  expect(fragments("给出 100 条建议")).toEqual(["100"]);
  expect(fragments("青".repeat(63) + "7")).toEqual(["青".repeat(63) + "7"]);
  expect(fragments("青".repeat(64) + "7")).toEqual([]);
});

it("applies the keyword limit separately from structural fragments", () => {
  const ids = Array.from({ length: 10 }, (_, i) => "ID" + (10 + i));
  const q = compileRetrievalQuery(ids.join(" "), rewrite);
  expect(q.keywords).toEqual(ids.slice(0, 8));
  expect(q.patternTerms).toEqual(ids.slice(0, 8));
  expect(q.structuralFragments).toEqual(ids);
});

it("keeps the full semantic pattern list for a Memmy query with no literal identifiers", () => {
  const raw = "请列出地震应急物品清单和救援方法";
  const q = compileRetrievalQuery(raw, { queryVecText: raw, keywords: [raw] });
  expect(q.patternTerms.length).toBeGreaterThan(8);
  expect(q.structuralFragments).toEqual([]);
});

it.each([
  ["给出 3 条地震应急建议", "3", ["earthquake", "preparedness"]],
  ["帮我总结 3 条地震应急建议", "3", ["earthquake", "preparedness"]],
  ["请给 12 条地震应急建议", "12", ["earthquake", "preparedness"]],
  ["列出 3 个地震应急物品", "3", ["earthquake", "preparedness"]]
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
