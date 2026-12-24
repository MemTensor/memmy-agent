import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceDraft } from "../src/main/model-platform/qwen-live.js";
import type { PanelRun } from "../src/main/side-dive/panel-session.js";
import * as interpretation from "../src/main/side-dive/voice-interpretation.js";
import { SpeechGate, voiceSteering, type ReadSteering, type Steering } from "../src/main/side-dive/voice-steering.js";

function task(read: ReadSteering = async () => "unclear") {
  const run = { instruction: "Read the selected title", controller: new AbortController() } as PanelRun;
  const gate = new SpeechGate(run, read);
  const hold = () => {
    let release!: () => void;
    const pending = { wait: new Promise<void>(done => { release = done; }), release };
    run.voiceInput = pending;
    return () => {
      if (run.voiceInput === pending) run.voiceInput = undefined;
      pending.release();
    };
  };
  const release = hold();
  const turn = new AbortController();
  const preview = (text: string, extra?: Partial<VoiceDraft>) => gate.preview({
    signal: turn.signal, item: { channel: "voice", observedAtMs: 0, utterance: 1 }, stable: 0, text, ...extra,
  }, run.instruction);
  const wait = (allow = true) => gate.wait(allow, () => run.controller.signal.throwIfAborted());
  return { run, gate, preview, turn, hold, release, wait };
}

