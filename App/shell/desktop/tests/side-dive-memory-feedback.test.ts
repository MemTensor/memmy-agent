import { afterEach, describe, expect, it, vi } from "vitest";
import type { PanelState } from "../src/main/side-dive/contract.js";
import type { DisplayMark } from "../src/main/side-dive/finished-marks.js";
import { MemoryPresentation } from "../src/main/side-dive/memory-presentation.js";
import { firstAction, maxReceiptBytes, MemoryEvidence, type RecallResult } from "../src/main/side-dive/memory-evidence.js";
import { RecallHistory, RealtimeMemory, recallRequest, type FeedbackEvent } from "../src/main/side-dive/realtime-memory.js";

function paged(data: (query: string) => string[]) {
  return vi.fn(async (query: string, _signal: AbortSignal, report?: (stats: Record<string, string | number>) => void,
    requested?: { id: string }[]) => {
    const rows = data(query).map((text, i) => ({ text, id: "r" + i + text.slice(0, 64) })).filter(r => !requested || requested.some(d => d.id === r.id));
    const metrics: Record<string, string | number> = {};
    rows.forEach(({ id, text }, i) => {
      const k = "hit" + (i + 1);
      Object.assign(metrics, { [k + "Id"]: id, [k + "FieldType"]: "summary", [k + "Start"]: 0,
        [k + "End"]: text.length, [k + "Fingerprint"]: "a".repeat(64) });
    });
    report?.(metrics);
    return rows.map(r => r.text);
  });
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("memory-only reply projection", () => {
  const state: PanelState = { phase: "thinking", caption: "", listening: true, partial: "",
    hasMarks: false, usage: 0, busy: true, en: false, canResume: false };
  function start() {
    vi.useFakeTimers();
    const ui = new MemoryPresentation(vi.fn());
    const emit = (stage: string, fields?: Partial<FeedbackEvent>) => ui.receive({ stage, peer: "p", turn: 1, ...fields });
    emit("voice");
    emit("voice_quiet");
    return { ui, emit, view: () => ui.project(state) };
  }
  it("keeps warnings scoped to a peer and independent of tasks and the reply", () => {
    const { emit, view, ui } = start();
    emit("lookup", { progress: "已知信息", call: "p1" });
    const reply = view().reply;
    emit("network_quality", { reason: "show" });
    expect(view()).toMatchObject({ networkUnstable: true, memoryStatus: "thinking" });
    expect(ui.project({ ...state, reviewId: 42 }).networkUnstable).toBeUndefined();
    emit("task_finished");
    expect(view().networkUnstable).toBe(true);
    emit("network_quality", { reason: "hide" });
    expect(view().networkUnstable).toBeUndefined();
    emit("network_quality", { reason: "show" });
    emit("registering", { peer: "q" });
    emit("network_quality", { reason: "show" });
    expect(view().networkUnstable).toBeUndefined();
    expect(view().reply).toBe(reply);
  });
  it("keeps retrieval details out of the launcher and never fabricates progress", () => {
    const { ui, emit, view } = start();
    expect(view().memoryStatus).toBe("thinking");
    emit("task_active", { task: 1, title: "检查交接记录" });
    expect(view().caption).toBe("正在思考");
    emit("lookup", { call: "a" });
    expect(view()).toMatchObject({ caption: "正在思考", reply: undefined });
    emit("sent", { call: "a", count: 2 });
    vi.advanceTimersByTime(420);
    expect(view()).toMatchObject({ memoryStatus: "thinking", reply: undefined });
    vi.advanceTimersByTime(3600);
    expect(view().memoryStatus).toBe("thinking");
    emit("command_offered", { reason: "click" });
    expect(view().memoryStatus).toBe("acting");
    emit("action_dispatched", { reason: "click" });
    expect(view().memoryStatus).toBeUndefined();
    ui.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("survives a brief speech onset, yields to a new query and retires obsolete results", () => {
    const { ui, emit, view } = start();
    emit("task_active", { task: 7 });
    emit("lookup", { call: "one", progress: "已核实一项" });
    const original = view().reply;
    expect(original?.pending).toBe(true);
    expect(ui.project({ ...state, partial: "等一下" }).reply).toBe(original);
    vi.advanceTimersByTime(149);
    emit("voice", { turn: 2 });
    emit("voice_quiet", { turn: 2 });
    emit("lookup", { turn: 2, call: "two" });
    emit("lookup", { call: "late", progress: "过期" });
    emit("correction", { task: 7, turn: 2 });
    emit("task_active", { task: 8, turn: 2 });
    emit("lookup", { task: 7, turn: 2, call: "late", progress: "过期" });
    emit("action_dispatched", { reason: "click" });
    expect(view().reply).toBe(original);
    emit("lookup", { task: 8, turn: 2, call: "three", progress: "下一项" });
    expect(view().reply?.text).toBe("下一项");
    emit("cancel");
    vi.advanceTimersByTime(5000);
    expect(view().memoryStatus).toBeUndefined();
  });
  it("keeps the next utterance eligible when the previous task stops during speech", () => {
    const { emit, view, ui } = start();
    emit("task_active", { task: 7 });
    emit("lookup", { call: "old", progress: "旧结果" });
    emit("voice", { turn: 2 });
    emit("task_done", { task: 7, turn: 2 });
    emit("task_finished", { turn: 2 });
    expect(view().reply?.text).toBe("旧结果");
    emit("voice_quiet", { turn: 2 });
    expect(view().memoryStatus).toBe("thinking");
    emit("lookup", { turn: 2, call: "new" });
    expect(view().memoryStatus).toBe("thinking");
    ui.clear();
  });
  it("keeps six desktop labels visible when another queued task ends during two active tasks", async () => {
    const life = new AbortController().signal;
    const ui = new MemoryPresentation(vi.fn());
    const memory = new RealtimeMemory({ lifetime: life, recall: paged(() => ["依据"]), feedback: e => ui.receive(e) }, life);
    memory.trace("voice");
    memory.trace("voice_quiet");
    memory.task("task_active", 4);
    memory.task("task_queued", 5);
    memory.task("task_queued", 6);
    memory.task("task_active", 5);
    memory.task("task_done", 6);
    await memory.lookup("版本", async () => {}, "a", { query: "版本", progress: "核对中" });
    expect(ui.project(state).reply?.text).toBe("核对中");
    const marks: DisplayMark[] = [];
    for (let i = 1; i <= 6; i++) {
      marks.push({ kind: "note", window: 0, textStyle: "body", speed: "fast", rect: [10, 10, 20, 20],
        label: "段落 " + i, replyId: i });
      ui.draw(marks);
      expect(ui.project(state).reply?.text).toBe(marks.map(m => m.label).join("\n"));
    }
    memory.task("task_done", 5);
    memory.task("task_removed", 4);
    expect(ui.unplacedLabel("迟到")).toBe(false);
  });
  it("dismisses subsequent progress but always shows native answers and confirmations", () => {
    const { ui, emit, view } = start();
    emit("lookup", { call: "a", progress: "第一项" });
    ui.dismiss();
    emit("lookup", { call: "b", progress: "第二项" });
    expect(view().reply).toBeUndefined();
    const reply = { text: "最终回答", voiceTurn: 1 };
    expect(ui.project({ ...state, reply }).reply?.text).toBe(reply.text);
    ui.project({ ...state, phase: "waiting", reply: { text: "确认？" } });
    vi.advanceTimersByTime(151);
    expect(view().reply?.text).toBe("最终回答\n确认？");
    ui.dismiss(true);
    expect(view().reply).toBeUndefined();
  });
  it("coalesces labels and paired backdrops without dropping spatial marks or replaying older replies", () => {
    const { ui, emit, view } = start();
    const mark: DisplayMark = { kind: "note", speed: "fast", rect: [0, 0, 300, 80],
      window: 0, textStyle: "body", label: "正式回答", replyId: 2 };
    const older = { ...mark, label: "旧回复", replyId: 1 };
    const other = { ...mark, window: 12, replyId: undefined };
    const region: DisplayMark = { ...mark, kind: "platter", rect: [130, 20, 330, 90], label: "", replyId: undefined };
    emit("lookup", { call: "a", progress: "阶段性回答" });
    ui.draw([older, other, region, mark, { ...mark, brush: { kind: "text", size: 12 } }]);
    expect([...ui.suppressed].sort()).toEqual([0, 2, 3]);
    vi.advanceTimersByTime(151);
    const current = view().reply;
    expect(current).toMatchObject({ text: "旧回复\n正式回答", source: "desktop" });
    ui.draw([older, mark]);
    expect(view().reply).toBe(current);
    ui.dismiss();
    ui.draw([older, mark]);
    expect(view().reply).toBeUndefined();
    ui.draw([older]);
    expect(view().reply).toBeUndefined();
    ui.draw([{ ...mark, replyId: 3 }]);
    expect(view().reply?.text).toBe("正式回答");
    ui.clear();
  });
  it("keeps a retired reply plate hidden after label replacement, without hiding a new spatial mark", () => {
    const { ui, view } = start();
    const plate: DisplayMark = { window: 0, display: 5, drawingId: "7", label: "", kind: "fill", speed: "fast", rect: [30, 50, 350, 70] };
    const label: DisplayMark = { window: 0, display: 5, drawingId: "8", kind: "note", speed: "fast", rect: [32, 54, 24, 24],
      textStyle: "body", label: "初次回答", replyId: 1 };
    ui.draw([plate, label]);
    expect(ui.suppressed.has(0)).toBe(true);
    ui.draw([plate, { ...label, rect: [500, 300, 24, 24], replyId: 2, label: "另一条回复" }]);
    expect(ui.suppressed.has(0)).toBe(true);
    ui.dismiss();
    ui.draw([plate]);
    expect(view().reply).toBeUndefined();
    expect(ui.suppressed.has(0)).toBe(true);
    ui.draw([{ ...plate }]);
    expect(ui.suppressed.has(0)).toBe(false);
    ui.clear();
  });
  it("appends across speech, deduplicates consecutive text and accepts further progress after a formal answer", () => {
    const { ui, emit, view } = start();
    emit("task_active", { task: 4 });
    emit("lookup", { task: 4, progress: "独立事实" });
    emit("voice", { turn: 2 });
    emit("lookup", { task: 4, turn: 2, progress: "第二" });
    emit("lookup", { task: 4, turn: 2, progress: "第二句" });
    emit("lookup", { task: 4, turn: 2, progress: "第二句" });
    vi.advanceTimersByTime(151);
    expect(view().reply).toMatchObject({ text: "独立事实\n第二句", voiceTurn: 2 });
    ui.dismiss();
    emit("lookup", { task: 4, turn: 2, progress: "不应重播" });
    expect(view().reply).toBeUndefined();
    emit("correction", { task: 4, turn: 2 });
    emit("lookup", { task: 4, turn: 2, progress: "新方向" });
    expect(view().reply?.text).toBe("新方向");
    expect(ui.project({ ...state, reply: { text: "完整答复" } }).reply?.text).toBe("完整答复");
    emit("lookup", { task: 4, turn: 2, progress: "继续核对" });
    vi.advanceTimersByTime(151);
    expect(view().reply?.text).toBe("完整答复\n继续核对");
    ui.clear();
  });
  it("immediately extends the first label through a burst, coalescing duplicates and prefixes", () => {
    const { ui, view } = start();
    const labels = ["第一", "第二", "第二", "第三", "第三句", "第四", "第五", "第六"];
    const times = [0, 73, 61, 53, 48, 63, 112, 57];
    for (const [i, label] of labels.entries()) {
      vi.advanceTimersByTime(times[i]);
      ui.draw([{ kind: "note", speed: "fast", rect: [0, 0, 300, 80], window: 0,
        textStyle: "body", label, replyId: i + 1 }]);
      ui.draw([]);
      expect(view().reply?.text).toMatch(/^第一/);
      expect(view().reply?.text.endsWith(label)).toBe(true);
    }
    vi.advanceTimersByTime(151);
    expect(view().reply?.text).toBe("第一\n第二\n第三句\n第四\n第五\n第六");
    ui.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps eight independent facts over 513ms on one stream, with no deferred playback", () => {
    const { ui, view } = start();
    const replies = new Set();
    const text: string[] = [];
    for (const [i, gap] of [0, 73, 68, 59, 55, 75, 112, 71].entries()) {
      vi.advanceTimersByTime(gap);
      text.push("事实 " + i);
      ui.draw([{ kind: "note", speed: "fast", rect: [0, 0, 300, 80], window: 0,
        textStyle: "body", label: text[i], replyId: i + 1 }]);
      replies.add(view().reply?.stream);
      expect(view().reply?.text).toBe(text.join("\n"));
    }
    vi.advanceTimersByTime(151);
    expect(replies.size).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(view().reply?.text).toBe(text.join("\n"));
    ui.clear();
  });

  it("delivers an ordinary follow-up after queued desktop answers", () => {
    const { ui, view } = start();
    for (const id of [1, 2]) ui.draw([{ kind: "note", speed: "fast", rect: [0, 0, 300, 80], window: 0,
      textStyle: "body", label: "内容 " + id, replyId: id }]);
    ui.project({ ...state, phase: "waiting", reply: { text: "确认？" } });
    vi.advanceTimersByTime(800);
    expect(view().reply?.text).toBe("内容 1\n内容 2\n确认？");
    ui.clear();
  });

  it("carries DIP hints across producers and rejects late contributions to retired work", () => {
    const { ui, emit, view } = start();
    emit("task_active", { task: 8 });
    emit("lookup", { call: "a", progress: "查找", display: 5, anchor: [-200, 100] });
    const initial = view().reply;
    expect(initial).toMatchObject({ anchor: [-200, 100], display: 5 });
    emit("lookup", { call: "a", progress: "重复事件" });
    expect(view().reply).toBe(initial);
    const label: DisplayMark = { kind: "note", window: 0, speed: "fast", textStyle: "body", label: "结论",
      rect: [34, 162, 24, 24], display: 7, replyId: 1 };
    ui.draw([label]);
    expect(view().reply).toMatchObject({ text: "结论", anchor: [46, 174], display: 7 });
    emit("lookup", { call: "b", progress: "补查" });
    const final = ui.project({ ...state, reply: { text: "补充", anchor: [11, 12] } }).reply;
    expect(final).toMatchObject({ text: "结论\n补充", anchor: [11, 12] });
    emit("task_done", { task: 8 });
    emit("lookup", { call: "c", task: 8, progress: "失效" });
    ui.draw([{ ...label, replyId: 2, label: "迟到" }]);
    expect(ui.unplacedLabel("迟到")).toBe(false);
    expect(view().reply).toBe(final);
  });
});

describe("scoped evidence and exit policy", () => {
  const life = new AbortController().signal;
  it("keeps only individual provenance attached to the selected windows, even after budget reordering", () => {
    const metrics = { hit1Source: "codex", hit1FieldType: "userText", hit1Id: "secret_id",
      hit1CreatedAt: new Date(2026, 11, 24, 0, 5).toISOString(), hit1AttachmentName: "1224-方案.txt",
      hit2AttachmentName: "/private/dir/raw.txt", hit2FieldType: "agentText", hit2Source: "custom-machine",
      hit3Source: "cursor", hit3FieldType: "summary", hit3AttachmentName: "not-delivered.txt",
      hit4Source: "computer_history", hit4FieldType: "observation", hit4AttachmentName: "录屏2026-12-24 09.25.22.mov" };
    const content = "甲".repeat(1024);
    const result = new MemoryEvidence().select({ query: "验收" }, [content, "乙", "丙".repeat(1024), "丁"], metrics, false).result;
    expect(result.historicalReference).toEqual([
      { content, fieldType: "userText", source: "codex", recordedAt: "2026-12-24", attachmentName: "1224-方案.txt" },
      { content: "乙", fieldType: "agentText" }, { content: "丁", fieldType: "observation", source: "computer_history" },
    ]);
    expect(result.remainingRelevantCount).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/not-delivered|secret_id|custom-machine|private|09\.25|2026-12-24T/);
  });

  it.each(["2026-12-24-计划.txt", "1224-计划.txt", "20261224-计划.txt"])(
    "accepts day precision in %s but omits clock-like filenames", name => {
      const { result } = new MemoryEvidence().select({ query: "计划" }, ["甲", "乙", "丙"], {
        hit1AttachmentName: name, hit2AttachmentName: "20261224-145933.txt", hit3AttachmentName: "会议 14时00分59秒.txt",
      }, false);
      expect(result.historicalReference).toEqual([{ content: "甲", attachmentName: name }, { content: "乙" }, { content: "丙" }]);
    });

  it("limits query and mode while leaving progress length to the model", () => {
    expect(recallRequest({ query: "青山", mode: "more" })?.mode).toBe("more");
    expect(recallRequest({ query: "青山", mode: "all" })).toBeUndefined();
    expect(recallRequest({ query: "青山", progress: "a".repeat(128) })?.progress).toHaveLength(128);
  });
  it("reuses duplicate queries, pages once, then exits and permits independent clues", async () => {
    const recall = paged(q => q.startsWith("云海") ? ["新的结论"] : ["蓝色", "今天", "流程", "设计", "交付代号", "交付代号"]);
    const lookup = new RealtimeMemory({ lifetime: life, recall }, life);
    const rows: RecallResult[] = [];
    const collect = async (r: RecallResult) => { rows.push(r); };
    await lookup.lookup("青山 交接", collect);
    await lookup.lookup("请再查一下青山交接。", collect);
    await lookup.lookup("青山 交接", collect, "page", { query: "青山 交接", mode: "more" });
    await lookup.lookup("青山 交接", collect, "page2", { query: "青山 交接", mode: "more" });
    expect(recall).toHaveBeenCalledTimes(2);
    expect(recall.mock.calls[1][3]).toHaveLength(1);
    expect(rows[0]).toMatchObject({ remainingRelevantCount: 1, newEvidenceCount: 4, hasMoreRelevantEvidence: true });
    expect(rows[1]?.historicalReference).toBeNull();
    expect(rows[2]).toMatchObject({ historicalReference: [{ content: "交付代号" }], hasMoreRelevantEvidence: false });
    expect(rows[3]).toMatchObject({ status: "exhausted", retryable: false });
    await lookup.lookup("云海 交接", collect);
    expect(rows[4]?.historicalReference).toMatchObject([{ content: "新的结论" }]);
    expect(JSON.stringify(rows)).not.toContain("score");
  });
  it("runs a differently segmented refine after a project-filtered miss and keeps its verified page", async () => {
    const original = "白云周报 代号", corrected = "白云 周报 代号";
    const recall = paged(() => ["标题", "要求", "记录", "决定", "补充"]);
    recall.mockImplementationOnce(async (_q, _s, report) => { report?.({ filtered_project: 20 }); return []; });
    const trace = vi.fn();
    const memory = new RealtimeMemory({ lifetime: life, recall, trace }, life);
    memory.task("task_active", 7);
    const collect = vi.fn(async (_r: RecallResult) => {});
    const ask = (query: string, mode: "search" | "refine" | "more") =>
      memory.lookup(query, collect, String(collect.mock.calls.length), { query, mode });
    await ask(original, "search");
    expect(collect.mock.calls[0][0].status).toBe("empty");
    await ask(original, "refine");
    await ask("白云周报   代号", "refine");
    await ask("白云周报，代号", "refine");
    await ask(corrected, "search");
    expect(recall).toHaveBeenCalledOnce();
    await ask(corrected, "refine");
    expect(collect.mock.calls.at(-1)?.[0]).toMatchObject({ newEvidenceCount: 4, remainingRelevantCount: 1 });
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "retrieved", task: 7,
      metrics: expect.objectContaining({ executed: 1, segmentationRetry: 1 }) }));
    await ask(original, "refine");
    await ask(corrected, "refine");
    await ask("白云周报代号", "refine");
    expect(recall).toHaveBeenCalledTimes(2);
    await ask(corrected, "more");
    expect(collect.mock.calls.at(-1)?.[0].historicalReference).toEqual([{ content: "补充", fieldType: "summary" }]);
    expect(recall).toHaveBeenCalledTimes(3);
    expect(recall.mock.calls[2][3]).toHaveLength(1);
  });

  it.each(["unfiltered", "hit", "miss"])("bounds segmentation corrections after a %s result", async kind => {
    const recall = vi.fn(async (_q: string, _s: AbortSignal, report?: (metrics: Record<string, number | string>) => void) => {
      report?.({ filtered_project: kind === "unfiltered" ? 0 : 3 });
      return kind === "hit" ? ["正确结果"] : [];
    });
    const memory = new RealtimeMemory({ lifetime: life, recall }, life);
    const send = vi.fn(async (_r: RecallResult) => {});
    for (const query of ["海风包装 代号", "海风 包装 代号", "海风包装 代号", "海风 包装 代号", "海风 包装代号"])
      await memory.lookup(query, send, undefined, { query, mode: "refine" });
    expect(recall).toHaveBeenCalledTimes(kind === "miss" ? 2 : 1);
    if (kind === "miss") expect(send.mock.calls[1][0]).toMatchObject({ status: "exhausted", retryable: false });
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ status: "exhausted", retryable: false });
  });

  it("keeps a correction exclusive in flight and restores it if the transport rejects the result", async () => {
    const original = "海风包装 代号", corrected = "海风 包装 代号";
    const recall = paged(() => ["代号 ZP45"]);
    let finish!: (rows: string[]) => void;
    recall.mockImplementationOnce(async (_q, _s, report) => { report?.({ filtered_project: 2 }); return []; })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const send = vi.fn(async (_r: RecallResult) => {});
    const memory = new RealtimeMemory({ lifetime: life, recall }, life);
    const request = { query: corrected, mode: "refine" } as const;
    await memory.lookup(original, send);
    const pending = memory.lookup(corrected, async () => false as const, undefined, request);
    await memory.lookup(corrected, send, undefined, request);
    expect(recall).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.at(-1)?.[0].status).toBe("unavailable");
    finish(["代号 ZP45"]);
    await pending;
    await memory.lookup(corrected, send, undefined, request);
    expect(recall).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ newEvidenceCount: 1, status: "found" });
    await memory.lookup(original, send, undefined, { query: original, mode: "refine" });
    expect(recall).toHaveBeenCalledTimes(3);
  });

  it("does not let late pages consume the wrong candidates or merge distinct English terms", () => {
    const state = new MemoryEvidence();
    const texts = ["1", "2", "3", "4", "5"];
    state.select({ query: "AB C" }, texts, {}, false);
    expect(state.repeated("A BC")).toBe(false);
    expect(state.select({ query: "A BC", mode: "more" }, [], {}, false).result).toMatchObject({
      status: "exhausted", retryable: false, historicalReference: null,
    });
    expect(state.select({ query: "AB C", mode: "more" }, ["5"], {}, false).out).toEqual(["5"]);
  });
  it("redirects misses to the user's fallback, without prompting an app search", () => {
    const state = new MemoryEvidence();
    const first = state.select({ query: "海鸥 交接" }, [], {}, false).result;
    expect(first.status).toBe("empty");
    expect(first.nextAction).toMatch(/fallback.*Do not open.*requested a source/);
    expect(state.select({ query: "海鸥 交接" }, [], {}, true).result).toMatchObject({ status: "exhausted", retryable: false });
  });
  it("allows an independent new direction after repeated misses", async () => {
    const recall = vi.fn(async (query: string) => query === "云海" ? ["独立的线索"] : []);
    const memory = new RealtimeMemory({ lifetime: life, recall }, life);
    const collect = vi.fn(async (_r: RecallResult) => {});
    for (let i = 0; i < 7; i++) await memory.lookup("青山", collect);
    expect(collect.mock.calls.at(-1)?.[0]).toMatchObject({ retryable: false, status: "exhausted" });
    await memory.lookup("云海", collect);
    expect(collect.mock.calls.at(-1)?.[0].historicalReference).toMatchObject([{ content: "独立的线索" }]);
    expect(recall).toHaveBeenCalledTimes(2);
  });
  it("returns only new windows and permits many productive refinements", () => {
    const state = new MemoryEvidence();
    const hit = (i: number, start: number) => state.select({ query: "青山 " + i }, ["passage " + i],
      { hit1Id: "same", hit1Start: start, hit1End: start + 100 }, false).result;
    expect(hit(0, 0).newEvidenceCount).toBe(1);
    expect(hit(1, 5).status).toBe("no_new_evidence");
    expect(hit(2, 6).status).toBe("no_new_evidence");
    for (let i = 3; i < 15; i++) expect(hit(i, i * 200).newEvidenceCount).toBe(1);
  });
  it("dispatches free-form first-call progress synchronously and logs only sensitivity", async () => {
    const feedback = vi.fn(), trace = vi.fn();
    const progress = "准备核对口令。" + "我会先看一下之前的记录。".repeat(20);
    const m = new RealtimeMemory({ lifetime: life, feedback, trace, recall: async () => [] }, life);
    const send = vi.fn(async () => {});
    const pending = m.lookup("青山", send, "first", { query: "青山", progress });
    expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup", progress }));
    expect(send).not.toHaveBeenCalled();
    await pending;
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "progress_received", reason: "credential" }));
    expect(JSON.stringify(trace.mock.calls)).not.toContain(progress);
  });
  it.each([1, 2, 4, 5, 8])("admits up to four actual lookups, with no queue (burst %i)", async n => {
    const waits: ((value: string[]) => void)[] = [];
    const trace = vi.fn();
    const recall = vi.fn(() => new Promise<string[]>(resolve => waits.push(resolve)));
    const m = new RealtimeMemory({ lifetime: life, trace, recall }, life);
    const results: RecallResult[] = [];
    const send = async (r: RecallResult) => { results.push(r); };
    const burst = Array.from({ length: n }, (_, i) => m.lookup("试验 " + i, send, "call" + i));
    expect(waits.length).toBe(Math.min(n, 4));
    expect(results.filter(r => r.reason === "rate_limit")).toHaveLength(Math.max(0, n - 4));
    await m.lookup("请试验 0", send, "same");
    expect(results.at(-1)?.reason).toBe("duplicate");
    const admitted = waits.length;
    waits[admitted - 1](["共享事实"]);
    await burst[admitted - 1];
    const next = m.lookup("新请求", send, "next");
    expect(waits).toHaveLength(admitted + 1);
    waits[admitted](["共享事实", "第二个事实"]);
    for (let i = admitted - 2; i >= 0; i--) waits[i](["共享事实", "信息 " + i]);
    await Promise.all([...burst, next]);
    expect(recall).toHaveBeenCalledTimes(admitted + 1);
    expect(results.filter(r => r.historicalReference?.some(r => r.content === "共享事实"))).toHaveLength(1);
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "retrieved",
      metrics: expect.objectContaining({ peak: admitted, rejected: Math.max(0, n - 4), concurrent: 0 }) }));
  });

  it("releases timeouts even when a transport ignores abort and rolls back only a failed delivery", async () => {
    const history = new RecallHistory();
    const recall = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(["可再次提供"]);
    const m = new RealtimeMemory({ lifetime: life, recall }, life, history);
    const send = vi.fn(async (_r: RecallResult) => {});
    await m.lookup("超时", send);
    expect(send.mock.calls[0][0]).toMatchObject({ reason: "timeout", retryable: false });
    expect(history.slots.size).toBe(0);
    await m.lookup("重试", async () => false as const);
    await m.lookup("重试", send);
    expect(send.mock.calls[1][0].historicalReference).toMatchObject([{ content: "可再次提供" }]);
  });

  it("grants the first-step hint to the first deliverable hit, shared by normal and combined lookups", async () => {
    const recall = paged(q => q === "查空" ? [] : [q, "共同事实"]);
    const history = new RecallHistory(), trace = vi.fn();
    const m = new RealtimeMemory({ lifetime: life, recall, trace }, life, history);
    m.task("task_active", 1, undefined, undefined, "spoken_summary");
    const rows: RecallResult[] = [];
    const send = async (r: RecallResult) => { rows.push(r); };
    await m.lookup("查空", send);
    let done!: (value: { foreground: true }) => void;
    const pending = m.lookup("慢启动", send, "combined", { query: "慢启动" }, undefined,
      new Promise(resolve => { done = resolve; }));
    await vi.waitFor(() => expect(history.slots.size).toBe(0));
    await m.lookup("另一个线索", send);
    m.inputConflict();
    m.trace("voice_quiet");
    done({ foreground: true });
    await pending;
    expect(rows.map(r => r.nextAction.startsWith(firstAction))).toEqual([false, true, false]);
    expect(rows[2]).toMatchObject({ application: { foreground: true }, historicalReference: [{ content: "慢启动" }] });
    await m.lookup("替换", send, "replace", { query: "替换", mode: "replace" });
    expect(rows[3].nextAction.startsWith(firstAction)).toBe(true);
    expect(recall.mock.calls[1]).toHaveLength(5);
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup", call: "combined", query: undefined }));
  });

  it("rolls back only the identified rejected receipt, including first guidance, and ignores late errors", async () => {
    const m = new RealtimeMemory({ lifetime: life, recall: paged(q => [q]) }, life);
    const rows: RecallResult[] = [];
    const submit = (id: string) => async (r: RecallResult) => {
      rows.push(r);
      m.trackResult("event-" + id, id, 1);
    };
    await m.lookup("一号", submit("a"), "a");
    await m.lookup("二号", submit("b"), "b");
    m.limitExceeded(undefined);
    m.accepted("event-b");
    m.limitExceeded("event-b");
    m.limitExceeded("event-a");
    await m.lookup("一号", submit("c"), "c");
    await m.lookup("二号", submit("d"), "d");
    expect(rows.map(r => r.nextAction.startsWith(firstAction))).toEqual([true, false, true, false]);
    expect(rows[2].newEvidenceCount).toBe(1);
    expect(rows[3].historicalReference).toBeNull();
    const evidence = new MemoryEvidence();
    evidence.connect("old");
    const old = evidence.select({ query: "线索" }, ["确认"], {}, false);
    evidence.connect("new");
    expect(evidence.select({ query: "线索" }, ["确认"], {}, false).result.nextAction.startsWith(firstAction)).toBe(true);
    old.rollback();
    expect(evidence.select({ query: "线索二" }, ["新增"], {}, false).result.nextAction.startsWith(firstAction)).toBe(false);
  });

  it("checks the entire UTF-8 result, returns intact references to the pool and revalidates them on more", async () => {
    const data = [0, 1, 2, 3].map(i => "项".repeat(495) + "不采用 M171X" + i);
    const fetch = paged(() => data);
    const name = "附件".repeat(58) + ".txt";
    const m = new RealtimeMemory({ lifetime: life, recall: (q, signal, report, page) =>
      fetch(q, signal, metrics => {
        for (let i = 1; i <= 4; i++) metrics["hit" + i + "AttachmentName"] = name;
        report?.(metrics);
      }, page) }, life);
    const rows: RecallResult[] = [];
    const send = async (r: RecallResult) => { rows.push(r); };
    await m.lookup("方案", send, "combined", { query: "方案" }, undefined, Promise.resolve({ foreground: true }));
    expect(rows[0].hasMoreRelevantEvidence).toBe(true);
    expect(rows[0].remainingRelevantCount).toBe(4 - rows[0].newEvidenceCount);
    await m.lookup("方案", send, "page", { mode: "more", query: "方案" });
    expect(fetch.mock.calls[1][3]).toHaveLength(rows[0].remainingRelevantCount);
    expect(rows[1].nextAction.startsWith(firstAction)).toBe(false);
    expect(rows.flatMap(r => r.historicalReference?.map(v => v.content))).toEqual(data);
    for (const r of rows) {
      expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(maxReceiptBytes);
      expect(r.historicalReference?.every(v => v.attachmentName === name)).toBe(true);
    }
  });

  it("never consumes the hint or loops on an oversized single reference, with a standalone fallback when possible", () => {
    const meta = { hit1Id: "passage", hit1Start: 0, hit1End: 1024, hit1FieldType: "userText", hit1Fingerprint: "a".repeat(64) };
    const request = { query: "编号" };
    const huge = "\u0001".repeat(1024);
    const e = new MemoryEvidence();
    const oversized = e.select(request, [huge], { ...meta }, false, { foreground: true });
    expect(oversized.result).toMatchObject({ status: "unavailable", reason: "receipt_too_large", retryable: false,
      historicalReference: null, application: { foreground: true } });
    expect(e.page(request.query)).toEqual([]);
    const safe = new MemoryEvidence().select(request, ["a"], {}, false).result;
    const overhead = Buffer.byteLength(JSON.stringify(safe)) - 1 + Buffer.byteLength(',"fieldType":"userText"');
    const body = huge.slice(0, Math.floor((maxReceiptBytes - overhead) / 6));
    const fallback = e.select(request, [body], { ...meta }, false, { reason: "application_not_found" });
    expect(fallback.result).toMatchObject({ historicalReference: null, retryable: true, hasMoreRelevantEvidence: true });
    expect(e.page(request.query)).toHaveLength(1);
    const more = e.select({ ...request, mode: "more" }, [body], { ...meta }, false);
    expect(more.out).toEqual([body]);
    expect(more.result.nextAction.startsWith(firstAction)).toBe(true);
  });

  it.each(["withdrawn", "replace", "permission", "failure", "timeout"])("closes a combined call on %s", async test => {
    const owner = new AbortController();
    const recall = vi.fn(async () => ["旧证据"]);
    if (test === "failure") recall.mockRejectedValueOnce(Error("offline"));
    if (test === "timeout") recall.mockImplementationOnce(() => new Promise(() => {}));
    const trace = vi.fn();
    const m = new RealtimeMemory({ lifetime: owner.signal, recall, trace }, life);
    const send = vi.fn(async (_r: RecallResult) => {});
    let done!: (value?: { foreground: true }) => void;
    const pending = m.lookup("交付", send, "one", { query: "交付" }, undefined, new Promise(resolve => { done = resolve; }));
    await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup_ready" })));
    if (test === "permission") owner.abort();
    if (test === "replace") m.reset();
    done(test === "withdrawn" ? undefined : { foreground: true });
    await pending;
    expect(m.pendingCount).toBe(0);
    if (test === "withdrawn") expect(send).not.toHaveBeenCalled();
    else expect(send.mock.calls[0][0]).toMatchObject({ application: { foreground: true }, historicalReference: null,
      reason: ({ permission: "invalidated", replace: "correction", failure: "service_error", timeout: "timeout" })[test] });
  });

  it("does not compare positions between unrelated fields or field versions", () => {
    const e = new MemoryEvidence();
    const take = (query: string, field: string, version: string, text: string) =>
      e.select({ query }, [text], { hit1Id: "t", hit1FieldType: field, hit1Fingerprint: version, hit1Start: 0, hit1End: 60 }, false).out;
    expect(take("a", "userText", "a", "用户原话")).toHaveLength(1);
    expect(take("b", "agentText", "a", "实现结果")).toHaveLength(1);
    expect(take("c", "agentText", "b", "新结果")).toHaveLength(1);
    expect(take("d", "summary", "c", "新结果。")).toHaveLength(0);
  });

  it("presents an earlier fact before the next retrieval settles, with no second lookup for an in-flight duplicate", async () => {
    const feedback: FeedbackEvent[] = [];
    let release!: (x: string[]) => void;
    const recall = vi.fn().mockResolvedValueOnce(["主图配色确认使用浅棕。"])
      .mockImplementationOnce(() => new Promise(r => { release = r; }));
    const memory = new RealtimeMemory({ recall, lifetime: life, feedback: e => feedback.push(e) }, life);
    const deliver = vi.fn(async (_r: RecallResult) => {});
    await memory.lookup("青山 配色", deliver);
    const progress = "主图配色确认使用浅棕，正在查交接代号。";
    const second = memory.lookup("青山 交接", deliver, "b", { query: "青山 交接", progress });
    expect(feedback.at(-1)).toMatchObject({ stage: "lookup", call: "b", progress });
    await memory.lookup("青山 交接", deliver, "c");
    expect(deliver.mock.calls.at(-1)?.[0]).toMatchObject({ reason: "duplicate", retryable: false });
    release(["第二项"]);
    await second;
    expect(recall).toHaveBeenCalledTimes(2);
  });
  it("never delivers unused pages across inputs, owner changes or expiry", async () => {
    const user = new AbortController();
    const port = { lifetime: user.signal, recall: paged(() => ["a", "b", "c", "d", "private"]) };
    const memory = new RealtimeMemory(port, life);
    const deliver = vi.fn(async (_r: RecallResult) => {});
    for (const reason of ["reset", "owner", "expiry"]) {
      await memory.lookup("first " + reason, deliver);
      if (reason === "reset") memory.reset();
      if (reason === "owner") { user.abort(); port.lifetime = new AbortController().signal; }
      if (reason === "expiry") vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31_000);
      await memory.lookup("first " + reason, deliver, "more", { query: "first " + reason, mode: "more" });
      expect(deliver.mock.calls.at(-1)?.[0].historicalReference).toBeNull();
      vi.restoreAllMocks();
    }
  });
});

