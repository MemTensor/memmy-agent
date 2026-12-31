import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../../../src/contracts/index.js";
import { stableHash } from "../../../src/utils/id.js";
import { RetrievalDeadlineError, withInteractiveModelRequest } from "../../../src/model/request-scope.js";
import { RetrievalService } from "../../../src/service/retrieval/retrieval-service.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDb } from "../../../src/storage/db.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { compileRetrievalQuery } from "../../../src/algorithm/plugin-algorithms.js";
import { IndexedCandidatePool } from "../../../src/service/retrieval/indexed-candidate-pool.js";
import { deduplicateCrossAccountMemoryCandidates } from "../../../src/service/retrieval/cross-account-candidate-dedup.js";
import type { MemoryRow, UserMemoryRecord, RecallHit } from "../../../src/types.js";
import { createFailingLlm, createMemoryServiceFixture, LEGACY_TEST_CONFIG } from "../../fixtures/memory-service-fixture.js";

const services = createMemoryServiceFixture();
afterEach(services.cleanup);

const fixtures: Array<{root: string; db: MemoryDb}> = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "recall-refill-"));
  const db = new MemoryDb({ path: join(root, "memory.sqlite") });
  fixtures.push({root, db});
  const repos = new Repositories(db.db);
  const pool = new IndexedCandidatePool({repos, memoryHasImportPipeline: () => false});
  return {root, db, repos, pool};
}
afterEach(() => { for (const {root, db} of fixtures.splice(0)) {db.close(); rmSync(root, {recursive: true, force: true});} });

function memory(id: string, turn = id, overrides: Partial<MemoryRow> = {}): MemoryRow {
  const at = "2026-10-20T00:00:00.000Z";
  return {id, userId: "owner-a", memoryLayer: "L1", memoryType: "LongTermMemory",
    memoryKey: id, status: "activated", visibility: "private", timeline: at,
    memoryValue: "python specialterm", tags: ["python"], contentHash: "same-body", version: 1,
    createdAt: at, updatedAt: at, deletedAt: null,
    info: {turn_id: turn, native_origin_v1: {version: 1, source: "codex", profileId: "default",
      conversationId: "native-conversation", projectId: "project-a", workspaceId: "workspace-a",
      tenantId: null, namespaceKey: null}},
    properties: {internal_info: {memory_layer: "L1", memory_kind: "trace", trace: {
      key: id, turn_id: turn, step_index: 0, sub_step_total: 1, ts: Date.parse(at),
      summary: "python specialterm", userText: "python specialterm", agentText: "python specialterm",
      tags: ["python"], tool_calls: [], reflection: null, value: 0.8, priority: 0.8,
      vec_summary: [1, 0], vec_action: [1, 0]
    }}}, ...overrides};
}
function input(topK = 20, route: "pattern" | "fts" | "vector" | "structural" = "pattern") {
  const compiledQuery = compileRetrievalQuery("python specialterm", null);
  return {userId: "owner-a", layers: ["L1" as const],
    compiledQuery: {...compiledQuery, ftsMatch: route === "fts" ? '"specialterm"' : null,
      patternTerms: route === "pattern" ? ["specialterm"] : [],
      structuralFragments: route === "structural" ? ["specialterm"] : []},
    ...(route === "vector" ? {queryVector: [1, 0]} : {}),
    config: {tier1TopK: topK, tier2TopK: topK, tier3TopK: topK,
      candidatePoolFactor: 1, keywordTopK: topK, tagFilter: "off" as const}};
}
function snapshot(repos: Repositories) {
  return repos.db.prepare("SELECT rowid,* FROM memories ORDER BY id").all();
}

