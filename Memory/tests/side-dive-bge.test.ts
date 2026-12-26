import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { SideDiveVectorCache } from "../src/storage/side-dive-vector-cache.js";
import { Repositories } from "../src/storage/repositories.js";
import { SideDiveIndex } from "../src/service/retrieval/side-dive-index.js";
import { SideDiveBuildPace } from "../src/service/retrieval/side-dive-build-pace.js";
import * as model from "../src/model/embedder.js";
import { passages } from "../src/service/retrieval/side-dive-passages.js";
import { fuse, validRecheck } from "../src/service/retrieval/side-dive-recall.js";
import { createMemoryServiceFixture, createBatchReflectionLlm } from "./fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
const tokenizer = {
  encode: (text: string) => [101, ...Array.from(text, () => 1), 102],
  normalizer: (s: string) => s,
  pre_tokenizer: (s: string) => Array.from(s),
  model: (words: string[]) => words,
};
afterEach(async () => { await fixture.cleanup(); vi.restoreAllMocks(); });

function setup() {
  const { service, db, root } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
  const v = [1, ...Array(511).fill(0)] as number[];
  const encode = vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(v);
  vi.spyOn(model, "sideDiveTokenizer").mockResolvedValue(tokenizer);
  const build = vi.spyOn(model, "embedSideDivePassages").mockImplementation(async texts => texts.map(() => Float32Array.from(v)));
  const put = db.db.prepare(`INSERT INTO memories(id,timeline,user_id,agent_id,memory_value,properties_json,
    info_json,memory_layer,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const insert = (id: string, meta: Record<string, unknown>, text = "正文就绪", layer = "L1", info = {}) => {
    const at = new Date().toISOString();
    put.run(id, at, "__memmy_device_memory__", "unit", text, JSON.stringify({ internal_info: meta }),
      JSON.stringify(info), layer, at, at);
  };
  const start = async (count: number) => {
    service.startSideDiveIndex(join(root, "bge"));
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ state: "ready", indexed: count, total: count }));
  };
  return { service, db: db.db, insert, start, encode, build };
}

describe("SideDive build scheduling", () => {
  it("keeps status reads passive and builds four segments per batch without a session", async () => {
    const { service, insert, build, encode } = setup();
    insert("long", { memory_kind: "trace", trace: { agentText: "杉".repeat(3800) } });
    for (let i = 0; i < 4; i++) expect(service.sideDiveIndexStatus()).toEqual({ state: "loading", percent: 0 });
    expect(encode).not.toHaveBeenCalled();
    const poll = setInterval(() => service.sideDiveIndexStatus(), 1);
    try {
      service.prepareSideDive();
      await vi.waitFor(() => expect(service.sideDiveIndexStatus()).toEqual({ state: "ready", percent: 100 }));
      expect(build.mock.calls.map(([texts]) => texts.length)).toEqual([4, 4, 2]);
    } finally { clearInterval(poll); }
  });

  it("counts a multi-field memory once, excludes prebuild work and rolls back progress on failure", () => {
    const cache = new SideDiveVectorCache();
    const add = (id: string, eligible: boolean) => cache.sync(id, {
      id, eligible, source: "test", createdAt: "", updatedAt: "",
      fields: ["summary", "agentText"].map(fieldType => ({ fieldType, fingerprint: fieldType, text: "项目" })),
    }, "v1", 1, () => []);
    const parts = [{ start: 0, end: 2, fingerprint: "hash", vector: new Float32Array(512) }];
    try {
      cache.write(() => { add("trace", true); add("later", false); });
      expect(cache.counts()).toMatchObject({ total: 1, indexed: 0, prebuilt: 0 });
      const before = cache.remainingWork();
      const [a, b, c, d] = cache.jobs(false);
      cache.write(() => { cache.commit(a!, parts); });
      expect(cache.counts()).toMatchObject({ indexed: 0, eligibleSegments: 1 });
      expect(cache.remainingWork()).toBe(before / 2);
      expect(() => cache.write(() => { cache.commit(b!, parts); throw Error("rollback"); })).toThrow("rollback");
      expect(cache.counts()).toMatchObject({ indexed: 0, eligibleSegments: 1 });
      expect(cache.remainingWork()).toBe(before / 2);
      cache.write(() => { for (const job of [b!, c!, d!, d!]) cache.commit(job, parts); });
      expect(cache.counts()).toMatchObject({ indexed: 1, prebuilt: 1, segments: 4, eligibleSegments: 2 });
      expect(cache.remainingWork()).toBe(0);
      cache.write(() => cache.clear("trace"));
      expect(cache.counts()).toMatchObject({ total: 0, indexed: 0, eligibleSegments: 0 });
    } finally { cache.close(); }
  });

  it("continues through repeated heartbeats, then restores four on lease expiry inside a long field", async () => {
    const { service, insert, build } = setup();
    insert("long", { memory_kind: "trace", trace: { agentText: "树".repeat(3800) } });
    let offset = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
    build.mockImplementation(async texts => {
      if (build.mock.calls.length <= 4) {
        offset += 2000;
        expect(service.prepareSideDive(true).indexed).toBe(0);
      } else offset += 8100;
      return texts.map(() => new Float32Array(512));
    });
    service.prepareSideDive(true);
    await vi.waitFor(() => expect(service.sideDiveIndexStatus().state).toBe("ready"));
    expect(build.mock.calls.map(([texts]) => texts.length)).toEqual([1, 1, 1, 1, 1, 4, 1]);
  });

  it("yields between batches until both foreground requests finish, then resumes the same field", async () => {
    const { db, insert, build } = setup();
    insert("long", { memory_kind: "trace", trace: { agentText: "叶".repeat(3800) } });
    const index = new SideDiveIndex(new Repositories(db), "__memmy_device_memory__", () => true);
    let a: () => void, b: () => void;
    build.mockImplementationOnce(async texts => {
      a = index.begin();
      b = index.begin();
      return texts.map(() => new Float32Array(512));
    });
    try {
      index.prepare();
      await vi.waitFor(() => expect(index.buildProgress().state).toBe("paused"));
      a!();
      await new Promise(resolve => setTimeout(resolve, 140));
      expect(build).toHaveBeenCalledOnce();
      expect(index.buildProgress()).toMatchObject({ state: "paused", percent: 0 });
      b!();
      expect(index.buildProgress().state).toBe("paused");
      await vi.waitFor(() => expect(index.buildProgress().state).toBe("ready"));
      expect(build.mock.calls.map(([texts]) => texts.length)).toEqual([4, 1, 1, 1, 1, 1, 1]);
      expect(index.prepare()).toMatchObject({ indexed: 1, eligibleSegments: 10, failed: 0 });
    } finally { index.close(); }
  });

  it("estimates from active work only, re-learns after batch changes and resets on restart", () => {
    const pace = new SideDiveBuildPace();
    pace.resume(4, 0);
    pace.commit(1500, 1500);
    expect(pace.seconds(4, 60000)).toBeUndefined();
    pace.pause(1600);
    pace.resume(4, 21600);
    pace.commit(1500, 23000);
    expect(pace.seconds(4, 60000)).toBe(60);
    expect(pace.seconds(4, 0)).toBeUndefined();
    pace.commit(3000, 24500);
    expect(pace.seconds(4, 60000)).toBe(47);
    pace.resume(1, 25000);
    expect(pace.seconds(1, 60000)).toBeUndefined();
    pace.commit(750, 26500);
    pace.commit(750, 28000);
    expect(pace.seconds(1, 60000)).toBe(120);
    pace.reset();
    expect(pace.seconds(1, 60000)).toBeUndefined();
  });
});

describe("SideDive BGE source boundaries", () => {
  it.each([[448, 1], [449, 2], [864, 2], [865, 3], [900, 3]])("maps %i tokens back to UTF-16 offsets", (count, parts) => {
    const text = ("文a🙂" + "号".repeat(5)).repeat(120);
    const body = Array.from(text).slice(0, count).join("");
    const spans = passages(body, tokenizer);
    expect(spans).toHaveLength(parts);
    for (const [i, span] of spans.entries()) {
      expect(body.slice(span.start, span.end)).toBe(Array.from(body).slice(i * 416, i * 416 + 448).join(""));
    }
    expect(spans.at(-1)?.end).toBe(body.length);
  });

  it("aggregates by entity before RRF and admits a semantic-only result", () => {
    const hits = Array.from({ length: 30 }, (_, i) => ({ id: "item" + Math.max(0, i - 20), distance: i / 40,
      start: i * 416, end: i * 416 + 448, fieldType: "summary", fingerprint: "test" }));
    const { ids, dense } = fuse([{ id: "item2", score: 5 }], hits);
    expect(dense).toHaveLength(8);
    expect(ids[0]).toBe("item2");
    expect(ids).toContain("item7");
    expect(ids).not.toContain("item8");
  });

  it("indexes the complete final reply with the prompt and summary and checks current permission on pages", async () => {
    const { service, insert, db, start, encode, build } = setup();
    insert("trace_a", { memory_kind: "trace", trace: { userText: "继续吧", summary: "银杉项目的交付记录",
      agentText: "过程播报", finalAnswer: "内容".repeat(870) + "银杉正式交付凭据为紫藤。",
      tool_calls: [{ result: "工具原文" }], reflection: "内部复盘" } });
    await start(1);
    const source = build.mock.calls.flatMap(([texts]) => texts).join("");
    expect(source).toContain("继续吧");
    expect(source).toContain("银杉项目");
    expect(source).toContain("交付凭据");
    expect(source).not.toMatch(/过程播报|内部复盘|工具原文/);
    const { references, metrics: m } = await service.sideDiveRecall("银杉 正式交付凭据");
    const hit = references.findIndex(s => s.includes("紫藤"));
    expect(hit).toBeGreaterThanOrEqual(0);
    const key = "hit" + (hit + 1);
    expect(m![key + "FieldType"]).toBe("agentText");
    const page = [{ id: "trace_a", fieldType: "agentText", fingerprint: String(m![key + "Fingerprint"]),
      start: Number(m![key + "Start"]), end: Number(m![key + "End"]) }];
    expect(validRecheck(page)).toBe(true);
    encode.mockClear();
    const read = async () => (await service.sideDiveRecall("银杉", undefined, page)).references;
    expect(await read()).toEqual([references[hit]]);
    db.prepare("UPDATE memories SET visibility='session' WHERE id='trace_a'").run();
    expect(await read()).toEqual([]);
    db.prepare("UPDATE memories SET visibility='private', properties_json=json_set(properties_json, '$.internal_info.trace.finalAnswer', '新内容') WHERE id='trace_a'").run();
    expect(await read()).toEqual([]);
    db.prepare("DELETE FROM memories WHERE id='trace_a'").run();
    expect(await read()).toEqual([]);
    expect(encode).not.toHaveBeenCalled();
  });

  it("uses only processed Computer History and excludes prebuilt vectors from rankings and counts", async () => {
    const { service, start, insert } = setup();
    for (const [source, status] of [["computer_history", "processed"], ["other", "processed"],
      ["computer_history", "failed"], ["computer_history", "pending"]] as const) {
      insert(source + status, { memory_kind: "observed_activity", external_evidence: { source, attachment: "截图内容" },
        observation_memory: { status, schema_version: 1 } }, "电子票据" + source + status, "L1",
        { title: "钉钉", summary: "打开了文件" });
    }
    insert("policy", { memory_kind: "policy" }, "电子票据预建", "L2");
    await start(1);
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ prebuilt: 1, eligibleSegments: 1, segments: 2 }));
    const { references, metrics } = await service.sideDiveRecall("之前发票在哪");
    expect(metrics).toMatchObject({ dense: 1, keywords: 0, hit1Source: "computer_history", hit1FieldType: "observation" });
    expect(references).toEqual(["钉钉 打开了文件 电子票据computer_historyprocessed"]);
  });

  it("revokes unavailable processing states immediately and recovers a text-only record with no general vector", async () => {
    const { service, db, start, insert } = setup();
    insert("pending", { memory_kind: "trace", plugin_algorithm: "memory.add.import_async.v1", trace: { userText: "白杨会议" } });
    const statement = db.prepare(`INSERT OR REPLACE INTO memory_processing_state(memory_id,state,stage,updated_at)
      VALUES('pending',?,?,?)`);
    statement.run("summary_pending", "summary", new Date().toISOString());
    await start(0);
    expect((await service.sideDiveRecall("白杨")).references).toEqual([]);
    statement.run("ready_text_only", "embedding", new Date().toISOString());
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 6_000);
    expect((await service.sideDiveRecall("白杨")).references).toEqual(["白杨会议"]);
    statement.run("summarizing", "summary", new Date().toISOString());
    expect((await service.sideDiveRecall("白杨")).references).toEqual([]);
  });

  it("reconciles a pruned change stream and isolates the next database generation", async () => {
    const { service, db, start, insert } = setup();
    insert("before", { memory_kind: "trace", trace: { userText: "月桂交接文档" } });
    await start(1);
    db.exec("DELETE FROM memories WHERE id='before'");
    insert("after", { memory_kind: "trace", trace: { userText: "栀子交接文档" } });
    db.exec("DELETE FROM source_changes; UPDATE source_change_state SET floor=seq");
    expect((await service.sideDiveRecall("栀子交接")).references).toEqual(["栀子交接文档"]);
    expect(service.prepareSideDive()).toMatchObject({ total: 1, eligibleSegments: 0 });
    db.exec("UPDATE source_change_state SET generation=generation+1");
    db.exec("DELETE FROM memories WHERE id='after'");
    expect((await service.sideDiveRecall("栀子交接")).references).toEqual([]);
    expect(service.prepareSideDive()).toMatchObject({ total: 0, eligibleSegments: 0 });
    expect(db.prepare("SELECT MAX(version) v FROM schema_migrations").get()).toEqual({ v: 16 });
  });

  it("keeps BGE failure private, serves keywords and retries only the failed field", async () => {
    const { service, db, insert, build } = setup();
    insert("retry", { memory_kind: "trace", trace: { userText: "紫藤项目验收清单" } });
    const snapshot = () => db.prepare("SELECT * FROM memories WHERE id='retry'").get();
    const original = snapshot();
    build.mockRejectedValueOnce(new Error("simulated unavailable local encoder"));
    service.prepareSideDive();
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ total: 1, indexed: 0, failed: 1, pending: 0 }));
    expect(service.sideDiveIndexStatus()).toEqual({ state: "retrying", percent: 0 });
    expect((await service.sideDiveRecall("紫藤项目验收")).references).toEqual(["紫藤项目验收清单"]);
    expect(snapshot()).toEqual(original);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    await service.sideDiveRecall("紫藤项目验收");
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ indexed: 1, failed: 0, pending: 0 }));
    expect(build).toHaveBeenCalledTimes(2);
    expect(snapshot()).toEqual(original);
  });
});