describe("multiple active tasks without a tool-call task ID", () => {
  const query = "青山 交接";
  const rows = Array.from({ length: 8 }, (_, i) => "交付" + i + "x".repeat(720));
  function setup(recall = paged(() => rows)) {
    const life = new AbortController().signal;
    const port = { lifetime: life, recall };
    const history = new RecallHistory();
    const m = new RealtimeMemory(port, life, history);
    m.restore("history", false, []);
    m.trace("voice");
    const activate = (id: number) => m.task("task_active", id, undefined, undefined, "spoken_summary");
    activate(2);
    activate(6);
    const send = vi.fn(async (_r: RecallResult) => {});
    const ask = async (mode: "refine" | "more" | "replace", q = query) => {
      await m.lookup(q, send, undefined, { query: q, mode });
      return send.mock.calls.at(-1)![0];
    };
    return { m, port, recall, history, send, ask, activate };
  }

  it("continues six outstanding passages through actions and identical task refreshes, once each", async () => {
    vi.useFakeTimers();
    const { ask, m, recall, activate } = setup();
    const results = [await ask("refine")];
    m.trace("action_dispatched");
    m.task("task_done", 8);
    activate(6);
    for (const ms of [4580, 1675, 2000]) {
      vi.advanceTimersByTime(ms);
      results.push(await ask("more"));
    }
    expect(results.map(r => r.remainingRelevantCount)).toEqual([6, 4, 2, 0]);
    expect(results.map(r => r.hasMoreRelevantEvidence)).toEqual([true, true, true, false]);
    expect(results.flatMap(r => r.historicalReference?.map(v => v.content))).toEqual(rows);
    expect(results.map(r => r.nextAction.startsWith(firstAction))).toEqual([true, false, false, false]);
    expect(recall.mock.calls.map(c => c[3]?.length)).toEqual([undefined, 6, 4, 2]);
    expect(await ask("more")).toMatchObject({ status: "exhausted", retryable: false, historicalReference: null });
    expect(recall).toHaveBeenCalledTimes(4);
  });

  it("deduplicates within this turn, sharing the first hint across combined and independent lookups", async () => {
    const { m, send, ask, recall } = setup(paged(q => q === query ? ["共同", "甲"] : ["共同", "乙"]));
    await m.lookup(query, send, "pair", { query }, undefined, Promise.resolve({ foreground: true }));
    expect(send.mock.calls[0][0].nextAction).toContain(firstAction);
    expect((await ask("refine")).historicalReference).toBeNull();
    const second = await ask("refine", "新线索");
    expect(second.historicalReference?.map(r => r.content)).toEqual(["乙"]);
    expect(second.nextAction).not.toContain(firstAction);
    expect(recall).toHaveBeenCalledTimes(2);
    m.trace("voice");
    expect((await ask("refine")).nextAction).toContain(firstAction);
  });

  it("only continues the exact query and revalidates the recorded identity and content", async () => {
    let data = rows;
    const { ask, recall } = setup(paged(() => data));
    await ask("refine");
    expect((await ask("more", "青山交接")).historicalReference).toBeNull();
    expect((await ask("more", "其他方向")).historicalReference).toBeNull();
    expect(recall).toHaveBeenCalledOnce();
    data = [...rows.slice(0, 2), "已修改", rows[3]];
    const next = await ask("more");
    expect(next.historicalReference?.map(v => v.content)).toEqual([rows[3]]);
    expect(next.hasMoreRelevantEvidence).toBe(false);
    expect(recall.mock.calls[1][3]).toHaveLength(6);
  });

  it("does not offer more for uncheckable passages, including a repeated query", async () => {
    const { ask, recall } = setup();
    recall.mockImplementation(async () => rows);
    for (const r of [await ask("refine"), await ask("refine")]) {
      expect(r).toMatchObject({ hasMoreRelevantEvidence: false, remainingRelevantCount: 0 });
      expect(r.remainingTopics).toBeUndefined();
      expect(r.nextAction).not.toContain("Use more");
    }
    expect((await ask("more")).historicalReference).toBeNull();
    expect(recall).toHaveBeenCalledOnce();
  });

  it.each(["turn", "replace", "third", "survivor", "swap", "reset", "owner", "conflict", "timeout", "peer"])
    ("discards the unassigned page on %s", async kind => {
      vi.useFakeTimers();
      const { m, port, ask, activate, recall, send, history } = setup();
      await ask("refine");
      if (kind === "turn") m.trace("voice");
      if (kind === "replace") await ask("replace", "用户更正");
      if (kind === "third") activate(7);
      if (kind === "survivor") m.task("task_done", 6);
      if (kind === "swap") { m.task("task_removed", 2); activate(3); }
      if (kind === "reset") m.reset();
      if (kind === "owner") port.lifetime = new AbortController().signal;
      if (kind === "conflict") m.inputConflict();
      if (kind === "timeout") vi.advanceTimersByTime(30_000);
      const next = kind === "peer" ? new RealtimeMemory(port, port.lifetime, history) : m;
      if (kind === "peer") next.restore("history", true, [{ id: 2, state: "active" }, { id: 6, state: "active" }]);
      const calls = recall.mock.calls.length;
      await next.lookup(query, send, "next", { query, mode: "more" });
      expect(send.mock.calls.at(-1)![0]).toMatchObject({ historicalReference: null, hasMoreRelevantEvidence: false });
      expect(recall).toHaveBeenCalledTimes(calls);
    });

  it("restores a pending page after an unsent duplicate or a rejected more, without repeating the first hint", async () => {
    const { m, ask, recall } = setup();
    await ask("refine");
    await m.lookup(query, async () => false as const);
    await m.lookup(query, async () => m.trackResult("event", "p", 1), "p", { query, mode: "more" });
    m.limitExceeded("event");
    const next = await ask("more");
    expect(next.historicalReference?.map(v => v.content)).toEqual(rows.slice(2, 4));
    expect(next.nextAction).not.toContain(firstAction);
    expect(recall.mock.calls.map(c => c[3]?.length)).toEqual([undefined, 6, 6]);
  });

  it("keeps the verified task's page after an unassigned result fails to send", async () => {
    const { m, ask, activate } = setup();
    m.task("task_done", 6);
    await ask("refine");
    activate(6);
    await m.lookup(query, async () => false as const);
    m.task("task_done", 6);
    expect((await ask("more")).historicalReference?.map(v => v.content)).toEqual(rows.slice(2, 4));
  });

  it("drops late evidence when speech changes without revoking the application's input scope", async () => {
    const { m, ask, recall } = setup();
    const input = m.requestScope;
    let finish!: (items: string[]) => void;
    recall.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const late = ask("refine");
    m.trace("voice");
    const fresh = await ask("refine");
    finish(["过时的内容"]);
    expect(await late).toMatchObject({ historicalReference: null, hasMoreRelevantEvidence: false, retryable: false });
    expect(input.aborted).toBe(false);
    expect(fresh.nextAction).toContain(firstAction);
    expect((await ask("more")).historicalReference?.map(v => v.content)).toEqual(rows.slice(2, 4));
  });

  it("does not fall back to a survivor's older same-name page, or discard unrelated pages", async () => {
    let prefix = "旧";
    const { m, ask, activate, recall } = setup(paged(q => rows.map(r => prefix + q + r)));
    m.task("task_done", 6);
    await ask("refine");
    await ask("refine", "其他");
    activate(6);
    prefix = "新";
    await ask("refine");
    m.task("task_done", 6);
    prefix = "旧";
    expect((await ask("more")).historicalReference).toBeNull();
    expect(recall).toHaveBeenCalledTimes(3);
    expect((await ask("more", "其他")).newEvidenceCount).toBe(2);
    expect((await ask("refine")).newEvidenceCount).toBe(2);
  });
});

