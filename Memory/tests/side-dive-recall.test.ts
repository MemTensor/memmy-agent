import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MEMMY_CONFIG } from "../src/config/index.js";
import { createMemoryHttpServer, closeMemoryHttpServer } from "../src/server/http.js";
import * as model from "../src/model/embedder.js";
import { buildRecallIndexBatch } from "../src/storage/recall-index.js";
import { MemoryRepository, Repositories } from "../src/storage/repositories.js";
import { MemoryDb } from "../src/storage/db.js";
import { passages, referenceWindow, referenceLimit } from "../src/service/retrieval/side-dive-passages.js";
import { createMemoryServiceFixture, createBatchReflectionLlm, settleCaptureWork } from "./fixtures/memory-service-fixture.js";

const tokenizer = {
  encode: (text: string) => [...text].map(() => 1),
  normalizer: (text: string) => text,
  pre_tokenizer: (text: string) => [...text],
  model: (words: string[]) => words,
};
beforeEach(() => { vi.spyOn(model, "sideDiveTokenizer").mockResolvedValue(tokenizer); });
const fixture = createMemoryServiceFixture();
afterEach(async () => {
  await fixture.cleanup();
  vi.restoreAllMocks();
});

describe("SideDive realtime references", () => {
  it.each(["SideDive", "sky-dive"])("returns SideDive as the source of %s task evidence", async source => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const row = service.addMemory({ source, adapterId: source, layer: "L1", content: "## user\n同步白桦项目的交接记录" });
    await settleCaptureWork(service);
    const { metrics } = await service.sideDiveRecall("白桦项目 交接记录");
    expect(metrics).toMatchObject({ hit1Id: row.id, hit1Source: "SideDive" });
  });

  it("returns the complete request after an attachment header and only emits locations as metadata", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const heading = "# Files mentioned by the user: ## 1224.txt: /Users/example/Downloads/1224.txt ## My request: ";
    const request = "唐波的调研方向。" + "这是早期记录。".repeat(80) + "最后验证向量检索的目标是 10ms。";
    const row = service.addMemory({ content: "## user\n" + heading + request, source: "codex", layer: "L1" });
    await settleCaptureWork(service);
    const { references, metrics } = await service.sideDiveRecall("唐波 调研方向 向量检索");
    expect(references).toEqual([request]);
    expect(metrics).toMatchObject({ hit1Id: row.id, hit1AttachmentName: "1224.txt", hit1Start: heading.length, hit1End: heading.length + request.length });
    expect(JSON.stringify(metrics)).not.toMatch(/早期记录|Users|Downloads/);
  });

  it("scores the tail, restores all passages, invalidates a tail edit and keeps a bounded keyword fallback", async () => {
    const { service, root, db } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const directory = join(root, "side-dive");
    const q = [1, ...Array(511).fill(0)] as number[];
    const vector = vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(q);
    const encode = vi.spyOn(model, "embedSideDivePassages").mockImplementation(async texts =>
      texts.map(text => Float32Array.from(text.includes("最终版") ? q : q.map((_, i) => Number(i === 1)))));
    const text = "兰亭 会议安排。" + "前期事项。".repeat(350) + "最终版 会议安排 改在周五。";
    const original = service.addMemory({ content: "## user\n" + text, source: "codex", layer: "L1" });
    await settleCaptureWork(service);
    service.startSideDiveIndex(directory);
    await vi.waitFor(() => expect(service.prepareSideDive().state).toBe("ready"));
    expect(encode.mock.calls.flatMap(([texts]) => texts).join("")).toContain("最终版");
    const result = await service.sideDiveRecall("兰亭 会议安排");
    expect(result.metrics).toMatchObject({ dense: 1, hit1End: text.length });
    expect(result.references[0]).toContain("周五");
    expect(result.references[0]!.length).toBeLessThanOrEqual(referenceLimit);
    await service.stop();
    const reopen = async (restored: number) => {
      const next = fixture.createTestMemoryService({ db: new MemoryDb({ path: db.db.name }), mode: "dev" });
      next.startSideDiveIndex(directory);
      await vi.waitFor(() => expect(next.prepareSideDive()).toMatchObject({ state: "ready", restored }));
      return next;
    };
    encode.mockClear();
    const restored = await reopen(1);
    expect((await restored.sideDiveRecall("兰亭 会议安排")).references[0]).toContain("最终版");
    expect(encode).not.toHaveBeenCalled();
    await restored.stop();
    const repo = new Repositories(db.db).memories;
    const row = repo.get(original.id)!;
    row.properties = JSON.parse(JSON.stringify(row.properties).replaceAll("周五", "周六"));
    repo.update(row);
    const changed = await reopen(0);
    expect(encode).toHaveBeenCalled();
    vector.mockResolvedValue(undefined);
    expect((await changed.sideDiveRecall("兰亭 最终版 会议安排")).references[0]).toContain("周六");
  });

  it("overlaps passages without splitting surrogate pairs, even at the response boundary", () => {
    expect(passages("", tokenizer)).toEqual([]);
    const text = "文".repeat(319) + "🎈" + "档".repeat(700) + "🎈" + "档".repeat(400);
    const spans = passages(text, tokenizer);
    expect(spans[1]!.start).toBeLessThan(spans[0]!.end);
    expect(spans.at(-1)!.end).toBe(text.length);
    for (const { start, end } of spans) expect(text.slice(start, end)).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(referenceWindow(text, ["文"]).text).not.toMatch(/[\uD800-\uDFFF]/u);
  });
  it("reads device history across agents, rejects unrelated projects and reflects deletions", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const search = vi.spyOn(service, "search");
    vi.spyOn(model, "embedSideDiveQuery").mockRejectedValue(new Error("local model unavailable"));
    const first = service.addMemory({ content: "## user\n兰亭周报标题代号用 P5A73", source: "codex", layer: "L1" });
    service.addMemory({ content: "## user\n河谷周报标题代号用 R14D9", source: "cursor", layer: "L1" });
    expect((await service.sideDiveRecall("兰亭 周报 标题 代号")).references).toEqual([]);
    await settleCaptureWork(service);
    expect((await service.sideDiveRecall("兰亭 周报 标题 代号")).references).toEqual(["兰亭周报标题代号用 P5A73"]);
    expect((await service.sideDiveRecall("河谷周报标题代号")).references).toEqual(["河谷周报标题代号用 R14D9"]);
    expect((await service.sideDiveRecall("星航 周报 标题 代号")).references).toEqual([]);
    expect((await service.sideDiveRecall("星航 周报 标题")).references).toEqual([]);
    expect((await service.sideDiveRecall("星航周报标题")).references).toEqual([]);
    expect((await service.sideDiveRecall("星航项目的周报标题")).references).toEqual([]);
    service.deleteMemory(first.id);
    expect((await service.sideDiveRecall("兰亭 周报 标题 代号")).references).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it("resolves joined project topics against the candidates without rewriting the embedding or weakening identifiers", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const encode = vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const projects = ["白云", "海风", "青松", "兰亭", "晴川", "青竹湖", "春雨", "小溪"];
    const cases = projects.map((name, i) => {
      const topic = ["周报", "包装", "投标", "交付"][i % 4]!;
      const text = name + "项目的" + topic + "验收代号为 MY" + (30 + i);
      service.addMemory({ content: "## user\n" + text, source: "codex", layer: "L1" });
      return { name, topic, text };
    });
    for (const name of ["新白云", "白云湖"])
      service.addMemory({ content: "## user\n" + name + "项目的周报验收代号为 MY89", source: "codex", layer: "L1" });
    await settleCaptureWork(service);
    for (const { name, topic, text } of cases) {
      const joined = name + topic + " 代号";
      encode.mockClear();
      const hit = await service.sideDiveRecall(joined);
      expect(hit.references, joined).toEqual([text]);
      expect(encode).toHaveBeenCalledExactlyOnceWith(joined);
      expect(hit.metrics).toMatchObject({ projectSplit: 1, projectKept: 1 });
      expect(Number(hit.metrics?.projectChecked)).toBeGreaterThan(1);
      expect(Number(hit.metrics?.filtered_project)).toBeGreaterThan(0);
      for (const query of [name + " " + topic + " 代号", name + "项目 " + topic + "代号", name + topic + "代号"])
        expect((await service.sideDiveRecall(query)).references, query).toEqual([text]);
      for (const query of ["未知项目 " + topic + "代号", "未知" + topic + " 代号", joined + " MY99"])
        expect((await service.sideDiveRecall(query)).references, query).toEqual([]);
    }
  });

  it("does not invent a project from a request prefix, or split a real name, ambiguous prefix or unsupported topic", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    for (const text of ["云海项目方案代号 YH11", "春雨项目代号 CY22", "海风项目的包装资料 HF33",
      "金山项目周报标题代号 JS44", "海风包装项目代号 ZB55", "蓝天项目设计交付代号 LT66", "蓝天设计项目交付代号 SJ77",
      "新绿洲项目包装代号 LZ88", "试验项目备忘录 TZ99"]) {
      service.addMemory({ content: "## user\n" + text, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    for (const [query, code] of [
      ["我要在 Pages 里整理云海项目方案代号", "YH11"], ["请打开 Keynote，再用屏幕标签告诉我春雨项目代号", "CY22"],
      ["整理海风项目的包装资料", "HF33"], ["查找金山项目之前确定的周报标题代号", "JS44"],
      ["查找并写下金山项目之前定的周报标题代号", "JS44"],
      ["海风包装 代号", "ZB55"], ["海风包装代号", "ZB55"], ["海风项目 包装资料", "HF33"],
    ] as const) {
      const { references } = await service.sideDiveRecall(query);
      expect(references, query).toHaveLength(1);
      expect(references[0]).toContain(code);
    }
    for (const query of ["蓝天设计交付 代号", "金山包装 代号", "查找不存在项目 周报代号", "绿洲包装 代号", "试验试验 代号"]) {
      const { references, metrics } = await service.sideDiveRecall(query);
      expect(references, query).toEqual([]);
      expect(metrics?.projectSplit).not.toBe(1);
    }
  });

  it("keeps an older named project among many recent matches and tolerates missing vectors", async () => {
    const { service, db } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue([1, 0]);
    const rank = vi.spyOn(MemoryRepository.prototype, "rerankSideDiveTraces");
    const nearest = vi.spyOn(MemoryRepository.prototype, "searchVectorIds");
    service.addMemory({ content: "## user\n青松项目投标文件编号用 Q7", source: "cursor", layer: "L1" });
    for (let i = 0; i < 35; i++) {
      service.addMemory({ content: "## user\n其他项目投标文件编号用 R" + i, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    expect(buildRecallIndexBatch(db.db)).toBe(true);
    const query = "青松 投标 文件 编号";
    expect((await service.sideDiveRecall(query)).references).toEqual(["青松项目投标文件编号用 Q7"]);
    expect(rank).not.toHaveBeenCalled();
    expect(nearest).not.toHaveBeenCalled();
    expect((await service.sideDiveRecall(query)).references).toEqual(["青松项目投标文件编号用 Q7"]);
    expect((await service.sideDiveRecall("蓝山项目 投标 文件 编号")).references).toEqual([]);
  });

  it("prepares a separate BGE index over incompatible history without changing stored embeddings", async () => {
    const { service, db } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const vector = [1, ...Array(511).fill(0)] as number[];
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(vector);
    const encode = vi.spyOn(model, "embedSideDivePassages").mockImplementation(async rows => rows.map(() => Float32Array.from(vector)));
    const entry = service.addMemory({ content: "## user\n兰亭周报标题用绿色", source: "cursor", layer: "L1" });
    await settleCaptureWork(service);
    const stored = () => db.db.prepare("SELECT * FROM memory_vector_entries").all();
    const before = stored();
    expect(before.length).toBeGreaterThan(0);
    expect(service.prepareSideDive().state).toBe("loading");
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ state: "ready", total: 1, indexed: 1 }));
    const found = await service.sideDiveRecall("兰亭 周报 标题");
    expect(found.references).toEqual(["兰亭周报标题用绿色", "LLM batch summary"]);
    expect(found.metrics).toMatchObject({ dim: 512, dense: 1 });
    expect(encode).toHaveBeenCalledOnce();
    expect(stored()).toEqual(before);
    service.deleteMemory(entry.id);
    expect((await service.sideDiveRecall("兰亭 周报 标题")).references).toEqual([]);
  });

  it("uses available postings, reports a missing model and retains keyword fallback", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    service.addMemory({ content: "## user\n竹林项目的排期在周三", source: "codex", layer: "L1" });
    await settleCaptureWork(service);
    const vector = [1, ...Array(511).fill(0)] as number[];
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValueOnce(vector).mockResolvedValue(undefined);
    vi.spyOn(model, "embedSideDivePassages").mockResolvedValue([Float32Array.from(vector)]);
    const result = await service.sideDiveRecall("竹林 排期");
    expect(result.metrics).toMatchObject({ dim: 512, dense: 0 });
    expect(result.references).toHaveLength(1);
    const fallback = await service.sideDiveRecall("竹林 排期");
    expect(fallback.references).toEqual(result.references);
    expect(fallback.metrics).toMatchObject({ fallback: "model_missing", dense: 0 });
  });

  it("starts without a panel, restores only matching passages, and clears derived data on deletion", async () => {
    const { service, db, root } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const directory = join(root, "side-dive");
    const vector = [1, ...Array(511).fill(0)] as number[];
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(vector);
    const encode = vi.spyOn(model, "embedSideDivePassages").mockImplementation(async rows => rows.map(() => Float32Array.from(vector)));
    const first = service.addMemory({ content: "## user\n兰亭周报使用代号 XQ643", source: "codex", layer: "L1" });
    service.addMemory({ content: "## user\n山茶会议安排在周五", source: "cursor", layer: "L1" });
    await settleCaptureWork(service);
    const source = () => db.db.prepare("SELECT * FROM memory_vector_entries").all();
    const before = source();
    service.startSideDiveIndex(directory);
    service.startSideDiveIndex(directory);
    await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce());
    expect(service.prepareSideDive()).toMatchObject({ state: "ready", persistent: true, indexed: 2, restored: 0 });
    expect(source()).toEqual(before);
    expect(db.db.prepare("SELECT name FROM sqlite_schema WHERE name='vectors'").get()).toBeUndefined();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 31000);
    expect(service.prepareSideDive()).toMatchObject({ state: "ready", indexed: 2, restored: 0 });
    clock.mockRestore();
    await service.stop();
    const path = join(directory, readdirSync(directory).find(name => name.endsWith(".sqlite"))!);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path).includes("XQ643")).toBe(false);
    const resume = async (expected: number, restored: number) => {
      const next = fixture.createTestMemoryService({ db: new MemoryDb({ path: db.db.name }), mode: "dev" });
      next.startSideDiveIndex(directory);
      await vi.waitFor(() => expect(next.prepareSideDive()).toMatchObject({ state: "ready", persistent: true, indexed: expected, restored }));
      return next;
    };
    const again = await resume(2, 2);
    expect(encode).toHaveBeenCalledOnce();
    await again.stop();
    const repo = new Repositories(db.db).memories;
    const row = repo.get(first.id)!;
    row.properties = JSON.parse(JSON.stringify(row.properties).replaceAll("XQ643", "Z693X"));
    repo.update(row);
    const updated = await resume(2, 1);
    expect(encode).toHaveBeenCalledTimes(2);
    repo.update(repo.get(first.id)!);
    const later = Date.now() + 32000;
    const moment = vi.spyOn(Date, "now").mockReturnValue(later);
    expect(updated.prepareSideDive().state).toBe("ready");
    moment.mockRestore();
    await vi.waitFor(() => expect(updated.prepareSideDive()).toMatchObject({ state: "ready", indexed: 2, restored: 1 }));
    updated.deleteMemory(first.id);
    expect((await updated.sideDiveRecall("兰亭 周报 使用代号")).references.join()).not.toContain("兰亭");
    await updated.stop();
    const last = await resume(1, 1);
    last.clearAllData();
    await last.stop();
    await resume(0, 0);
  });

  it("can restart after an interrupted batch, discard a corrupt cache and serve on an unwritable path", async () => {
    const { root, service, db } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const directory = join(root, "side-dive");
    const vector = [1, ...Array(511).fill(0)] as number[];
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(vector);
    const embed = async (rows: string[]) => rows.map(() => Float32Array.from(vector));
    const encode = vi.spyOn(model, "embedSideDivePassages").mockImplementation(embed)
      .mockImplementationOnce(embed).mockRejectedValueOnce(new Error("interrupted"));
    for (let i = 0; i < 6; i++) {
      service.addMemory({ content: "## user\n白鹭项目记录编号 QZ" + i, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    service.startSideDiveIndex(directory);
    await vi.waitFor(() => expect(service.prepareSideDive()).toMatchObject({ state: "indexing", indexed: 4, failed: 2 }));
    await service.stop();
    const reopen = async (path: string, restored: number, persistent: boolean) => {
      const next = fixture.createTestMemoryService({ db: new MemoryDb({ path: db.db.name }), mode: "dev" });
      next.startSideDiveIndex(path);
      await vi.waitFor(() => expect(next.prepareSideDive()).toMatchObject({ state: "ready", indexed: 6, restored, persistent }), { timeout: 4500 });
      await next.stop();
    };
    await reopen(directory, 4, true);
    expect(encode.mock.calls[2]![0]).toHaveLength(4);
    const path = join(directory, readdirSync(directory).find(name => name.endsWith(".sqlite"))!);
    writeFileSync(path, "damaged cache");
    await reopen(directory, 0, true);
    await reopen(path, 0, false);
  });

  it("does not query a model on cancellation or disabled search", async () => {
    const encode = vi.spyOn(model, "embedSideDiveQuery");
    const { service, root } = fixture.createTestService({ config: { ...DEFAULT_MEMMY_CONFIG,
      algorithm: { ...DEFAULT_MEMMY_CONFIG.algorithm, enableMemorySearch: false } } });
    service.startSideDiveIndex(join(root, "side-dive"));
    expect(await service.sideDiveRecall("项目名称")).toEqual({ references: [] });
    expect(service.prepareSideDive().state).toBe("disabled");
    expect(await fixture.createTestService().service.sideDiveRecall("项目名称", AbortSignal.abort())).toEqual({ references: [] });
    expect(encode).not.toHaveBeenCalled();
  });

  it("limits the response to bounded references and omits sensitive data and fields with no matching terms", async () => {
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    for (const suffix of ["密码：private", "第一份", "第二份", "第三份"]) {
      service.addMemory({ source: "codex", layer: "L1", content: "## user\n兰亭周报" + suffix + "\n## assistant\nsecret-answer" });
    }
    await settleCaptureWork(service);
    const { references } = await service.sideDiveRecall("兰亭周报");
    expect(references).toHaveLength(3);
    expect(references.join()).not.toMatch(/private|secret-answer/);
    expect(references.every(text => text.length <= referenceLimit)).toBe(true);
  });

  it("follows a named related document once, excludes unrelated subjects, and bounds expansion", async () => {
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    for (const content of ["青山项目主图用蓝色，交接代号另见《湖畔移交单》。", "湖畔移交单，交接代号为 P27。另见《第三单》。",
      "第三单，交接代号为错误值。", "其他项目交接代号为 W29", "绿山项目交接代号不要查，另见《湖畔移交单》。"]) {
      service.addMemory({ content: "## user\n" + content, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    const found = await service.sideDiveRecall("青山 交接 代号");
    expect(found.references.join()).toContain("P27");
    expect(found.references.join()).not.toMatch(/W29|错误值/);
    expect(found.metrics?.expansion).toBe(1);
    expect((await service.sideDiveRecall("绿山 交接 代号")).references.join()).not.toContain("P27");
  });

  it("follows a title repeated in a focused query without dropping the project or scope check", async () => {
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    for (const content of ["青山项目交付编号的依据是《交接记录》，对应金松。", "交接记录，金松的交付编号为 K15。",
      "交接记录，银松的交付编号为 K16。", "银海项目交付编号没有确定。", "青山项目交付编号不要采用《旧版本》。",
      "旧版本交付编号为 K17。"]) {
      service.addMemory({ content: "## user\n" + content, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    const found = await service.sideDiveRecall("青山项目 交接记录 交付编号");
    expect(found.references.join()).toContain("K15");
    expect(found.references.join()).not.toMatch(/K16|K17/);
    expect((await service.sideDiveRecall("银海项目 交接记录 交付编号")).references.join()).not.toMatch(/K15|K16/);
    expect((await service.sideDiveRecall("青山项目 旧版本 交付编号")).references.join()).not.toContain("K17");
  });

  it("expands calendar terms in the lexical channel, ranks before truncation and rechecks the attachment", async () => {
    const encode = vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const file = "1224-青岚验收.txt";
    const header = "# Files mentioned by the user: ## " + file + ": /Users/example/" + file + " ## My request: ";
    const fact = "青岚验收目标为十毫秒。";
    const row = service.addMemory({ content: "## user\n" + header + fact, source: "codex", layer: "L1" });
    for (let i = 1; i <= 8; i++) service.addMemory({
      content: "## user\n青岚验收交接资料 2026年12月" + i + "日，附件编号记录" + i, source: "codex", layer: "L1",
    });
    await settleCaptureWork(service);
    encode.mockClear();
    const query = "青岚验收 2026-12-24 交接资料";
    const { references, metrics } = await service.sideDiveRecall(query);
    expect(encode).toHaveBeenCalledExactlyOnceWith(query);
    expect(references[0]).toBe(fact);
    expect(metrics).toMatchObject({ dateNormalized: 1, dateExpanded: 1, dateKind: "explicit", dateMs: expect.any(Number),
      hit1DateSource: "attachment", hit1Id: row.id, hit1AttachmentName: file, hit1RankAfter: 1 });
    expect(Number(metrics?.hit1RankBefore)).toBeGreaterThan(1);
    const check = await service.sideDiveRecall(query, undefined, [{ id: row.id, fieldType: "userText",
      fingerprint: String(metrics!.hit1Fingerprint), start: header.length, end: header.length + fact.length }]);
    expect(check.references).toEqual([fact]);
    expect(check.metrics?.hit1AttachmentName).toBe(file);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it("normalizes local calendar days and excludes conflicting explicit dates", async () => {
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const date = new Date();
    date.setDate(date.getDate() - 1);
    const yesterday = (date.getMonth() + 1) + "月" + date.getDate() + "日";
    const other = (date.getMonth() + 1) + "月" + (date.getDate() === 5 ? 6 : 5) + "日";
    const old = (date.getFullYear() - 1) + "年" + yesterday;
    for (const content of [yesterday + "青山交接完成", other + "青山交接稍后", old + "青山交接错年"]) {
      service.addMemory({ content: "## user\n" + content, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    for (const query of ["昨天 青山 交接", "昨天上午和青山 交接"])
      expect((await service.sideDiveRecall(query)).references).toEqual([yesterday + "青山交接完成"]);
    expect((await service.sideDiveRecall("青山 今天 昨天 对比")).metrics?.relativeDate).toBeUndefined();
  });

  it("holds voice homophones before filtering and rechecks the same project on later pages", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    const add = (text: string) => service.addMemory({ content: "## user\n" + text, source: "codex", layer: "L1" });
    const weekly = "青岚项目：北仓分站。周报代号定为 B47。测试小组负责内部交付。";
    const a = add(weekly);
    const ask = (query: string) => service.sideDiveRecall(query, undefined, undefined, "spoken_summary");
    await settleCaptureWork(service);
    const query = "青蓝项目 周报代号";
    expect(await ask(query)).toMatchObject({ references: [], metrics: { ambiguousProject: 1 } });
    expect((await ask("青岚项目 周报代号")).references).toEqual([weekly]);
    const b = add("青蓝项目 南港分站 周报代号 H68。测试小组负责内部交付。");
    add("青岚项目 北仓分站 投标代号 M171X1。");
    add("青岚项目 北仓分站 归档代号 M171X2。");
    add("白云项目 周报代号 K64。");
    await settleCaptureWork(service);
    for (const q of [query, "青蓝 周报 代号", "青蓝 项目 周报代号", "青蓝 之前定的周报代号",
      "青蓝 北仓分站 周报代号 H68", "青岚项目 测试小组 周报代号", "青蓝项目 北仓分站 周报代号 H68",
      "青蓝项目 撤销北仓分站 周报代号", "青岚项目 南港分站 北仓分站 周报代号"])
      expect(await ask(q), q).toMatchObject({ references: [], metrics: { ambiguousProject: 1 } });
    for (const q of ["青蓝项目 北仓分站 周报代号", "北仓分站的青蓝项目 周报代号",
      "青蓝 北仓分站 周报代号", "青蓝项目 周报代号 B47", "青岚项目 山风的岚 周报代号"])
      expect((await ask(q)).references, q).toEqual([weekly]);
    for (const q of ["青蓝项目和白云项目 周报代号", "白云项目和青蓝项目 周报代号"])
      expect(await ask(q), q).toMatchObject({ references: ["白云项目 周报代号 K64。"], metrics: { ambiguousProject: 1 } });
    for (const src of [undefined, "typed"] as const)
      expect((await service.sideDiveRecall(query, undefined, undefined, src)).references).toEqual(["青蓝项目 南港分站 周报代号 H68。测试小组负责内部交付。"]);
    const resolved = "青蓝项目 北仓分站 周报代号";
    const { metrics } = await ask(resolved);
    const page = [{ id: a.id, fieldType: "userText", fingerprint: String(metrics!.hit1Fingerprint), start: 0, end: weekly.length }];
    expect((await service.sideDiveRecall(query, undefined, page, "spoken_summary")).references).toEqual([]);
    expect((await service.sideDiveRecall(resolved, undefined, page, "spoken_summary")).references).toEqual([weekly]);
    service.deleteMemory(a.id);
    expect((await service.sideDiveRecall(resolved, undefined, page, "spoken_summary")).references).toEqual([]);
    service.deleteMemory(b.id);
  });

  it("checks full interleaved identifiers with the same subject and topic, including a linked record", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    for (const text of ["海风项目 投标编号 M171X1。", "海风项目 归档编号 M171X2。", "海风项目 周报编号 M76。",
      "海风项目 周报待定。投标编号 M9999。", "松林项目 周报编号 M9999。", "海风项目 交接编号另见《紫云记录》。",
      "海风项目 P132 的交付编号存档于 R77645。", "紫云记录，交接编号 M74。", "湖畔项目 验收目标是 500ms。"]) {
      service.addMemory({ content: "## user\n" + text, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    for (const q of ["海风项目 周报编号 M9999", "海风项目 周报编号 M171X1", "海风项目 投标编号 M171", "海风项目 投标编号 M171X2"])
      expect((await service.sideDiveRecall(q)).references, q).toEqual([]);
    expect((await service.sideDiveRecall("海风项目 投标编号 M171X1")).references).toEqual(["海风项目 投标编号 M171X1。"]);
    expect((await service.sideDiveRecall("海风项目 周报编号 M9999 归档编号 M171X2")).references).toEqual(["海风项目 归档编号 M171X2。"]);
    expect((await service.sideDiveRecall("海风项目 P132 交付编号")).references).toEqual(["海风项目 P132 的交付编号存档于 R77645。"]);
    expect((await service.sideDiveRecall("海风项目 交接编号 M74")).references.join()).toContain("M74");
    expect((await service.sideDiveRecall("湖畔项目 验收目标 500ms")).references.join()).toContain("500ms");
  });

  it("checks a single nasal or tone difference only for a project request", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    vi.spyOn(model, "embedSideDiveQuery").mockResolvedValue(undefined);
    for (const text of ["晴川项目 周报代号 S47", "云帆项目 周报代号 Z27", "云山项目 记录会议", "云杉项目 记录会议"]) {
      service.addMemory({ content: "## user\n" + text, source: "codex", layer: "L1" });
    }
    await settleCaptureWork(service);
    for (const q of ["秦川项目 周报代号", "云凡项目 周报代号", "云山项目 记录会议"])
      expect(await service.sideDiveRecall(q, undefined, undefined, "spoken_summary")).toMatchObject({ references: [], metrics: { ambiguousProject: 1 } });
    for (const q of ["周报怎么写", "上周的会议", "记录会议", "开会用什么软件", "我的电脑设置"])
      expect((await service.sideDiveRecall(q, undefined, undefined, "spoken_summary")).metrics?.ambiguousProject).toBeUndefined();
  });

  it("requires the local service credential and accepts only a bounded query", async () => {
    const { service } = fixture.createTestService({ llm: createBatchReflectionLlm([]) });
    const read = vi.spyOn(service, "sideDiveRecall").mockResolvedValue({ references: ["note"] });
    const server = createMemoryHttpServer({ service, auth: { localServiceToken: "local-test",
      scopedApiKeys: { other: { namespace: { source: "other", profileId: "test" }, scopes: ["memory:read"] } } } });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("no address");
      const post = (body: unknown, token: string) => fetch("http://127.0.0.1:" + addr.port + "/api/v1/memory/side-dive/recall", {
        method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
      });
      expect((await post({ query: "test" }, "other")).status).toBe(403);
      for (const body of [{ query: " " }, { query: "x".repeat(257) }, { query: "test", userId: "else" }])
        expect((await post(body, "local-test")).status).toBe(400);
      expect(await (await post({ query: "test" }, "local-test")).json()).toEqual({ references: ["note"] });
      const check = { id: "sample", fieldType: "agentText", fingerprint: "d".repeat(64), start: 0, end: 120 };
      for (const recheck of [[], Array(9).fill(check), [{ ...check, fieldType: "tool_calls" }], [{ ...check, end: 1100 }],
        [{ ...check, start: -1 }], [{ ...check, extra: true }], [{ ...check, fingerprint: "unknown" }]]) {
        expect((await post({ query: "test", recheck }, "local-test")).status).toBe(400);
      }
      expect((await post({ query: "test", recheck: [check] }, "other")).status).toBe(403);
      expect((await post({ query: "test", recheck: [check] }, "local-test")).status).toBe(200);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[1]?.[2]).toEqual([check]);
      for (const inputSource of [null, "voice", 1, {}, ["spoken_summary"]])
        expect((await post({ query: "test", inputSource }, "local-test")).status).toBe(400);
      for (const inputSource of ["spoken_summary", "typed"]) {
        expect((await post({ query: "test", inputSource }, "local-test")).status).toBe(200);
        expect(read.mock.calls.at(-1)?.[3]).toBe(inputSource);
      }
    } finally {
      await closeMemoryHttpServer(server);
    }
  });
});
