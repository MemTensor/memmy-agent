import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryTrace, publicRow } from "../src/main/side-dive/memory-trace.js";
import { controlCounts } from "../src/main/side-dive/native-observation.js";
import { RealtimeMemory, type RecallEvent } from "../src/main/side-dive/realtime-memory.js";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("SideDive memory diagnostics", () => {
  it("classifies packets and traces application and visibility timings without payloads", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const packets = ["input.accepted", "memory.update.chunk", "memory.update", "memory.attachment.request",
      "computer.commands", "tool.call", "private-event"].map(type => ({ type, text: "private-text" }));
    const counts = controlCounts(packets);
    expect(counts).toEqual({ inputAcks: 1, memoryUpdates: 2, contextRequests: 1, commandBatches: 1, toolCalls: 1, otherPackets: 1 });
    const metrics = { ...counts, labels: 1, launchMs: 125, foregroundMs: 301, targetMs: 17, accessMs: 11,
      inputKind: "key", beforeVisible: 1, layoutToVisibleMs: 2137, lastBusiness: "label", pendingCommands: 2 };
    trace.record({ stage: "stall_ongoing", diskOnly: true, metrics: { ...metrics, file: "/private-path" } });
    trace.close();
    const log = readFileSync(join(root, "side-dive-memory.jsonl"), "utf8");
    expect(log).not.toContain("private");
    expect(JSON.parse(log).metrics).toEqual(metrics);
  });
  it("measures signed dispatch offsets from the correct utterance and subtask, ignoring uncertain and visual work", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const now = vi.spyOn(Date, "now");
    const emit = (at: number, stage: string, task?: number, rest: Partial<RecallEvent> = {}, turn = 1) => {
      now.mockReturnValue(at);
      trace.record({ stage, peer: "p", task, turn, ...rest });
    };
    try {
      emit(100, "voice");
      emit(200, "first_action");
      emit(250, "action_dispatched", 1, { reason: "mark" });
      emit(260, "dispatch_observed", 1, { reason: "move", dispatchAt: 255, metrics: { status: "sent" } });
      emit(270, "dispatch_observed", 1, { reason: "key", dispatchAt: 260, metrics: { status: "not_sent" } });
      emit(300, "open_app_requested", 1, { call: "private-call" });
      emit(310, "command_offered", 1, { reason: "open_app", call: "private-call" });
      trace.visual("app_lookup", "found", { lookupMs: 50 });
      emit(720, "dispatch_observed", 1, { reason: "open_app", dispatchAt: 400, metrics: { status: "sent" } });
      emit(790, "dispatch_observed", 2, { reason: "type", dispatchAt: 750, metrics: { status: "uncertain" } });
      emit(1560, "voice_quiet", 2, { metrics: { quietMs: 560 } });
      emit(1700, "voice", 3, {}, 2);
      emit(1800, "dispatch_observed", 2, { reason: "type", dispatchAt: 1600, metrics: { status: "sent" } });
      emit(2800, "voice_quiet", 3, { metrics: { quietMs: 560 } }, 2);
      emit(3000, "typing", 4, {}, 3);
      emit(3400, "dispatch_observed", 4, { reason: "scroll", dispatchAt: 3150, metrics: { status: "sent" } }, 3);
      trace.close();
      const data = readFileSync(join(root, "side-dive-memory.jsonl"), "utf8");
      expect(data).not.toContain("private-call");
      const rows = data.trim().split("\n").map(line => JSON.parse(line));
      expect(rows.find(r => r.stage === "app_lookup").call).toBe(rows.find(r => r.stage === "open_app_requested").call);
      const quiet = rows.filter(r => r.stage === "voice_quiet");
      expect(quiet[0].work).toMatchObject({ firstDispatchMs: -600, firstAppRequestMs: -700, firstForegroundMs: -280,
        firstOperation: "open_app", confirmed: 1, uncertain: 1,
        tasks: [{ task: 1, confirmed: 1, firstDispatchMs: -600 }, { task: 2, confirmed: 0, uncertain: 1 }] });
      expect(quiet[1].work.confirmed).toBe(0);
      expect(quiet[1].work.firstDispatchMs).toBeUndefined();
      expect(rows.at(-4).work).toMatchObject({ firstInputMs: 600, longestGapMs: 1200, subtask: { task: 2, firstDispatchMs: 600 } });
      expect(rows.at(-1).work).toMatchObject({ confirmed: 1, firstDispatchMs: 150 });
    } finally { now.mockRestore(); }
  });

  it("stores observation decisions on disk without exposing them to the debug window", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const metrics = { action: "observe_only", blockedReason: "physical_input", transportState: "connected",
      physicalInputChanged: 1, businessGapMs: 15242, controlGapMs: 1060, controlMessageCount: 17,
      wouldRecover: 0, speaking: 0, pendingWrites: 0, pendingAudioBytes: 0 };
    trace.record({ stage: "stall_observed", diskOnly: true, metrics });
    expect(trace.view.events).toEqual([]);
    trace.close();
    expect(JSON.parse(readFileSync(join(root, "side-dive-memory.jsonl"), "utf8")).metrics).toEqual(metrics);
  });

  it("counts only sent evidence within an unambiguous task and distinguishes screen feedback from dispatch", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const emit = (stage: string, data: Partial<RecallEvent> = {}) =>
      trace.record({ stage, peer: "p", turn: 1, diskOnly: true, ...data });
    const lookup = (call: string, references: string[], delivered = true) => {
      emit("lookup", { call });
      emit("retrieved", { call, references });
      emit(delivered ? "sent" : "not_sent", { call });
    };
    trace.overlay("marks");
    emit("voice");
    emit("voice_quiet", { metrics: { quietMs: 560 } });
    emit("task_active", { metrics: { taskId: 5 } });
    lookup("lost", ["private A"], false);
    lookup("first", ["private A", "private B"]);
    lookup("second", ["private   A", "private C"]);
    trace.overlay("marks");
    trace.overlay("marks");
    trace.overlay("clarification");
    emit("task_active", { metrics: { taskId: 6 } });
    lookup("ambiguous", ["private C"]);
    emit("task_removed", { metrics: { taskId: 5 } });
    lookup("another", ["private C"]);
    emit("invalidated");
    lookup("invalid", ["private C"]);
    expect(trace.view.events).toEqual([]);
    trace.close();
    const data = readFileSync(join(root, "side-dive-memory.jsonl"), "utf8");
    expect(data).not.toContain("private");
    const rows = data.trim().split("\n").map(line => JSON.parse(line));
    const sent = rows.filter(row => row.stage === "sent");
    expect(sent.map(row => [row.task, row.newReferences, row.repeatedReferences])).toEqual([
      [5, 2, 0], [5, 1, 1], [undefined, undefined, undefined], [6, 1, 0], [undefined, undefined, undefined],
    ]);
    expect(rows[1].voiceEndEstimate).toBe(rows[1].at - 560);
    expect(rows.filter(row => row.stage.endsWith("_visible")).map(row => row.reason)).toEqual(["marks", "clarification"]);
  });

  it("matches transport acknowledgements once across turns and publishes them to the debug window", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "test");
    const lifetime = new AbortController().signal;
    const memory = new RealtimeMemory({ lifetime, recall: vi.fn(), trace: e => trace.record(e) }, lifetime);
    memory.trace("voice");
    memory.trace("lookup", { call: "private-call" });
    memory.trackResult("private-event", "private-call", memory.currentTurn);
    memory.reset();
    memory.trace("voice");
    memory.accepted(undefined);
    memory.accepted("unrelated");
    memory.accepted("private-event");
    memory.accepted("private-event");
    expect(trace.view.events.map(e => e.stage)).toEqual(["voice", "lookup", "voice", "result_accepted"]);
    trace.close();
    const data = readFileSync(join(root, "side-dive-memory.jsonl"), "utf8");
    expect(data).not.toMatch(/private-call|private-event/);
    const rows = data.trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(5);
    expect(rows[2]).toMatchObject({ stage: "scope_changed", reason: "correction" });
    expect(rows[4]).toMatchObject({ stage: "result_accepted", turn: 1, call: rows[1].call, elapsedMs: expect.any(Number) });
  });

  it("bounds unacknowledged events and isolates diagnostic errors", () => {
    const lifetime = new AbortController().signal;
    const trace = vi.fn(() => { throw Error("broken logger"); });
    const memory = new RealtimeMemory({ lifetime, recall: vi.fn(), trace }, lifetime);
    for (let i = 0; i < 65; ++i) memory.trackResult(String(i), "call", 0);
    memory.accepted("0");
    expect(trace).not.toHaveBeenCalled();
    memory.accepted("64");
    expect(trace).toHaveBeenCalledOnce();
  });

  it("logs a lookup and the actual send separately without logging references, credentials or raw call IDs", async () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const signal = new AbortController().signal;
    const lookup = new RealtimeMemory({
      lifetime: signal, trace: event => trace.record(event),
      async recall(_q, _s, report) {
        report?.({ model: "Xenova/bge-small-zh-v1.5", hit1FieldType: "agentText", hit1DenseRank: 2,
          projectChecked: 4, projectKept: 1, projectIdentifier: 3, projectSplit: 1, projectName: "private project",
          dateKind: "weekday", dateMs: 0.3, hit1DateSource: "attachment", hit1RankBefore: 7, hit1RankAfter: 1, local: 3, dim: 512, queryMs: 4, error: "forbidden", fallback: "invalid response with content",
          hit1Id: "trace_example", hit1Source: "codex", hit1AttachmentName: "private.txt", hit1CreatedAt: new Date(2026, 11, 24, 12).toISOString(),
          hit1Start: 350, hit1End: 367, hit1Length: 512 });
        return ["private reference"];
      },
    }, signal);
    let release!: () => void;
    const send = new Promise<void>(resolve => { release = resolve; });
    const work = lookup.lookup("兰亭 周报", () => send, "sensitive-id", { query: "兰亭 周报", progress: "口令 supersecret" });
    await vi.waitFor(() => expect(trace.view.events.at(-1)?.stage).toBe("retrieved"));
    expect(trace.view.events.at(-1)?.references).toEqual(["private reference"]);
    expect(JSON.stringify(trace.view.events.map(publicRow))).not.toContain("private reference");
    expect(JSON.stringify(trace.view.events)).not.toContain("trace_example");
    release();
    await work;
    expect(trace.view.events.at(-1)?.stage).toBe("sent");
    trace.record({ stage: "lookup", query: "password = supersecret" });
    trace.record({ stage: "invalidated" });
    expect(trace.view.events.map(e => e.stage)).toEqual(["invalidated"]);
    trace.close();
    const path = join(root, "side-dive-memory.jsonl");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const data = readFileSync(path, "utf8");
    expect(data).not.toMatch(/supersecret|sensitive-id|forbidden|invalid response|private reference|private.txt|private project/);
    const rows = data.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => row.stage)).toEqual(["lookup", "progress_received", "retrieved", "sent", "lookup", "invalidated"]);
    expect(rows[1]).toMatchObject({ stage: "progress_received", reason: "credential" });
    expect(rows[0].query).toBe("兰亭 周报");
    expect(rows[0].metrics.segmentationRetry).toBe(0);
    expect(rows[2].metrics).toMatchObject({ projectChecked: 4, projectKept: 1, projectIdentifier: 3, projectSplit: 1 });
    expect(rows[2]).toMatchObject({ provider: "local", model: "Xenova/bge-small-zh-v1.5", metrics: { local: 3, dim: 512, queryMs: 4, dateKind: "weekday", dateMs: 0.3 }, count: 1 });
    expect(rows[2].hits).toEqual([{ id: "trace_example", source: "codex", createdAt: "2026-12-24",
      fieldType: "agentText", denseRank: 2, dateSource: "attachment", rankBefore: 7, rankAfter: 1, start: 350, end: 367, length: 512 }]);
    expect(rows[3].call).toBe(rows[0].call);
  });

  it("preserves the task clock across speech and verified reconnects, excluding queued time and redelivery", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    const task = (stage: string, peer: string, reason?: string) =>
      trace.record({ stage, peer, reason, metrics: { taskId: 4 }, diskOnly: true });
    try {
      task("task_active", "a");
      now.mockReturnValue(300);
      trace.record({ stage: "voice", peer: "a", turn: 1 });
      trace.record({ stage: "lookup", peer: "a", call: "a", turn: 1 });
      now.mockReturnValue(500);
      task("task_queued", "a");
      now.mockReturnValue(5500);
      task("task_active", "a");
      trace.record({ stage: "peer_error", peer: "a" });
      now.mockReturnValue(6500);
      task("task_active", "b", "resume");
      trace.record({ stage: "registered", peer: "b", metrics: { continuing: 1 } });
      trace.record({ stage: "lookup", peer: "b", call: "b" });
      trace.record({ stage: "retrieved", peer: "b", call: "b", references: ["not logged"] });
      trace.record({ stage: "sent", peer: "b", call: "b", metrics: { redelivered: 1, fresh: 0 } });
      trace.visual("reply_visible", "progress", { replyId: 1 });
      now.mockReturnValue(6700);
      task("task_done", "b");
      trace.close();
      const data = readFileSync(join(root, "side-dive-memory.jsonl"), "utf8");
      expect(data).not.toContain("not logged");
      const rows = data.trim().split("\n").map(s => JSON.parse(s));
      expect(rows.find(r => r.stage === "sent")).toMatchObject({ task: 4, newReferences: 0, redeliveredReferences: 1 });
      expect(rows.at(-1).taskTiming).toMatchObject({ elapsedMs: 1600, firstVisibleMs: 1400, pausedMs: 5000,
        longestSilenceMs: 1400, longestBusinessGapMs: 1200, calls: 2 });
    } finally { now.mockRestore(); trace.close(); }
  });

  it("reports all card changes and feedback intervals without persisting contents", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const now = vi.spyOn(Date, "now").mockReturnValue(2000);
    try {
      const emit = (stage: string, metrics?: Record<string, number>) => trace.record({ stage, metrics, peer: "p", turn: 1, diskOnly: true });
      emit("voice");
      emit("voice_quiet", { quietMs: 560 });
      trace.visual("status_visible", "thinking", {});
      now.mockReturnValue(3000);
      emit("lookup");
      trace.visual("status_visible", "search", {});
      emit("sent");
      now.mockReturnValue(4100);
      trace.visual("reply_visible", "progress", { replyId: 9, visibleCount: 1 });
      now.mockReturnValue(5200);
      const packet = (stage: string, call: string) => trace.record({ stage, call, peer: "p", turn: 1, diskOnly: true });
      packet("sent", "second");
      now.mockReturnValue(5400);
      packet("result_accepted", "second");
      now.mockReturnValue(6100);
      packet("result_accepted", "stale");
      now.mockReturnValue(6800);
      trace.visual("reply_visible", "desktop", { replyId: 10, drawingId: 1 });
      now.mockReturnValue(7000);
      emit("task_finished");
      trace.close();
      const rows = readFileSync(join(root, "side-dive-memory.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
      expect(rows.filter(r => r.stage === "reply_visible").map(r => r.metrics.replyId)).toEqual([9, 10]);
      expect(rows.at(-1).timing).toMatchObject({ firstFeedbackMs: 560, firstMeaningfulMs: 2660, firstResultMs: 5360,
        firstPartialMs: 2660, firstAnswerOrActionMs: 5360,
        longestSilenceMs: 2700, receiptToResultMs: 1600, ackToResultMs: 1400, elapsedMs: 5560 });
    } finally { now.mockRestore(); trace.close(); }
  });

  it("distinguishes a failed submission, a stale connection and a service failure", async () => {
    const events: RecallEvent[] = [];
    const signal = new AbortController().signal;
    const recall = vi.fn().mockResolvedValueOnce(["example"]).mockResolvedValueOnce([]).mockRejectedValue(new Error("private"));
    const lookup = new RealtimeMemory({ lifetime: signal, trace: e => events.push(e), recall }, signal);
    await expect(lookup.lookup("demo", async () => { throw Error("offline"); })).rejects.toThrow("offline");
    expect(events.at(-1)?.stage).toBe("send_failed");
    await lookup.lookup("demo", async () => false as const);
    expect(events.at(-1)?.stage).toBe("not_sent");
    await lookup.lookup("demo", async () => {});
    expect(events.at(-1)).toMatchObject({ stage: "sent", reason: "service_error" });
  });
});