describe("recall source groups and quota refill", () => {
  it.each(["pattern", "fts", "structural", "vector"] as const)("fills 20 unique sources through %s without changing historical rows", async route => {
    const {repos, pool} = fixture();
    repos.db.transaction(() => {
      for (let i=0;i<35;i++) repos.memories.insert(memory(`z-copy-${i}`, "repeated"));
      for (let i=0;i<25;i++) repos.memories.insert(memory(`a-other-${i}`));
    })();
    const before = snapshot(repos);
    const result = await pool.indexedRetrievalCandidatePool(input(20, route));
    expect(result.memories).toHaveLength(20);
    expect(new Set(result.memories.map(row => row.info.turn_id)).size).toBe(20);
    expect(snapshot(repos)).toEqual(before);
  });

  it("continues beyond the 2,000-row vector window and does not report a duplicate-filled window as exhausted", async () => {
    const {repos, pool} = fixture();
    repos.db.transaction(() => {
      for (let i=0;i<20;i++) repos.memories.insert(memory(`other-${i}`));
      for (let i=0;i<2005;i++) repos.memories.insert(memory(`copy-${i}`, "repeated"));
    })();
    const result = await pool.indexedRetrievalCandidatePool(input(20,"vector"));
    expect(result.memories).toHaveLength(20);
    expect(new Set(result.memories.map(row => row.info.turn_id)).size).toBe(20);
  });

  it("returns six sources when the scoped search really contains only six", async () => {
    const {repos, pool} = fixture();
    for(let i=0;i<35;i++) repos.memories.insert(memory(`z-${i}`,"repeated"));
    for(let i=0;i<5;i++) repos.memories.insert(memory(`a-${i}`));
    const result=await pool.indexedRetrievalCandidatePool(input());
    expect(result.memories).toHaveLength(6);
  });

  it("also fills a quota of 30 rather than stopping at the fixed example of 20", async () => {
    const {repos,pool}=fixture();
    for(let i=0;i<35;i++)repos.memories.insert(memory(`z-${i}`,"repeated"));
    for(let i=0;i<35;i++)repos.memories.insert(memory(`a-${i}`));
    const result=await pool.indexedRetrievalCandidatePool(input(30));
    expect(result.memories).toHaveLength(30);
    expect(new Set(result.memories.map(row=>row.info.turn_id)).size).toBe(30);
  });

  it("does not prefer the requesting UID or borrow scores across different content versions", () => {
    const {repos}=fixture();
    const a=memory("a","repeated",{userId:"owner-a",memoryValue:"obsolete",contentHash:"old"});
    const b=memory("b","repeated",{userId:"owner-b"});
    const scores=new Map([[a.id,{fts:0.1}],[b.id,{fts:0.9}]]);
    const result=deduplicateCrossAccountMemoryCandidates({repos,memories:[a,b],preferredUserId:"owner-a",channelScoresByMemory:scores});
    expect(result.memories.map(row=>row.id)).toEqual(["b"]);
    expect(result.channelScoresByMemory.get("b")).toEqual({fts:0.9});
  });

  it("keeps different scope, kind and step separate and never infers provenance from a mutable Session", () => {
    const {repos}=fixture();
    const base=memory("base","repeated");
    const scope=memory("scope","repeated");
    scope.info.native_origin_v1={...(scope.info.native_origin_v1 as object),tenantId:"other"};
    const step=memory("step","repeated");
    step.properties.internal_info.trace={...step.properties.internal_info.trace!,step_index:1};
    const unknown=memory("unknown","repeated",{info:{turn_id:"repeated"}});
    const unknown2=memory("unknown2","repeated",{info:{turn_id:"repeated"}});
    const result=deduplicateCrossAccountMemoryCandidates({repos,memories:[base,scope,step,unknown,unknown2],preferredUserId:"owner-a"});
    expect(result.memories).toHaveLength(5);
  });

  it("repository exclusion stays inside tag and time constraints", () => {
    const {repos}=fixture();
    repos.memories.insert(memory("a"));
    repos.memories.insert(memory("b", "b", {userId:"owner-b",createdAt:"2026-09-01T00:00:00.000Z"}));
    repos.memories.insert(memory("c", "c", {tags:["private"]}));
    const filter={userId:"owner-a",tags:["python"],createdAtGte:"2026-10-20",createdAtLt:"2026-10-21",excludedIds:["a"]};
    expect(repos.memories.searchPatternIds(["specialterm"],filter,20)).toEqual([]);
    expect(repos.memories.searchFtsIds('"specialterm"',filter,20)).toEqual([]);
    expect(repos.memories.searchVectorIds([1,0],"vec_summary",filter,20)).toEqual([]);
  });

  it.each([
    [{deadlineAt: 0}, "deadline"],
    [{maxRows: 0}, "work_budget_limited"],
    [{signal: AbortSignal.abort()}, "cancelled"]
  ] as const)("reports an explicit stop instead of false exhaustion: %s", async (budget, reason) => {
    const {repos,pool}=fixture();
    repos.memories.insert(memory("a"));
    const result=await pool.indexedRetrievalCandidatePool({...input(),budget});
    expect(result.memories).toEqual([]);
    expect(result.diagnostics[0]?.stopReason).toBe(reason);
  });

  it("keeps a healthy route when FTS fails, and records the error", async () => {
    const {repos,pool}=fixture();
    repos.memories.insert(memory("a"));
    vi.spyOn(repos.memories,"searchFtsIds").mockImplementation(()=>{throw new Error("fixture FTS unavailable");});
    const request=input();request.compiledQuery.ftsMatch='"specialterm"';
    const result=await pool.indexedRetrievalCandidatePool(request);
    expect(result.memories.map(row=>row.id)).toEqual(["a"]);
    expect(result.diagnostics.find(route=>route.channel==="fts")?.stopReason).toBe("error");
  });

  it("yields between batches so cancellation can stop further reads and retain verified partial results", async () => {
    const {repos,pool}=fixture();
    for(let i=0;i<35;i++)repos.memories.insert(memory(`z-${i}`,"repeated"));
    for(let i=0;i<25;i++)repos.memories.insert(memory(`a-${i}`));
    const controller=new AbortController();
    const search=repos.memories.searchPatternIds.bind(repos.memories);
    const calls=vi.spyOn(repos.memories,"searchPatternIds").mockImplementation((terms,filter,limit)=>{
      queueMicrotask(()=>controller.abort());
      return search(terms,filter,limit);
    });
    const result=await pool.indexedRetrievalCandidatePool({...input(),budget:{signal:controller.signal}});
    expect(result.memories).toHaveLength(1);
    expect(result.diagnostics[0]?.stopReason).toBe("cancelled");
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("does not repeatedly scan a source when the storage layer makes no progress", async () => {
    const {repos,pool}=fixture();
    repos.memories.insert(memory("a"));
    vi.spyOn(repos.memories,"searchPatternIds").mockImplementation((_terms,_filter,limit)=>
      Array.from({length:limit ?? 20},()=>({id:"a",score:1,channel:"pattern" as const})));
    const result=await pool.indexedRetrievalCandidatePool(input());
    expect(result.memories).toHaveLength(1);
    expect(result.diagnostics[0]?.stopReason).toBe("no_progress");
    expect(result.diagnostics[0]?.rounds).toBe(2);
  });

  it("excludes a recent source even when another copy carries a different raw-turn ID", async () => {
    const {repos,pool}=fixture();
    const a=memory("z-recent","repeated");
    a.info.raw_turn_id="raw-recent";
    repos.memories.insert(a);
    repos.memories.insert(memory("z-copy","repeated"));
    for(let i=0;i<20;i++) repos.memories.insert(memory(`a-${i}`));
    const result=await pool.indexedRetrievalCandidatePool({...input(),excludeTraceRawTurnIds:new Set(["raw-recent"])});
    expect(result.memories).toHaveLength(20);
    expect(result.memories.some(row=>row.info.turn_id==="repeated")).toBe(false);
  });

  it("uses exact capture links across owners without changing lifecycle state", () => {
    const {repos}=fixture();
    const a=memory("a","repeated",{info:{turn_id:"repeated"}});
    const b=memory("b","repeated",{info:{turn_id:"repeated"}});
    for(const owner of ["owner-a","owner-b"]) {
      repos.db.prepare(`INSERT INTO source_turn_captures
        (user_id,source,profile_id,namespace_key,conversation_id,turn_id,content_hash,response_json,started_at,completed_at,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(owner,"codex","default","captured-scope","conversation","repeated","hash",
        JSON.stringify({result:{l1MemoryIds:owner==="owner-a"?["a","b"]:["foreign"]}}),"at","at","at");
    }
    const before=repos.db.prepare("SELECT * FROM source_turn_captures ORDER BY user_id").all();
    const result=deduplicateCrossAccountMemoryCandidates({repos,memories:[a,b],preferredUserId:"owner-b"});
    expect(result.memories).toHaveLength(1);
    const foreign={...b,userId:"owner-c"};
    expect(deduplicateCrossAccountMemoryCandidates({repos,memories:[a,foreign]}).memories).toHaveLength(1);
    const unrelated=memory("unlinked","repeated",{info:{turn_id:"repeated"}});
    expect(deduplicateCrossAccountMemoryCandidates({repos,memories:[a,unrelated]}).memories).toHaveLength(2);
    expect(repos.db.prepare("SELECT * FROM source_turn_captures ORDER BY user_id").all()).toEqual(before);
  });

  it("never enumerates or returns sibling rows outside the route filter", async () => {
    const {repos,pool}=fixture();
    repos.memories.insert(memory("a"));
    repos.memories.insert(memory("b-visible","a"));
    repos.memories.insert(memory("hidden","a",{tags:["hidden"]}));
    const requests:Array<unknown>=[];
    const lookup=repos.memories.recallSourceCandidates.bind(repos.memories);
    vi.spyOn(repos.memories,"recallSourceCandidates").mockImplementation((turn,filter,limit)=>{
      requests.push(filter);return lookup(turn,filter,limit);
    });
    const result=await pool.indexedRetrievalCandidatePool({...input(),tags:["python"]});
    expect(result.memories).toHaveLength(1);
    expect(result.memories[0]?.id).not.toBe("hidden");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(filter=>(filter as {tags:string[]}).tags.includes("python"))).toBe(true);
  });

  it.each(["abort", "deadline"] as const)("stops live L1 refill on %s before any new batch", async mode => {
    const { service } = services.createTestService({ llm: createFailingLlm() });
    const repos = (service as unknown as { repos: Repositories }).repos;
    for (let i = 0; i < 30; i++) {
      const row = memory(`pending-${i}`, undefined, { tags: ["agent-source"] });
      repos.memories.insert(row);
      repos.processing.save({ memoryId: row.id, state: "summary_pending", stage: "summary",
        attemptCount: 0, manualRetryCount: 0, retryAction: "retry", updatedAt: row.updatedAt });
    }
    vi.spyOn(repos.memories, "hasVectorRows").mockReturnValue(false);
    const controller = new AbortController();
    const clock = vi.spyOn(performance, "now").mockReturnValue(10);
    const read = repos.memories.searchFtsIds.bind(repos.memories);
    const batches = vi.spyOn(repos.memories, "searchFtsIds").mockImplementation((...args) => {
      const result = read(...args);
      queueMicrotask(() => {
        if (mode === "abort") controller.abort(new Error("stop refill"));
        else clock.mockReturnValue(110);
      });
      return result;
    });
    const userReads = vi.spyOn(repos.userMemories, "hasRecallVectors");
    try {
      const search = withInteractiveModelRequest(() => service.search({
        namespace: { userId: "owner-a", source: "codex", profileId: "default" },
        query: "python specialterm", layers: ["L1"]
      }), { timeoutMs: 100, signal: controller.signal });
      await expect(search).rejects.toThrow(mode === "abort" ? "stop refill" : RetrievalDeadlineError);
      expect(batches).toHaveBeenCalledOnce();
      expect(userReads).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it("stops user memory paging and later channels on the same cancellation", async () => {
    const { service } = services.createTestService({ llm: createFailingLlm() });
    const repos = (service as unknown as { repos: Repositories }).repos;
    const controller = new AbortController();
    const fts = vi.spyOn(repos.userMemories, "searchFtsIds").mockImplementation((_user, _text, limit) => {
      queueMicrotask(() => controller.abort(new Error("stop user reads")));
      return Array.from({ length: limit }, (_, i) => ({ id: `gone-${i}`, score: 1, channel: "fts" as const }));
    });
    const pattern = vi.spyOn(repos.userMemories, "searchPatternIds");
    const result = withInteractiveModelRequest(() => service.search({
      namespace: { userId: "owner-a", source: "codex", profileId: "default" },
      query: "python specialterm AB-12", layers: ["L1"], limit: 2
    }), { signal: controller.signal });
    await expect(result).rejects.toThrow("stop user reads");
    expect(fts).toHaveBeenCalledOnce();
    expect(pattern).not.toHaveBeenCalled();
  });

  it("fills the public MemoryService search quota and leaves historical rows unchanged", async () => {
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,tier2TopK:20,candidatePoolFactor:1,keywordTopK:20,
        relativeThresholdFloor:0,minRecallScore:0,llmFilterEnabled:false,mmrLambda:1}}};
    const {db,service}=services.createTestService({config,llm:createFailingLlm()});
    const repos=new Repositories(db.db);
    for(let i=0;i<35;i++) repos.memories.insert(memory(`z-${i}`,"repeated"));
    for(let i=0;i<25;i++) repos.memories.insert(memory(`a-${i}`));
    const before=snapshot(repos);
    const result=await service.search({namespace:{userId:"owner-a",source:"codex",profileId:"default"},
      query:"python specialterm",layers:["L1"],limit:20,contextBudget:20000});
    expect(result.hits).toHaveLength(20);
    const byId=new Map(repos.memories.getMany(result.hits.map(hit=>hit.id)).map(row=>[row.id,row]));
    expect(new Set(result.hits.map(hit=>byId.get(hit.id)?.info.turn_id)).size).toBe(20);
    expect(snapshot(repos)).toEqual(before);
    expect(result.status).toContain("user_memory_recall:disabled");
  });

  it("normalizes different copies across rewritten queries before final quota and RRF", async () => {
    const llm=createFailingLlm();
    let rewriteCalls=0;
    vi.spyOn(llm,"completeJson").mockImplementation(async (_messages,options)=>{
      if(options.operation==="retrieval.query_rewrite.v1") {rewriteCalls++;return {queries:["python specialterm","specialterm"]} as never;}
      if(options.operation.includes("query.extract"))return {keywords:["specialterm"]} as never;
      return {} as never;
    });
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,enableQueryRewrite:true,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,tier2TopK:20,candidatePoolFactor:1,keywordTopK:20,
        relativeThresholdFloor:0,minRecallScore:0,llmFilterEnabled:false,mmrLambda:1}}};
    const {db,service}=services.createTestService({config,llm});
    const repos=(service as unknown as {repos:Repositories}).repos;
    repos.memories.insert(memory("000-copy-a","repeated"));
    repos.memories.insert(memory("000-copy-b","repeated",{userId:"owner-b"}));
    for(let i=0;i<25;i++)repos.memories.insert(memory(`other-${i}`));
    vi.spyOn(repos.memories,"searchPatternIds").mockReturnValue([]);
    vi.spyOn(repos.memories,"searchStructuralIds").mockReturnValue([]);
    vi.spyOn(repos.memories,"hasVectorRows").mockReturnValue(false);
    const search=repos.memories.searchFtsIds.bind(repos.memories);
    vi.spyOn(repos.memories,"searchFtsIds").mockImplementation((query,filter,limit,strict)=>
      search(query,{...filter,excludedIds:[...(filter?.excludedIds??[]),query?.includes("python")?"000-copy-b":"000-copy-a"]},limit,strict));
    const before=snapshot(repos);
    const result=await service.search({namespace:{userId:"owner-a",source:"codex",profileId:"default"},query:"python specialterm",layers:["L1"],limit:20});
    expect(result.hits).toHaveLength(20);
    const rows=new Map(repos.memories.getMany(result.hits.map(hit=>hit.id)).map(row=>[row.id,row]));
    expect(new Set(result.hits.map(hit=>rows.get(hit.id)?.info.turn_id)).size).toBe(20);
    expect(rewriteCalls).toBe(1);
    expect(snapshot(repos)).toEqual(before);
    expect(db.db.open).toBe(true);
  });

  it("refills after L1/User Memory merging even when several larger batches add no new final source", async () => {
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,enableUserMemoryRecall:true,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,tier2TopK:20,candidatePoolFactor:1,keywordTopK:20,
        relativeThresholdFloor:0,minRecallScore:0,llmFilterEnabled:false,mmrLambda:1}}};
    const {service}=services.createTestService({config,llm:createFailingLlm()});
    const repos=(service as unknown as {repos:Repositories}).repos;
    for(let i=0;i<60;i++) {
      const row=memory(`000-step-${String(i).padStart(3,"0")}`,"one-turn");
      row.properties.internal_info.source_raw_turn_id="shared-raw";
      row.properties.internal_info.trace={...row.properties.internal_info.trace!,step_index:i,sub_step_total:60};
      repos.memories.insert(row);
    }
    for(let i=0;i<25;i++)repos.memories.insert(memory(`zzz-other-${i}`));
    repos.userMemories.insert({id:"user",userId:"owner-a",sourceTurnId:"shared-raw",sourceTurnRefs:["shared-raw"],
      memoryTypes:["User Fact"],content:"python specialterm",normalizedUserTextHash:"hash",status:"active",
      createdAt:"2026-10-20T00:00:00.000Z",updatedAt:"2026-10-20T00:00:00.000Z"});
    vi.spyOn(repos.memories,"searchPatternIds").mockReturnValue([]);
    vi.spyOn(repos.memories,"searchStructuralIds").mockReturnValue([]);
    vi.spyOn(repos.memories,"hasVectorRows").mockReturnValue(false);
    const before=snapshot(repos);
    const result=await service.search({namespace:{userId:"owner-a",source:"codex",profileId:"default"},query:"python specialterm",layers:["L1"],limit:20,contextBudget:30000});
    expect(result.hits).toHaveLength(20);
    expect(result.hits.filter(hit=>hit.sourceTurnId==="shared-raw")).toHaveLength(1);
    expect(snapshot(repos)).toEqual(before);
  });

  it("uses the source-turn index and preserves rows and rowids when an existing library gains the index", () => {
    const {repos,db,root}=fixture();
    repos.memories.insert(memory("a"));
    repos.db.prepare(`INSERT INTO source_turn_captures(user_id,source,profile_id,namespace_key,conversation_id,turn_id,
      content_hash,response_json,started_at,completed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run("legacy-owner","codex","default","original-scope","conversation","a","hash",JSON.stringify({result:{l1MemoryIds:["a"]}}),"at","at","at");
    const before=snapshot(repos);
    const capturesBefore=repos.db.prepare("SELECT rowid,* FROM source_turn_captures").all();
    repos.db.exec("DROP INDEX idx_memories_recall_turn");
    repos.db.exec("DROP INDEX idx_source_turn_captures_recall_turn");
    db.close();fixtures.pop();
    const reopened=new MemoryDb({path:join(root,"memory.sqlite")});fixtures.push({root,db:reopened});
    const restored=new Repositories(reopened.db);
    expect(snapshot(restored)).toEqual(before);
    expect(restored.db.prepare("SELECT rowid,* FROM source_turn_captures").all()).toEqual(capturesBefore);
    const plan=restored.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM memories WHERE deleted_at IS NULL AND
      COALESCE(json_extract(info_json,'$.turn_id'),json_extract(properties_json,'$.internal_info.trace.turn_id'))=? ORDER BY id`).all("a");
    expect(JSON.stringify(plan)).toContain("idx_memories_recall_turn");
    expect(JSON.stringify(restored.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM source_turn_captures WHERE turn_id=?").all("a")))
      .toContain("idx_source_turn_captures_recall_turn");
  });

  it("refills User Memory after same-turn duplicate expressions without exposing archived rows", async () => {
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,enableUserMemoryRecall:true,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,relativeThresholdFloor:0,minRecallScore:0,llmFilterEnabled:false,mmrLambda:1}}};
    const {service}=services.createTestService({config,llm:createFailingLlm()});
    const repos=(service as unknown as {repos:Repositories}).repos;
    const insert=(id:string,sourceTurnId:string,userId="owner-a")=>repos.userMemories.insert({id,userId,sourceTurnId,
      sourceTurnRefs:[sourceTurnId],memoryTypes:["User Fact"],content:"python specialterm",normalizedUserTextHash:id,
      status:"active",createdAt:"2026-10-20T00:00:00.000Z",updatedAt:"2026-10-20T00:00:00.000Z"});
    for(let i=0;i<35;i++)insert(`000-copy-${i}`,"shared-raw");
    for(let i=0;i<25;i++)insert(`zzz-other-${i}`,`raw-${i}`);
    insert("archived-row","hidden-raw");
    repos.db.prepare("UPDATE user_memories SET status='archived' WHERE id='archived-row'").run();
    vi.spyOn(repos.userMemories,"searchPatternIds").mockReturnValue([]);
    const before=repos.db.prepare("SELECT rowid,* FROM user_memories ORDER BY id").all();
    const result=await service.search({namespace:{userId:"owner-a",source:"codex",profileId:"default"},query:"python specialterm",layers:["L1"],limit:20,contextBudget:30000});
    expect(result.hits).toHaveLength(20);
    expect(new Set(result.hits.map(hit=>hit.sourceTurnId)).size).toBe(20);
    expect(JSON.stringify(result)).not.toContain("archived-row");
    expect(repos.db.prepare("SELECT rowid,* FROM user_memories ORDER BY id").all()).toEqual(before);
  });

  it("runs text routes during embedding and retains original score slots regardless of completion order", async () => {
    const {repos, pool} = fixture();
    repos.memories.insert(memory("match"));
    const events: string[] = [];
    const pattern = repos.memories.searchPatternIds.bind(repos.memories);
    vi.spyOn(repos.memories, "searchPatternIds").mockImplementation((...args) => {
      events.push("text");
      return pattern(...args);
    });
    vi.spyOn(repos.memories, "searchVectorIds").mockImplementation((_vector, field) => {
      events.push(field);
      return [{id:"match", channel:field, score:0.6}];
    });
    let resolve!: (vector: number[]) => void;
    const pendingVector = new Promise<number[]>(done => { resolve = done; });
    const pending = pool.indexedRetrievalCandidatePool({...input(), pendingVector});
    await Promise.resolve();
    expect(events).toEqual(["text"]);
    resolve([1,0]);
    const overlapped = await pending;
    expect(events).toEqual(["text","vec_summary","vec_action"]);
    const reference = await pool.indexedRetrievalCandidatePool({...input(), queryVector:[1,0]});
    expect(overlapped.memories).toEqual(reference.memories);
    expect(overlapped.channelScoresByMemory).toEqual(reference.channelScoresByMemory);
    expect(overlapped.queryVector).toEqual([1,0]);
  });

  it.each(["deadline", "cancel", "failed"] as const)("keeps completed text results and ignores a %s vector", async mode => {
    const {repos, pool} = fixture();
    repos.memories.insert(memory("match"));
    const vectors = vi.spyOn(repos.memories, "searchVectorIds");
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      let resolve!: (vector: number[] | undefined) => void;
      const pendingVector = new Promise<number[] | undefined>(done => {resolve = done;});
      const pending = pool.indexedRetrievalCandidatePool({...input(), pendingVector,
        budget:{deadlineAt:Date.now()+50, signal:controller.signal}});
      await Promise.resolve();
      if (mode === "deadline") await vi.advanceTimersByTimeAsync(51);
      if (mode === "cancel") controller.abort();
      if (mode === "failed") resolve(undefined);
      const result = await pending;
      resolve([1,0]);
      expect(result.queryVector).toBeUndefined();
      expect(result.memories.map(m=>m.id)).toEqual(["match"]);
      expect(vectors).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares the embedding input and deadline across rewrites and never resets either on refill", async () => {
    const {repos} = fixture();
    repos.memories.insert(memory("match"));
    const engine = new RetrievalService({
      repos, config: LEGACY_TEST_CONFIG, queryRewriteEnabled: () => true, memoryHasImportPipeline: () => false
    } as never) as unknown as {
      planQueryRewrite(query:string):Promise<string[]>;
      queryVector(text:string):Promise<number[]>;
      retrieveSearchMemories(input:unknown):Promise<{refill:(n:number)=>Promise<unknown>}>;
      candidatePool:IndexedCandidatePool;
    };
    vi.spyOn(engine,"planQueryRewrite").mockResolvedValue(["specialterm","python"]);
    const embed = vi.spyOn(engine,"queryVector").mockResolvedValue([1,0]);
    const calls = vi.spyOn(engine.candidatePool,"indexedRetrievalCandidatePool");
    const clock = vi.spyOn(Date,"now").mockReturnValue(1000);
    try {
      const result = await engine.retrieveSearchMemories({userId:"owner-a", layers:["L1"], limit:5,
        query:"specialterm", queryVectorText:"python", queryExtract:null, identifierSource:"specialterm", mode:"search"});
      clock.mockReturnValue(2000);
      await result.refill(1);
      expect(embed).toHaveBeenCalledTimes(1);
      expect(calls).toHaveBeenCalledTimes(4);
      expect(calls.mock.calls.map(([request])=>request.budget?.deadlineAt)).toEqual([6000,6000,6000,6000]);
      clock.mockReturnValue(6000);
      await result.refill(1);
      expect(calls).toHaveBeenCalledTimes(4);
    } finally { clock.mockRestore(); }
  });

  it.each(["auto","on","off"] as const)("preserves explicit tags across %s vector routing", async tagFilter => {
    const {repos,pool}=fixture();
    repos.memories.insert(memory("allowed"));
    repos.memories.insert(memory("other", "other", {tags:["other"]}));
    const request=input(20,"vector");
    request.compiledQuery.tags=["missing"];
    const search=vi.spyOn(repos.memories,"searchVectorIds");
    const result=await pool.indexedRetrievalCandidatePool({...request, tags:["python"], config:{...request.config,tagFilter}});
    expect(result.memories.map(row=>row.id)).toEqual(tagFilter==="on" ? [] : ["allowed"]);
    expect(search.mock.calls.map(call=>call[1])).toEqual(tagFilter==="auto" ?
      ["vec_summary","vec_action","vec_summary"] : ["vec_summary","vec_action"]);
    expect(search.mock.calls.every(call=>call[2]?.tags?.[0]==="python")).toBe(true);
  });

  it("does not broaden auto-tag vector fallback when one tagged field has results", async () => {
    const {repos,pool}=fixture();
    repos.memories.insert(memory("tagged"));
    const request=input(20,"vector");request.compiledQuery.tags=["python"];
    const search=vi.spyOn(repos.memories,"searchVectorIds").mockImplementation((_query,field,_filter,_limit,options)=>
      field==="vec_action" && options?.anyOfTags?.includes("python") ? [{id:"tagged",score:0.9,channel:field}] : []);
    const result=await pool.indexedRetrievalCandidatePool({...request,config:{...request.config,tagFilter:"auto"}});
    expect(result.memories.map(row=>row.id)).toEqual(["tagged"]);
    expect(search.mock.calls.every(call=>call[4]?.anyOfTags?.includes("python"))).toBe(true);
  });

  it("continues repair's 500-row candidate scan past a duplicate-filled batch", async () => {
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,relativeThresholdFloor:0,minRecallScore:0}}};
    const {service}=services.createTestService({config,llm:createFailingLlm()});
    const repos=(service as unknown as {repos:Repositories}).repos;
    const session=service.openSession({namespace:{userId:"owner-a",source:"codex",profileId:"default"}});
    for(let i=0;i<505;i++)repos.memories.insert(memory(`z-copy-${i}`,"repeated"));
    for(let i=0;i<10;i++)repos.memories.insert(memory(`a-other-${i}`));
    const before=snapshot(repos);
    const result=await service.repairSuggestion({sessionId:session.sessionId,issue:"python specialterm"});
    const rows=repos.memories.getMany(result.sourceMemoryIds);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map(row=>row.info.turn_id)).size).toBe(5);
    expect(snapshot(repos)).toEqual(before);
  });

  it.each(["delete","edit"] as const)("rechecks selected bodies after the filter yields to a concurrent %s", async change => {
    const llm=createFailingLlm();
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,relativeThresholdFloor:0,minRecallScore:0,llmFilterEnabled:true}}};
    const {db,service}=services.createTestService({config,llm});
    const repos=new Repositories(db.db);
    repos.memories.insert(memory("victim"));
    vi.spyOn(llm,"completeJson").mockImplementation(async (_messages,options)=>{
      if(options.operation.includes("query.extract"))return {keywords:["specialterm"]} as never;
      if(options.operation.includes("retrieval.filter")) {
        await Promise.resolve();
        if(change==="delete")repos.memories.softDelete("victim");
        else repos.memories.update({...repos.memories.get("victim")!,memoryValue:"edited while filtering",version:2});
        return {selected:[1]} as never;
      }
      throw new Error("unexpected fixture operation: "+options.operation);
    });
    const result=await service.search({namespace:{userId:"owner-a",source:"codex",profileId:"default"},query:"python specialterm",layers:["L1"],limit:1});
    expect(result.hits).toEqual([]);
    expect(result.status).toContain("recall_refill:concurrent_change");
    expect(JSON.stringify(result.injectedContext)).not.toContain("python specialterm");
    // Panel logs hide removed evidence; inspect the internal retrieval receipt.
    const log=repos.runtime.listApiLogs({toolNames:["memory_search"],limit:1}).logs[0];
    const stats=JSON.parse(log!.outputJson).stats;
    expect(stats.concurrentChangeDropped).toBe(1);
    expect(stats.llmFilter.dropped).toBe(0);
    expect(stats.llmFilter.kept).toBe(1);
  });
  it.each(["same", "same-tenant", "host", "tenant", "forged", "edited", "conflict"] as const)("verifies historical namespace aliases with %s evidence", scenario => {
    const {repos}=fixture();
    const rows: MemoryRow[]=[];
    for (let i=0;i<2;i++) {
      const owner=`legacy-${i}`;
      const host=scenario === "host" ? `host-${i}` : "host";
      const uri="file:///tmp/recall-workspace";
      const workspace=sha256Hex(`${owner}\0local\0${host}\0${uri}`);
      const project=scenario === "forged" ? `unverified-${i}` : `ws_${workspace}`;
      const tenant=scenario === "tenant" ? `tenant-${i}` : scenario === "same-tenant" ? "same-tenant" : null;
      const namespace=stableHash({tenantId:tenant,projectId:project,workspaceId:workspace});
      repos.db.prepare(`INSERT INTO sessions(id,user_id,project_id,source,profile_id,workspace_id,meta_json,opened_at,last_seen_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(`session-${i}`,owner,project,"codex","default",workspace,
          JSON.stringify({workspace_uri:scenario === "edited" ? "file:///tmp/changed" : uri,workspace_host_id:host}),"at","at","at");
      const row=memory(`copy-${i}`,"same-native-turn",{userId:"__memmy_device_memory__",info:{turn_id:"same-native-turn",tenant_id:tenant}});
      repos.memories.insert(row);rows.push(row);
      repos.db.prepare(`INSERT INTO source_turn_captures(user_id,source,profile_id,namespace_key,conversation_id,turn_id,
        content_hash,response_json,started_at,completed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(owner,"codex","default",namespace,"native-conversation","same-native-turn","hash",
          JSON.stringify({result:{l1MemoryIds:[row.id]}}),"at","at","at");
    }
    if(scenario === "conflict") repos.db.prepare(`INSERT INTO source_turn_captures
      (user_id,source,profile_id,namespace_key,conversation_id,turn_id,content_hash,response_json,raw_turn_id,started_at,completed_at,created_at)
      SELECT 'third-owner',source,profile_id,'conflicting-scope',conversation_id,turn_id,content_hash,response_json,
        raw_turn_id,started_at,completed_at,created_at FROM source_turn_captures WHERE user_id='legacy-0'`).run();
    const tables=["memories","source_turn_captures","sessions"];
    const snapshotAll=()=>tables.map(table=>repos.db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all());
    const before=snapshotAll();
    const result=deduplicateCrossAccountMemoryCandidates({repos,memories:rows});
    expect(result.memories).toHaveLength(scenario === "same" || scenario === "same-tenant" ? 1 : 2);
    expect(snapshotAll()).toEqual(before);
  });

  it.each(["fts","pattern","vec"] as const)("refills User Memory beyond 2,000 expressions using %s", async route => {
    const {repos}=fixture();
    const insert=(id:string,turn:string,content="python specialterm py",types:UserMemoryRecord["memoryTypes"]=["User Fact"])=>
      repos.userMemories.insert({id,userId:"owner-a",sourceTurnId:turn,sourceTurnRefs:[turn],memoryTypes:types,content,
        normalizedUserTextHash:id,status:"active",createdAt:"2026-10-20",updatedAt:"2026-10-20",embedding:route === "vec" ? (turn === "same-turn" ? [1,0] : [0.9,0.1]) : undefined});
    repos.db.transaction(()=>{
      for(let i=0;i<2005;i++)insert(`z-copy-${i}`,"same-turn");
      for(let i=0;i<20;i++)insert(`a-other-${i}`,`other-${i}`);
      insert("different-fact","same-turn","python specialterm py other fact");
      insert("different-type","same-turn","python specialterm py",["User Directive"]);
    })();
    if(route !== "fts") vi.spyOn(repos.userMemories,"searchFtsIds").mockReturnValue([]);
    if(route !== "pattern") vi.spyOn(repos.userMemories,"searchPatternIds").mockReturnValue([]);
    const engine=new RetrievalService({repos,config:LEGACY_TEST_CONFIG} as never) as unknown as {
      retrieveUserMemories(input:unknown):Promise<{hits:RecallHit[];diagnostics:Array<{stopReason:string}>}>;
      queryVector(input:string):Promise<number[]>;
    };
    vi.spyOn(engine,"queryVector").mockResolvedValue([1,0]);
    const before=repos.db.prepare("SELECT rowid,* FROM user_memories ORDER BY id").all();
    expect(repos.userMemories.listActive("owner-a")).toHaveLength(2000);
    const result=await engine.retrieveUserMemories({userId:"owner-a",query:"py specialterm",queryVectorText:"python specialterm",queryExtract:null,limit:30});
    expect(result.hits).toHaveLength(23);
    expect(result.hits.filter(hit=>hit.sourceTurnId === "same-turn")).toHaveLength(3);
    expect(result.diagnostics.every(item=>item.stopReason === "scope_exhausted")).toBe(true);
    expect(repos.db.prepare("SELECT rowid,* FROM user_memories ORDER BY id").all()).toEqual(before);
  });

  it("continues vector scanning past a full incompatible User Memory window", async () => {
    const {repos}=fixture();
    repos.db.transaction(()=>{
      for(let i=0;i<2025;i++)repos.userMemories.insert({id:`${i<20 ? "a-valid" : "z-invalid"}-${i}`,userId:"owner-a",
        sourceTurnId:`turn-${i}`,sourceTurnRefs:[],memoryTypes:["User Fact"],content:"unrelated",normalizedUserTextHash:`${i}`,
        status:"active",createdAt:"at",updatedAt:"at",embedding:i<20 ? [1,0] : [1,0,0]});
    })();
    const engine=new RetrievalService({repos,config:LEGACY_TEST_CONFIG} as never) as unknown as {
      retrieveUserMemories(input:unknown):Promise<{hits:RecallHit[];diagnostics:Array<{stopReason:string;rounds:number}>}>;
      queryVector(input:string):Promise<number[]>;
    };
    vi.spyOn(engine,"queryVector").mockResolvedValue([1,0]);
    const result=await engine.retrieveUserMemories({userId:"owner-a",query:"python specialterm",queryVectorText:"python specialterm",queryExtract:null,limit:20});
    expect(result.hits).toHaveLength(20);
    expect(result.hits.every(hit=>hit.id.startsWith("a-valid"))).toBe(true);
    expect(result.diagnostics.find(item=>item.stopReason === "target_met")?.rounds).toBeGreaterThan(1);
  });

  it.each(["reserve", "refill"] as const)("replaces a concurrently deleted hit from %s without another model call", async mode => {
    const config={...LEGACY_TEST_CONFIG,algorithm:{...LEGACY_TEST_CONFIG.algorithm,
      retrieval:{...LEGACY_TEST_CONFIG.algorithm.retrieval,relativeThresholdFloor:0,minRecallScore:0,llmFilterEnabled:false,mmrLambda:1}}};
    const {service}=services.createTestService({config,llm:createFailingLlm()});
    const repo=(service as unknown as {repos:Repositories}).repos;
    repo.memories.insert(memory("first"));repo.memories.insert(memory("second"));repo.memories.insert(memory("third"));
    const retrieval=(service as unknown as {retrieval:{filterRecallHits(query:{original:string;resolved:string},hits:RecallHit[]):Promise<{hits:RecallHit[];status:string[]}>}}).retrieval;
    let deleted="";
    const filter=vi.spyOn(retrieval,"filterRecallHits").mockImplementation(async (_query,hits)=>{
      deleted=hits[0]!.id;repo.memories.softDelete(deleted);
      await Promise.resolve();
      return {hits:mode === "reserve" ? hits : hits.slice(0,1),status:["llm_filter:disabled"]};
    });
    const search=vi.spyOn(repo.memories,"searchFtsIds");
    const result=await service.search({namespace:{userId:"owner-a",source:"codex",profileId:"default"},query:"python specialterm",layers:["L1"],limit:1});
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.id).not.toBe(deleted);
    expect(result.sourceMemoryIds).not.toContain(deleted);
    expect(filter).toHaveBeenCalledTimes(1);
    expect(result.status).toContain("recall_refill:concurrent_change");
    if(mode === "refill")expect(search.mock.calls.length).toBeGreaterThan(1);
  });

  it.each(["error","no_progress"] as const)("reports User Memory %s independently of a healthy route", async mode=>{
    const {repos}=fixture();
    repos.userMemories.insert({id:"user",userId:"owner-a",sourceTurnId:"raw",sourceTurnRefs:[],memoryTypes:["User Fact"],
      content:"py specialterm",normalizedUserTextHash:"hash",status:"active",createdAt:"at",updatedAt:"at"});
    vi.spyOn(repos.userMemories,"searchFtsIds").mockImplementation((_user,_query,limit)=>{
      if(mode === "error") throw new Error("fixture FTS failure");
      return Array.from({length:limit},()=>({id:"user",score:1,channel:"fts" as const}));
    });
    const engine=new RetrievalService({repos,config:LEGACY_TEST_CONFIG} as never) as unknown as {
      retrieveUserMemories(input:unknown):Promise<{hits:RecallHit[];diagnostics:Array<{channel:string;stopReason:string}>}>;
    };
    const result=await engine.retrieveUserMemories({userId:"owner-a",query:"py specialterm",queryVectorText:"py specialterm",queryExtract:null,limit:20});
    expect(result.hits.map(hit=>hit.id)).toEqual(["user"]);
    expect(result.diagnostics.find(item=>item.channel === "fts")?.stopReason).toBe(mode);
    expect(result.diagnostics.find(item=>item.channel === "pattern")?.stopReason).toBe("scope_exhausted");
  });

  it("reads a frozen raw-turn origin across owners and ignores a mismatched raw turn",()=>{
    const {repos}=fixture();
    repos.db.prepare(`INSERT INTO sessions(id,user_id,source,profile_id,opened_at,last_seen_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
      .run("raw-session","old-owner","codex","default","at","at","at");
    const origin=memory("origin").info.native_origin_v1;
    repos.db.prepare(`INSERT INTO raw_turns(id,session_id,turn_id,user_id,message_payload_json,created_at) VALUES (?,?,?,?,?,?)`)
      .run("raw-origin","raw-session","same-turn","old-owner",JSON.stringify({native_origin_v1:origin}),"at");
    const make=(id:string,turn="same-turn")=>memory(id,turn,{userId:"__memmy_device_memory__",info:{turn_id:turn,raw_turn_id:"raw-origin"}});
    const before=repos.db.prepare("SELECT rowid,* FROM raw_turns").all();
    expect(deduplicateCrossAccountMemoryCandidates({repos,memories:[make("a"),make("b")]}).memories).toHaveLength(1);
    expect(deduplicateCrossAccountMemoryCandidates({repos,memories:[make("a"),make("b","another-turn")]}).memories).toHaveLength(2);
    expect(repos.db.prepare("SELECT rowid,* FROM raw_turns").all()).toEqual(before);
  });

});

describe("pending recall across async boundaries", () => {
  it.each(["dispatch", "model"] as const)("does not leak a vector-only delta during %s", async stage => {
    const config = structuredClone(LEGACY_TEST_CONFIG);
    config.algorithm.enableQueryRewrite = false;
    Object.assign(config.algorithm.retrieval, {
      llmFilterEnabled:true, llmFilterMinCandidates:1, minRecallScore:0, relativeThresholdFloor:0
    });
    let hold!: () => void;
    let held = false;
    const prompts: string[] = [];
    const llm = createFailingLlm();
    llm.completeJson = async <T>(messages: unknown, options: {operation:string; onInputPrepared?: () => void}) => {
      if (!options.operation.includes("filter")) return {queryVecText:"python specialterm",keywords:["specialterm"]} as T;
      if (stage === "dispatch" && !held) hold();
      options.onInputPrepared?.();
      prompts.push(JSON.stringify(messages));
      if (stage === "model" && !held) hold();
      return {selected:[1,2]} as T;
    };
    const {service, db} = services.createTestService({config,llm});
    const repos = new Repositories(db.db);
    for (const id of ["healthy","blocked"]) {
      const item = memory(id);
      const trace = item.properties.internal_info.trace as Record<string,unknown>;
      item.memoryValue = "python specialterm " + id + "-evidence";
      trace.summary = trace.userText = trace.agentText = item.memoryValue;
      repos.memories.insert(item);
    }
    hold = () => {
      expect(db.db.inTransaction).toBe(false);
      db.db.exec("INSERT INTO recall_pending_v1 VALUES('blocked',0)");
      held = true;
    };
    const result = await service.search({
      namespace:{userId:"owner-a",source:"codex",profileId:"default"},
      query:"python specialterm",layers:["L1"],limit:5,includeInjectedContext:true
    });
    expect(held).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.includes("blocked-evidence")).toBe(stage === "model");
    expect(result.hits.map(hit => hit.id)).toEqual(["healthy"]);
    expect(result.candidateMemoryIds).not.toContain("blocked");
    expect(result.sourceMemoryIds).toEqual(["healthy"]);
    expect(result.injectedContext.markdown).not.toContain("blocked-evidence");
    expect(repos.runtime.getRecallEvent(result.searchEventId)?.candidateMemoryIds).not.toContain("blocked");
  });
});