describe("history, task, direction and delivery", () => {
  const task = { id: 4, state: "active" };
  const life = new AbortController().signal;
  const page = ["主图配色确认使用浅棕。", "2", "3", "4", "5"];
  const collect = () => vi.fn(async (_r: RecallResult) => {});
  it("keeps the verified task page across repeated input conflicts and isolates ambiguous work", async () => {
    const recall = paged(() => page);
    const m = new RealtimeMemory({ lifetime: life, recall }, life);
    const send = collect();
    const more = () => m.lookup("产品", send, "page", { query: "产品", mode: "more" });
    m.task("task_active", 4);
    await m.lookup("产品", send);
    m.inputConflict();
    m.inputConflict();
    await m.lookup("产品", send);
    expect(recall).toHaveBeenCalledOnce();
    expect(send.mock.calls.at(-1)?.[0].newEvidenceCount).toBe(0);
    m.task("task_active", 5);
    m.inputConflict();
    await more();
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toBeNull();
    m.task("task_removed", 5);
    await more();
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toMatchObject([{ content: "5" }]);
  });
  it("keeps separate pages across voice, queued, multiple active and bounded reactivation", async () => {
    const recall = paged(query => query === "产品" ? page : ["a", "b", "c", "d", "e"]);
    const m = new RealtimeMemory({ lifetime: life, recall }, life);
    const send = collect();
    const more = (query: string) => m.lookup(query, send, "page", { query, mode: "more" });
    m.task("task_active", 4);
    await m.lookup("产品", send);
    m.trace("voice");
    await m.lookup("设计", send);
    m.task("task_queued", 4);
    m.task("task_active", 2);
    await more("产品");
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toBeNull();
    m.task("task_active", 4);
    await more("产品");
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toBeNull();
    m.task("task_done", 2);
    await more("产品");
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toMatchObject([{ content: "5" }]);
    m.task("task_done", 4);
    m.task("task_active", 4);
    await more("设计");
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toMatchObject([{ content: "e" }]);
    await m.lookup("产品", send);
    expect(recall).toHaveBeenCalledTimes(4);
    m.task("task_done", 4);
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31_000);
    m.task("task_active", 4);
    await m.lookup("产品", send);
    expect(recall).toHaveBeenCalledTimes(5);
    m.task("task_removed", 4);
    m.task("task_active", 4);
    await more("产品");
    expect(send.mock.calls.at(-1)?.[0].historicalReference).toBeNull();
  });
  it.each(["resume", "history", "owner", "deleted", "unconfirmed"])("revalidates a previously sent fact on %s", async mode => {
    const history = new RecallHistory();
    const first = new AbortController();
    const port = { lifetime: life, recall: vi.fn(async () => ["蓝山编号为孔雀蓝。"]), trace: vi.fn() };
    const a = new RealtimeMemory(port, first.signal, history);
    a.restore("H", false, []);
    a.task("task_active", 4);
    const send = collect();
    await a.lookup("蓝山", send);
    a.trackResult("ack", "call", 0);
    a.accepted("ack");
    first.abort();
    if (mode === "owner") port.lifetime = new AbortController().signal;
    if (mode === "deleted") port.recall.mockResolvedValue([]);
    const b = new RealtimeMemory(port, life, history);
    b.restore(mode === "history" ? "new" : "H", mode !== "unconfirmed", [task]);
    if (mode === "unconfirmed") b.task("task_active", 4);
    expect(send).toHaveBeenCalledOnce();
    await b.lookup("蓝山", send);
    expect(send.mock.calls[1][0]).toMatchObject({ historicalReference: mode === "deleted" ? null : [{ content: "蓝山编号为孔雀蓝。" }],
      newEvidenceCount: mode === "resume" || mode === "deleted" ? 0 : 1 });
    if (mode === "resume") expect(port.trace).toHaveBeenCalledWith(expect.objectContaining({
      stage: "retrieved", task: 4, metrics: expect.objectContaining({ redelivered: 1, revalidated: 1, noGain: 0 }),
    }));
    await b.lookup("蓝山", send);
    expect(send.mock.calls[2][0].historicalReference).toBeNull();
    expect(port.recall).toHaveBeenCalledTimes(2);
  });
  it("rechecks an outstanding page on a new peer without leaking edits or consuming the earlier page", async () => {
    const history = new RecallHistory();
    const send = collect();
    let last = "removed";
    const port = { lifetime: life, recall: paged(() => [...page, last]) };
    const first = new RealtimeMemory(port, life, history);
    first.restore("history", false, []);
    first.task("task_active", 4);
    await first.lookup("项目", send);
    const next = new RealtimeMemory(port, life, history);
    next.restore("history", true, [task]);
    last = "other";
    await next.lookup("项目", send, "m", { query: "项目", mode: "more" });
    expect(send.mock.calls[1][0].historicalReference).toMatchObject([{ content: "5" }]);
    await next.lookup("项目", send);
    expect(send.mock.calls[2][0].historicalReference).toMatchObject(page.slice(0, 4).map(content => ({ content })));
  });
  it.each([true, false])("promotes an early call only on an exact typed submission match (%s)", async match => {
    const recall = paged(() => page);
    const m = new RealtimeMemory({ lifetime: life, recall }, life);
    const send = collect();
    m.typed("id-1");
    await m.lookup("产品", send);
    expect(send.mock.calls[0][0].newEvidenceCount).toBe(4);
    m.task("task_active", 4, undefined, match ? "id-1" : undefined);
    await m.lookup("产品", send, "page", { query: "产品", mode: "more" });
    expect(send.mock.calls[1][0].historicalReference).toEqual(match ? [{ content: "5", fieldType: "summary" }] : null);
  });
  it("continues a temporary voice page after a brief speech pause and late task assignment", async () => {
    vi.useFakeTimers();
    const recall = paged(() => [...page, "6", "7", "8"]);
    const send = collect();
    const m = new RealtimeMemory({ lifetime: life, recall }, life);
    m.trace("voice");
    await m.lookup("版本", send);
    m.trace("voice_quiet");
    vi.advanceTimersByTime(162);
    m.trace("voice");
    m.trace("voice_quiet");
    vi.advanceTimersByTime(12_000);
    m.task("task_active", 3, undefined, undefined, "spoken_summary");
    await m.lookup("版本", send, "next", { query: "版本", mode: "more" });
    expect(send.mock.calls[1][0].historicalReference?.map(x => x.content)).toEqual(["5", "6", "7", "8"]);
    expect(recall.mock.calls[1][3]).toHaveLength(4);
    expect(send.mock.calls[1][0].nextAction).not.toContain(firstAction);
    await m.lookup("版本", send);
    expect(recall).toHaveBeenCalledTimes(2);
    await m.lookup("另一个方向", send);
    expect(send.mock.calls[3][0].newEvidenceCount).toBe(0);
  });
  it.each(["typed", "other", "stop", "changed", "ambiguous", "conflict", "late", "new_voice", "expired"])
    ("does not bind a provisional page across %s", async mode => {
      vi.useFakeTimers();
      const recall = paged(() => page);
      const m = new RealtimeMemory({ lifetime: life, recall }, life);
      const send = collect();
      m.trace("voice");
      await m.lookup("版本", send);
      if (mode === "stop") m.finish();
      if (mode === "conflict") m.inputConflict();
      if (mode === "late") { m.trace("voice_quiet"); vi.advanceTimersByTime(3000); m.trace("voice"); }
      if (mode === "expired") vi.advanceTimersByTime(31_000);
      m.task("task_active", 1, undefined, undefined, ["typed", "other"].includes(mode) ? mode : "spoken_summary");
      if (mode === "ambiguous") { m.task("task_active", 2); m.task("task_done", 2); }
      if (mode === "new_voice") m.trace("voice");
      if (mode === "changed") await m.lookup("另一方向", send, "new", { query: "另一方向", mode: "more" });
      await m.lookup("版本", send, "page", { query: "版本", mode: "more" });
      expect(send.mock.calls.at(-1)?.[0].historicalReference).toBeNull();
      expect(recall).toHaveBeenCalledOnce();
    });
  it("invalidates an in-flight page on a task switch without cancelling ordinary speech", async () => {
    let resolve!: (value: string[]) => void;
    const m = new RealtimeMemory({ lifetime: life, recall: () => new Promise(r => { resolve = r; }) }, life);
    const send = collect();
    m.task("task_active", 1);
    const pending = m.lookup("设计", send);
    m.trace("voice");
    m.task("task_removed", 1);
    m.task("task_active", 2);
    resolve(page);
    await pending;
    expect(send.mock.calls[0][0]).toMatchObject({ historicalReference: null, retryable: false });
  });
});