describe("resident voice steering", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => vi.useRealTimers());

  it("uses the model's relation in a single final read, independent of words that may be quoted", async () => {
    const classify = vi.spyOn(interpretation, "readDecision");
    try {
      const read = voiceSteering({ current: () => true, protocol: "qwen-omni-realtime", model: "unit-test",
        open: () => { throw Error("Unexpected connection"); } });
      const signal = new AbortController().signal;
      // Use identical text for every response. The client must not override the model with a word match.
      const input = { active: "Find the notice", spoken: "Stop.", paused: false, provisional: false,
        alternative: "Stop", amendmentReadings: [{ revision: 1, alternative: "The sign" }],
        recent: [{ op: "click", result: "sent", label: "Last item" }] } as const;
      const modes = {
        task_content: "amend", change_steps: "amend", new_goal: "replace", listening_check: "attention",
        status_question: "progress", acknowledgment: "encouragement", aside: "background",
        pause_work: "pause", resume_work: "resume", cancel_work: "stop", end_voice: "hangup", unclear: "unclear",
      };
      for (const [relation, expected] of Object.entries(modes)) {
        classify.mockResolvedValueOnce({ relation });
        expect(await read(input, signal)).toBe(expected);
      }
      expect(classify).toHaveBeenCalledTimes(Object.keys(modes).length);
      const [, , settings, query] = classify.mock.calls[0];
      expect(settings.tools).toHaveLength(1);
      expect(settings.tools[0].parameters).toMatchObject({
        required: ["relation"], properties: { relation: { enum: Object.keys(modes) } },
      });
      expect(query).toMatchObject({ spoken: input.spoken, alternative: input.alternative,
        active: input.active, amendmentReadings: input.amendmentReadings, recent: input.recent });
      classify.mockResolvedValueOnce({ mode: "attention" });
      expect(await read({ ...input, provisional: true }, signal)).toBe("attention");
      classify.mockResolvedValueOnce({ mode: "stop" });
      expect(await read(input, signal)).toBe("unclear");
      classify.mockResolvedValueOnce({ relation: "cancel_work", extra: "unrecognized" });
      expect(await read(input, signal)).toBe("unclear");
    } finally {
      classify.mockRestore();
    }
  });

  it("accepts a read-only answer about the running task in the same final steering decision", async () => {
    const classify = vi.spyOn(interpretation, "readDecision");
    try {
      const read = voiceSteering({ current: () => true, protocol: "qwen-omni-realtime", model: "unit-test",
        open: () => { throw Error("Unexpected connection"); } });
      const signal = new AbortController().signal;
      const input = { active: "Read three items.\nMake it two.", original: "Read three items.", changes: ["Make it two."],
        lastExchange: { question: "How many now?", answer: "Two." }, spoken: "How many did I initially request?",
        provisional: false, paused: false };
      const answer = "You first requested three items.";
      classify.mockResolvedValueOnce({ relation: "status_question", answer });
      expect(await read(input, signal)).toEqual({ mode: "progress", answer });
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.calls[0][3]).toMatchObject({
        active: input.original, changes: input.changes, lastExchange: input.lastExchange, spoken: input.spoken,
      });
      expect(classify.mock.calls[0][2].tools[0].parameters).toMatchObject({
        properties: { answer: { type: "string" } },
      });
      for (const result of [{ relation: "change_steps", answer }, { relation: "status_question", answer, op: "click" }]) {
        classify.mockResolvedValueOnce(result);
        expect(await read(input, signal)).toBe("unclear");
      }
      classify.mockResolvedValueOnce({ relation: "status_question", answer });
      expect(await read({ ...input, provisional: true }, signal)).toBe("unclear");
    } finally { classify.mockRestore(); }
  });

  it("counts dispatched inputs beyond the evidence window and separates a miss from a delivery", () => {
    const { gate } = task();
    const row = { command: { op: "type", text: "private" }, displayID: 1, result: "sent" } as const;
    for (let n = 0; n < 7; ++n) gate.record(row);
    expect(gate.evidence().recent).toHaveLength(4);
    expect(gate.progress(false)).toContain("7 次操作都是输入文字");
    expect(gate.progress(false)).not.toContain("private");
    gate.record({ ...row, result: "not_sent" });
    expect(gate.progress(false)).toContain("没有发出");
    gate.record(row);
    expect(gate.progress(true)).toContain("a text entry");
    gate.record({ ...row, result: "uncertain" });
    expect(gate.progress(false)).toContain("还不能确认");
  });

  it("retains the user's words and ties only distinct audio alternatives to their revision", () => {
    const { gate } = task();
    expect(gate.evidence()).toEqual({});
    gate.amend("Change the spelling.", " Change the spelling. ");
    gate.amend("O A K\nS", "Oaks");
    gate.amend("Read only.", " ");
    gate.amend("Never mind the first word.", "Ignore the first word.");
    expect(gate.context("Original")).toBe("Original\nChange the spelling.\nO A K\nS\nRead only.\nNever mind the first word.");
    expect(gate.amendments).toEqual(["Change the spelling.", "O A K\nS", "Read only.", "Never mind the first word."]);
    expect(gate.amendmentReadings).toEqual([
      { revision: 2, alternative: "Oaks" }, { revision: 4, alternative: "Ignore the first word." },
    ]);
    expect(gate.evidence()).toEqual({ amendmentReadings: gate.amendmentReadings });
    expect(task().gate.evidence()).toEqual({});
  });

  it("keeps bounded native deliveries, never proposals, raw field values or failed typing payloads", () => {
    const { gate } = task();
    gate.record({ command: { op: "type", text: "not delivered" }, result: "proposed", displayID: 1 });
    expect(gate.evidence()).toEqual({});
    gate.record({ command: { op: "move", x: 30, y: 50 }, result: "sent", displayID: 1 });
    gate.record({ command: { op: "click", x: 31, y: 49, note: "hidden" }, result: "sent",
      targetLabel: "Name", displayID: 1 });
    gate.record({ command: { op: "type", text: "Oak" }, result: "sent", displayID: 1,
      textEffect: "unchanged", targetLabel: "raw field" });
    gate.record({ command: { op: "type", text: "content" }, result: "not_sent", reason: "missing",
      targetLabel: "Unverified", displayID: 1 });
    gate.record({ command: { op: "type", text: "raw" }, result: "uncertain", displayID: 1 });
    const evidence = gate.evidence();
    gate.record({ command: { op: "type", text: "一".repeat(180) }, result: "sent", displayID: 1 });
    expect(evidence.recent).toEqual([
      { op: "click", result: "sent", label: "Name" }, { op: "type", result: "sent", text: "Oak", textEffect: "unchanged" },
      { op: "type", result: "not_sent", reason: "missing" }, { op: "type", result: "uncertain" },
    ]);
    expect(gate.evidence().recent?.at(-1)).toEqual({ op: "type", result: "sent" });
  });

  it("does not open a preview for an empty or unresolved fragment, or for work without a waiting action", async () => {
    const read = vi.fn<ReadSteering>(async () => "attention");
    const { preview, wait, release } = task(read);
    preview("Can you hear me?");
    await vi.advanceTimersByTimeAsync(1000);
    const finish = wait(false);
    await vi.advanceTimersByTimeAsync(1000);
    preview("", { preceding: [{ utterance: 1, transcript: "Keep going" }] });
    const action = wait();
    await vi.advanceTimersByTimeAsync(1000);
    preview("Go", { previous: [{ channel: "voice", observedAtMs: 0, utterance: 1 }] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).not.toHaveBeenCalled();
    release();
    await Promise.all([action, finish]);
  });

  it("reads only the settled combined transcript and immediately revokes it on a correction", async () => {
    const read = vi.fn<ReadSteering>(async () => "progress");
    const { preview, gate, wait, release } = task(read);
    const action = wait();
    const preceding = [{ utterance: 1, transcript: "Can you tell me" }];
    const text = "how far you got?";
    for (let i = 1; i <= text.length; i++) {
      preview(text.slice(0, i), { preceding });
      await vi.advanceTimersByTimeAsync(58);
    }
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    await action;
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0].spoken).toBe("Can you tell me\nhow far you got?");
    expect(gate.blocked(true)).toBe(false);
    expect(gate.blocked(false)).toBe(true);
    preview(text, { preceding, stable: text.length });
    expect(gate.blocked(true)).toBe(false);
    preview(text + " Change the selection.", { preceding });
    expect(gate.blocked(true)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    release();
  });

  it.each(["timer", "reading", "approved"] as const)(
    "rechecks speech after a restart at the %s boundary before allowing an input", async phase => {
      let revision = 0;
      const onset = { at: revision, current: () => revision };
      let finish!: (value: Steering) => void;
      const read = vi.fn<ReadSteering>(input => phase === "reading" && input.spoken === "first"
        ? new Promise(resolve => { finish = resolve; }) : Promise.resolve("encouragement"));
      const { preview, gate, wait, release } = task(read);
      const action = wait();
      preview("first", { onset });
      await vi.advanceTimersByTimeAsync(phase === "timer" ? 40 : 120);
      expect(gate.blocked(true)).toBe(phase !== "approved");
      revision++;
      expect(gate.blocked(true)).toBe(true);
      if (phase === "reading") finish("encouragement");
      await vi.advanceTimersByTimeAsync(1000);
      // A stability update cannot promote the original permit.
      preview("first", { stable: 5, onset });
      await vi.advanceTimersByTimeAsync(160);
      expect(gate.blocked(true)).toBe(true);
      expect(read).toHaveBeenCalledTimes(phase === "timer" ? 0 : 1);
      const retry = wait();
      preview("first with a new ending", { onset: { ...onset, at: revision } });
      await vi.advanceTimersByTimeAsync(100);
      expect(gate.blocked(true)).toBe(false);
      expect(read.mock.calls.at(-1)?.[0]).not.toHaveProperty("onset");
      await Promise.all([action, retry]);
      release();
    });

  it("hands off the complete utterance despite an unresolved read of an older burst", async () => {
    const read = vi.fn<ReadSteering>(() => new Promise(() => {}));
    const { preview, gate, wait, release } = task(read);
    let revision = 0;
    const onset = { at: revision, current: () => revision };
    const action = wait();
    preview("first", { onset });
    await vi.advanceTimersByTimeAsync(100);
    revision++;
    const final = gate.route(async () => gate.amend("first and second"));
    expect(read.mock.calls[0][1].aborted).toBe(true);
    release();
    await Promise.all([action, final]);
    expect(gate.amendments).toEqual(["first and second"]);
    expect(gate.blocked(true)).toBe(false);
  });

  it("never waits on a discarded preview before reading the next utterance", async () => {
    const read = vi.fn<ReadSteering>(async input => input.spoken === "first"
      ? new Promise<Steering>(() => {}) : "background");
    const { preview, wait, release, hold, gate } = task(read);
    const action = wait();
    preview("first");
    await vi.advanceTimersByTimeAsync(300);
    release();
    const next = hold();
    const other = new AbortController();
    preview("second", { signal: other.signal });
    expect(read.mock.calls[0][1].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    await action;
    expect(read).toHaveBeenCalledTimes(2);
    other.abort();
    expect(gate.blocked(true)).toBe(true);
    next();
  });

  it("coalesces slower revisions when recognition overtakes a pending read without delaying another turn", async () => {
    const read = vi.fn<ReadSteering>(input => input.spoken === "new" ? Promise.resolve("attention")
      : new Promise<Steering>(() => {}));
    const { gate, preview, wait, hold, release } = task(read);
    const action = wait();
    for (let i = 0; i < 8; i++) {
      preview("part ".repeat(i + 1));
      await vi.advanceTimersByTimeAsync(670);
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][1].aborted).toBe(true);
    expect(gate.blocked(true)).toBe(true);
    release();
    const next = hold();
    preview("new", { signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(2);
    await action;
    next();
  });

  it("revokes even a settled permission on a new empty fragment or unresolved predecessor", async () => {
    const { preview, gate, wait, release } = task(async () => "encouragement");
    for (const replacement of [{ text: "" }, {
      text: "continue", previous: [{ channel: "voice", observedAtMs: 0, utterance: 1 }],
    }]) {
      const action = wait();
      preview("continue");
      await vi.advanceTimersByTimeAsync(250);
      await action;
      expect(gate.blocked(true)).toBe(false);
      preview(replacement.text, replacement);
      expect(gate.blocked(true)).toBe(true);
    }
    release();
  });

  it("starts a final decision immediately and cannot restore permission from an old read", async () => {
    let old!: (mode: Steering) => void;
    const read = vi.fn<ReadSteering>(() => new Promise<Steering>(resolve => { old = resolve; }));
    const { preview, wait, release, gate } = task(read);
    const action = wait();
    preview("continue");
    await vi.advanceTimersByTimeAsync(300);
    const order: number[] = [];
    let complete!: () => void;
    const first = gate.route(async () => { order.push(1); await new Promise<void>(done => { complete = done; }); });
    const second = gate.route(async () => { order.push(2); });
    expect(read.mock.calls[0][1].aborted).toBe(true);
    old("encouragement");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual([1]);
    expect(gate.blocked(true)).toBe(true);
    complete();
    await Promise.all([action, first, second]);
    expect(order).toEqual([1, 2]);
  });

  it("retires pending work on cancellation and ignores a late decision after a task revision", async () => {
    const read = vi.fn<ReadSteering>(async () => "attention");
    const { run, wait, gate, preview } = task(read);
    preview("how far?");
    const action = wait();
    run.instruction += "\nUse the other one.";
    await vi.advanceTimersByTimeAsync(300);
    expect(read).not.toHaveBeenCalled();
    expect(gate.blocked(true)).toBe(true);
    preview("and now?");
    run.controller.abort(new Error("cancelled"));
    await expect(action).rejects.toThrow("cancelled");
    await vi.advanceTimersByTimeAsync(300);
    expect(read).not.toHaveBeenCalled();
  });

  it("discards an unused connection on cancellation and recovers after an early handshake failure", async () => {
    const failed = new AbortController();
    const wires: AbortSignal[] = [];
    const read = voiceSteering({ current: () => true, protocol: "qwen-omni-realtime", model: "unit-test",
      open: signal => {
        wires.push(signal!);
        if (wires.length === 1) return Promise.reject(new Error("early handshake failure"));
        return new Promise<never>(() => {});
      } });
    failed.abort();
    read.warmSteering!(failed.signal);
    expect(wires).toHaveLength(0);
    const life = new AbortController();
    read.warmSteering!(life.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(wires[0].aborted).toBe(true);
    read.warmSteering!(life.signal);
    expect(wires).toHaveLength(2);
    life.abort();
    expect(wires[1].aborted).toBe(true);
  });

  it("limits the empty handshake to one, expires it, and gives it only to a final decision", async () => {
    const wires: AbortSignal[] = [];
    const read = voiceSteering({ current: () => true, protocol: "qwen-omni-realtime", model: "unit-test",
      open: signal => { wires.push(signal!); return new Promise<never>(() => {}); } });
    const owner = new AbortController();
    read.warmSteering!(owner.signal);
    read.warmSteering!(owner.signal);
    expect(wires).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2100);
    expect(wires[0].aborted).toBe(true);
    read.warmSteering!(owner.signal);
    const draft = new AbortController();
    const input = { active: "work", spoken: "new", paused: false, provisional: true };
    const preview = read(input, draft.signal).catch(() => {});
    expect(wires).toHaveLength(3);
    draft.abort();
    await preview;
    expect(wires[1].aborted).toBe(false);
    const final = new AbortController();
    const pending = read({ ...input, provisional: false }, final.signal).catch(() => {});
    owner.abort();
    await vi.advanceTimersByTimeAsync(2500);
    expect(wires).toHaveLength(3);
    expect(wires[1].aborted).toBe(false);
    final.abort();
    await pending;
    expect(wires.every(wire => wire.aborted)).toBe(true);
  });
});
