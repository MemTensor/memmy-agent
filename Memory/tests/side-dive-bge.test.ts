import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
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
    expect((await service.sideDiveRecall("紫藤项目验收")).references).toEqual(["紫藤项目验收清单"]);
    expect(snapshot()).toEqual(original);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    await service.sideDiveRecall("紫藤项目验收");
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ indexed: 1, failed: 0, pending: 0 }));
    expect(build).toHaveBeenCalledTimes(2);
    expect(snapshot()).toEqual(original);
  });
});
