import { employeeChat } from "./managed-model-fixture.js";
import { commandSummary } from "../src/main/side-dive/feedback.js";
import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { type LocalTurn, type Planner, type Request } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import { settledVisual } from "../src/main/side-dive/panel-inference.js";
import { createTaskInference } from "../src/main/side-dive/task-inference.js";

function request(version: number, kind: "normal" | "live" | "draft" = "live", window = 1): Request {
  const speech = kind === "draft";
  return {
    instruction: speech ? "still speaking" : "confirmed", submissionID: speech ? "utterance" : "one",
    en: true, preferences: defaults, guideOnly: false, conversation: [], captureTime: version,
    pixels: true, sessionContext: {
      sessionID: "private-panel", revision: 1, version, intent: 1, plan: version,
      frame: version, actions: [], actionCount: 0, ...(speech ? { speech: version } : {}),
    },
    ...(speech ? { fromVoice: true, partialSpeech: true as const } : {}),
    ...(kind === "live" ? { pendingAction: { revision: 1, sequence: version, command: commandSummary({ op: "click", x: 1, y: 1 }) } } : {}),
    view: { pid: 1, app: "Application", window, text: "", observation: "current", elements: {},
      videoPicture: true, image: "data:image/jpeg;base64," + Buffer.from("frame" + version).toString("base64"),
      rect: [0, 0, 120, 90], imageSize: [120, 90], pictureSize: [120, 90] },
  };
}
async function read(plan: Planner, input: Request, signal = new AbortController().signal) {
  const result = [];
  for await (const item of plan(input, signal)) result.push(item);
  return result;
}
function deferred<T>() {
  let release!: (value: T) => void;
  const wait = new Promise<T>(resolve => { release = resolve; });
  return { wait, release };
}
function transport() {
  const sent: { body: string; signal: AbortSignal; turn?: LocalTurn; preview?: boolean }[] = [];
  return {
    sent,
    prepare: vi.fn(async () => {}),
    canUpdate: vi.fn(() => !!sent.length),
    close: vi.fn(),
    async *stream(data: unknown[], _fast: boolean, signal: AbortSignal, turn?: LocalTurn, preview?: boolean) {
      sent.push({ body: JSON.stringify(data), signal, turn, preview });
      yield { text: '{"op":"click","x":100,"y":200}\n' };
    },
  };
}
function setup() {
  const primary = transport();
  const fork = vi.fn(transport);
  const current = vi.fn(() => true);
  const voiceAllowed = vi.fn(() => true);
  const task = createTaskInference({ current, voiceAllowed, primary, fork, connect: async () => primary, planner });
  return { ...task, primary, fork, current, voiceAllowed };
}

describe("task inference", () => {
  it("separates a confirmed new picture from a retained realtime thread without losing receipts", () => {
    const input = request(2, "normal");
    const view = input.view!;
    const receipt = view.receipt = { dispatch: "sent" } as const;
    const change = input.screenTransition = { anchor: "preflight", fromCapture: 1, toCapture: 2,
      revisionChanged: true, commandID: "step" };
    input.recentCommands = [{ id: 1, commandID: "step", command: { op: "scroll", direction: "down" },
      app: view.app, window: view.window, receipt, timestamp: 1 }];
    input.liveHistory = [{ image: "previous", beforeMs: 4 }];
    const fresh = settledVisual(input);
    expect(fresh.freshVisual).toBe(true);
    expect(fresh.liveHistory).toBeUndefined();
    expect(fresh.recentCommands).toBe(input.recentCommands);
    expect(fresh.view).toBe(view);
    for (const sample of [ { ...input, view: { ...view, receipt: { ...receipt } } },
      { ...input, screenTransition: { ...change, revisionChanged: false } },
      { ...input, screenTransition: { ...change, commandID: "other" } },
      { ...input, captureTime: 3 }, { ...input, guideOnly: true }, { ...input, speechID: "pending" } ])
      expect(settledVisual(sample)).toBe(sample);
  });

  it("keeps the main tool call for its receipt when a conditional turn cannot be redirected", async () => {
    const primary = transport(), branch = transport(), wait = deferred<void>();
    const task = createTaskInference({ current: () => true, voiceAllowed: () => true, primary,
      isolateActionPreviews: true, fork: () => branch, connect: async () => primary, planner });
    const send = branch.stream.bind(branch);
    branch.stream = async function* (...args) {
      for await (const p of send(...args)) {
        await wait.wait;
        yield p;
      }
    };
    try {
      await read(task.plan, request(1, "normal"));
      expect(primary.canUpdate()).toBe(true);
      const obsolete = read(task.replan, request(2)).catch(error => {
        if (error.name !== "AbortError") throw error;
        return [];
      });
      await tick();
      expect(primary.sent).toHaveLength(1);
      expect(branch.sent[0].preview).toBe(true);
      expect(await read(task.plan, request(3, "normal"))).toHaveLength(1);
      expect(primary.sent).toHaveLength(2);
      expect(primary.sent[1].body).not.toContain(request(2).view!.image);
      expect(primary.close).not.toHaveBeenCalled();
      expect(branch.sent[0].signal.aborted).toBe(true);
      wait.release();
      expect(await obsolete).toEqual([]);
    } finally { wait.release(); task.retire(); }
  });
  it("gives an empty replacement no more time than the original voice lease", async () => {
    vi.useFakeTimers();
    const finish = vi.fn(), prepareCorrection = vi.fn(() => ({ finish }));
    const primary = { ...transport(), prepareCorrection };
    const blank = transport(), spare = { ...blank, unused: () => !blank.sent.length };
    const task = createTaskInference({
      current: () => true, voiceAllowed: () => true, listening: () => true,
      connect: async () => primary, primary, fork: () => spare, planner,
    });
    const draft = (version: number): Request => {
      const source = request(version, "draft");
      return { ...source, previousInputPending: true, view: undefined, captureTime: undefined, pixels: false,
        sessionContext: { ...source.sessionContext!, frame: undefined, actionCount: 1,
          actions: [{ id: 7, op: "key", state: "uncertain" }] } };
    };
    try {
      await task.prepareSpeech();
      vi.advanceTimersByTime(14_800);
      await read(task.replan, draft(1));
      vi.advanceTimersByTime(100);
      await read(task.replan, draft(2));
      expect(prepareCorrection).toHaveBeenCalledOnce();
      expect(finish).not.toHaveBeenCalled();
      vi.advanceTimersByTime(100);
      expect(finish).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(primary.sent).toHaveLength(0);
      await read(task.replan, draft(3));
      expect(prepareCorrection).toHaveBeenCalledOnce();
    } finally { task.stopSpeech(); task.retire(); vi.useRealTimers(); }
  });
  it.each(["complete", "expire", "mute", "employee", "permission", "history"])(
    "keeps a cold speech handshake only under its original unused lease (%s)", async mode => {
      vi.useFakeTimers();
      const boot = deferred<void>(), spare = { ...transport(), unused: vi.fn(() => true) };
      spare.prepare.mockImplementation(() => boot.wait);
      const fork = vi.fn(() => spare), current = vi.fn(() => true), voiceAllowed = vi.fn(() => true);
      const primary = { ...transport(), unused: () => false };
      const task = createTaskInference({
        current, voiceAllowed, listening: () => true, connect: async () => primary, primary, fork, planner,
      });
      const owner = new AbortController();
      const warming = task.prepareSpeech();
      try {
        vi.advanceTimersByTime(14_000);
        const old = read(task.replan, request(1, "draft"), owner.signal);
        vi.advanceTimersByTime(300);
        owner.abort({ speechTransfer: { signal: new AbortController().signal } });
        expect(await old).toEqual([]);
        expect(spare.sent).toHaveLength(0);
        expect(await read(task.plan, { ...request(2, "normal"), fromVoice: true })).toHaveLength(1);
        expect(primary.sent).toHaveLength(1);
        expect(fork).toHaveBeenCalledOnce();
        expect(spare.close).not.toHaveBeenCalled();
        if (mode === "employee") current.mockReturnValue(false);
        if (mode === "permission") voiceAllowed.mockReturnValue(false);
        if (mode === "history") spare.unused.mockReturnValue(false);
        if (mode === "mute") task.stopSpeech();
        task.retire();
        if (mode === "expire") {
          vi.advanceTimersByTime(699);
          expect(spare.close).not.toHaveBeenCalled();
          vi.advanceTimersByTime(1);
        }
        if (mode !== "complete") {
          expect(spare.close).toHaveBeenCalledOnce();
          expect(spare.sent).toHaveLength(0);
          return;
        }
        const next = { ...request(3, "draft"), instruction: "second utterance", submissionID: "new" };
        const pending = read(task.replan, next);
        boot.release();
        await pending;
        expect(fork).toHaveBeenCalledOnce();
        expect(spare.prepare).toHaveBeenCalledOnce();
        expect(spare.sent).toHaveLength(1);
        expect(spare.sent[0].body).toContain(next.instruction);
        expect(spare.sent[0].body).not.toContain(request(1, "draft").view!.image);
        expect(spare.sent[0].body).not.toContain(request(1, "draft").instruction);
      } finally {
        owner.abort();
        boot.release();
        await warming;
        task.stopSpeech();
        task.retire();
        vi.useRealTimers();
      }
    });

  it.each(["idle", "mute", "permission", "close", "used"])(
    "bounds an authorized unused voice spare across old task retirement (%s)", async mode => {
      vi.useFakeTimers();
      const spare = { ...transport(), unused: vi.fn(() => true) }, primary = transport();
      const fork = vi.fn(() => spare);
      const current = vi.fn(() => true), voiceAllowed = vi.fn(() => true), listening = vi.fn(() => true);
      const task = createTaskInference({
        current, voiceAllowed, listening, connect: async () => primary, primary, fork, planner,
      });
      try {
        await task.prepareSpeech();
        vi.advanceTimersByTime(14_000);
        task.retire();
        expect(spare.close).not.toHaveBeenCalled();
        await task.prepareSpeech();
        expect(fork).toHaveBeenCalledTimes(1);
        if (mode === "idle") vi.advanceTimersByTime(1001);
        else {
          if (mode === "used") spare.unused.mockReturnValue(false);
          if (mode === "close") current.mockReturnValue(false);
          if (mode === "permission") voiceAllowed.mockReturnValue(false);
          if (mode === "mute") { listening.mockReturnValue(false); task.stopSpeech(); }
          task.retire();
        }
        expect(spare.close).toHaveBeenCalledOnce();
      } finally { task.stopSpeech(); task.retire(); vi.useRealTimers(); }
    });
  it("drops retained context on same-window generation changes and rejects retired panel versions", async () => {
    const t = setup();
    const input = (version: number, generation: number) => {
      const r = request(version, "normal"), v = r.view!;
      v.frame = { generation, pid: v.pid, window: v.window, rect: v.rect, time: version };
      return r;
    };
    try {
      await read(t.plan, input(1, 1));
      await read(t.plan, input(2, 1));
      expect(t.primary.sent[1].turn?.freshVisual).toBeUndefined();
      await read(t.plan, input(3, 2));
      expect(t.primary.sent[2].turn?.freshVisual).toBe(true);
      t.retire();
      const next = input(6, 1);
      next.sessionContext = { ...next.sessionContext!, sessionID: "replacement", plan: 1 };
      expect(await read(t.plan, next)).toHaveLength(1);
      expect(await read(t.plan, input(4, 2))).toEqual([]);
      expect(t.primary.sent).toHaveLength(4);
    } finally { t.retire(); }
  });
  it("only prewarms a spare on authorized listening and releases it on mute or timeout", async () => {
    vi.useFakeTimers();
    const t = setup();
    try {
      t.voiceAllowed.mockReturnValue(false);
      await t.prepareSpeech();
      t.voiceAllowed.mockReturnValue(true);
      t.current.mockReturnValue(false);
      await t.prepareSpeech();
      expect(t.fork).not.toHaveBeenCalled();
      t.current.mockReturnValue(true);
      await Promise.all([t.prepareSpeech(), t.prepareSpeech()]);
      expect(t.fork).toHaveBeenCalledOnce();
      const first = t.fork.mock.results[0].value;
      expect(first.prepare).toHaveBeenCalledOnce();
      expect(first.sent).toHaveLength(0);
      t.stopSpeech();
      expect(first.close).toHaveBeenCalledOnce();
      await t.prepareSpeech();
      expect(t.fork).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(15_001);
      expect(t.fork.mock.results[1].value.close).toHaveBeenCalledOnce();
      expect(t.primary.sent).toHaveLength(0);
    } finally { t.retire(); vi.useRealTimers(); }
  });

  it.each([true, false])("sends the initial draft on its already verified spare, picture=%s", async picture => {
    const t = setup();
    try {
      await t.prepareSpeech();
      const draft = request(1, "draft");
      if (!picture) delete draft.view;
      await read(t.replan, draft);
      const first = t.fork.mock.results[0].value;
      expect(t.fork).toHaveBeenCalledOnce();
      expect(first.prepare).toHaveBeenCalledOnce();
      expect(first.sent).toHaveLength(1);
      expect(first.sent[0].preview).toBe(true);
      expect(t.primary.sent).toHaveLength(0);
      t.stopSpeech();
      expect(first.close).toHaveBeenCalledOnce();
      expect(t.primary.close).not.toHaveBeenCalled();
    } finally { t.retire(); }
  });
  it("transfers a still-cold branch to the just-drained main decoder without waiting for startup or replaying the frame", async () => {
    const t = setup(), extra = transport();
    const boot = deferred<void>(), first = deferred<void>(), drain = deferred<void>();
    t.fork.mockReturnValue(extra);
    extra.prepare.mockImplementation(() => boot.wait);
    let free = false;
    const primary = t.primary.stream.bind(t.primary);
    t.primary.canUpdate.mockImplementation(() => free);
    t.primary.stream = async function* (...args) {
      yield* primary(...args);
      if (!args[4]) {
        first.release();
        await drain.wait;
        free = true;
      }
    };
    const plan = read(t.plan, request(1, "normal"));
    try {
      await first.wait;
      const live = read(t.replan, request(2));
      await tick();
      expect(extra.prepare).toHaveBeenCalledOnce();
      expect(extra.sent).toEqual([]);
      expect(t.primary.sent).toHaveLength(1);
      drain.release();
      expect(await plan).toHaveLength(1);
      expect(await live).toHaveLength(1);
      expect(t.primary.sent[1].body).toContain(request(2).view!.image);
      expect(t.primary.sent[1].preview).toBe(true);
      expect(extra.close).toHaveBeenCalledOnce();
      boot.release();
      await tick();
      expect(extra.sent).toEqual([]);
      expect(t.primary.sent).toHaveLength(2);
    } finally { drain.release(); boot.release(); t.retire(); }
  });

  it("does not block live reasoning on a busy primary, reuses its branch and invalidates it at the view boundary", async () => {
    const t = setup();
    const slow = deferred<void>();
    t.primary.canUpdate.mockReturnValue(false);
    t.primary.stream = async function* () {
      await slow.wait;
      yield { text: '{"op":"observe"}\n' };
    };
    const first = read(t.plan, request(1, "normal"));
    try {
      await tick();
      expect(await read(t.replan, request(2))).toHaveLength(1);
      expect(await read(t.replan, request(3))).toHaveLength(1);
      expect(t.fork).toHaveBeenCalledTimes(1);
      const branch = t.fork.mock.results[0].value;
      expect(branch.sent).toHaveLength(2);
      expect(branch.sent[1].body).not.toContain(request(2).view!.image);
      expect(branch.sent[1].body).not.toContain("private-panel");
      expect(branch.sent[1].preview).toBe(true);
      expect(await read(t.replan, request(4, "live", 2))).toHaveLength(1);
      expect(branch.close).toHaveBeenCalledOnce();
      expect(t.fork).toHaveBeenCalledTimes(2);
    } finally {
      slow.release();
      await first;
      t.retire();
    }
  });

  it("shares only startup across supersession, drops older versions and releases the isolated branch on retirement", async () => {
    const t = setup(), extra = transport(), boot = deferred<void>();
    extra.prepare.mockImplementation(() => boot.wait);
    t.fork.mockReturnValue(extra);
    const old = read(t.replan, request(1));
    const next = read(t.replan, request(2));
    expect(extra.prepare).toHaveBeenCalledOnce();
    expect(extra.sent).toHaveLength(0);
    boot.release();
    expect(await old).toEqual([]);
    expect(await next).toHaveLength(1);
    expect(extra.sent[0].body).toContain(request(2).view!.image);
    expect(extra.sent[0].body).not.toContain(request(1).view!.image);
    expect(await read(t.replan, request(1))).toEqual([]);
    expect(await read(t.replan, request(2))).toEqual([]);
    expect(extra.sent).toHaveLength(1);
    t.retire();
    expect(extra.close).toHaveBeenCalledOnce();
    expect(await read(t.replan, request(2))).toEqual([]);
  });

  it("never consumes the microphone or returns actionable commands on a draft, even during the native first turn", async () => {
    const t = setup();
    try {
      t.voiceAllowed.mockReturnValue(false);
      expect(await read(t.replan, request(1, "draft"))).toEqual([]);
      t.voiceAllowed.mockReturnValue(true);
      expect(await read(t.replan, { ...request(2, "draft"), speechID: "native" })).toEqual([]);
      expect(t.fork).not.toHaveBeenCalled();
      const draft = await read(t.replan, request(3, "draft"));
      expect(draft).toMatchObject([{ speechProposal: { steps: [{ op: "click" }] } }]);
      expect(draft[0].plan).toBeUndefined();
      expect(t.primary.sent).toEqual([]);
      const extra = t.fork.mock.results[0].value;
      expect(extra.sent[0].turn.speechID).toBeUndefined();
      expect(extra.sent[0].body).toContain("speechHypothesis");
      await read(t.plan, { ...request(4, "normal"), speechID: "native", fromVoice: true,
        reviewedSpeech: { version: 3, steps: [commandSummary({ op: "click", x: 100, y: 200 })] } });
      expect(extra.close).toHaveBeenCalledOnce();
      expect(t.primary.sent[0].turn?.speechID).toBe("native");
      expect(t.primary.sent[0].body).toContain("reviewedSpeech");
      expect(t.primary.sent[0].body).not.toContain("still speaking");
    } finally { t.retire(); }
  });

  it("can revise the transcript without an available picture, without copying the old image or touching native audio", async () => {
    const t = setup();
    try {
      await read(t.replan, request(1, "draft"));
      const initial = t.fork.mock.results[0].value;
      const text = { ...request(2, "draft"), instruction: "correction", view: undefined, captureTime: undefined };
      expect(await read(t.replan, text)).toMatchObject([{ speechProposal: { steps: [{ op: "click" }] } }]);
      expect(initial.close).toHaveBeenCalledOnce();
      const extra = t.fork.mock.results[1].value;
      expect(extra.sent[0].body).toContain("correction");
      expect(extra.sent[0].body).not.toContain("still speaking");
      expect(extra.sent[0].body).not.toContain("data:image/");
      expect(t.primary.sent).toEqual([]);
      expect(await read(t.replan, { ...request(3), view: undefined })).toEqual([]);
      expect(t.fork).toHaveBeenCalledTimes(2);
    } finally { t.retire(); }
  });
  it("preserves evidence explicitly handed over by the host while resetting a prior window's implicit continuation", async () => {
    const t = setup();
    try {
      await read(t.plan, request(1, "normal"));
      const reference = { app: "Source", content: "approved", image: "data:image/jpeg;base64,YWJj" };
      await read(t.plan, { ...request(2, "normal", 2), previousWindows: [reference] });
      const current = t.primary.sent[1];
      expect(current.turn?.freshVisual).toBe(true);
      expect(current.turn?.continuation).toBeUndefined();
      expect(current.body).toContain(reference.image);
      expect(current.body).not.toContain(request(1).view!.image);
    } finally { t.retire(); }
  });

  it("cancels superseded managed HTTP streams and ignores late completions and withdrawn versions", async () => {
    const calls: RequestInit[] = [];
    const first = deferred<Response>();
    const response = () => Response.json({ choices: [{ message: { content: '{"op":"observe"}' }, finish_reason: "stop" }] });
    const send = vi.fn(async (_url, init) => {
      calls.push(init);
      return calls.length === 1 ? first.wait : response();
    });
    const task = createTaskInference({
      current: () => true, voiceAllowed: () => false,
      connect: employeeChat(send), planner,
    });
    const stale = read(task.replan, request(1)).catch(() => []);
    await tick();
    expect(await read(task.replan, request(2))).toMatchObject([{ plan: { steps: [{ op: "observe" }] } }]);
    expect(calls[0].signal!.aborted).toBe(true);
    expect(calls[1].body).toContain(request(2).view!.image);
    expect(calls[1].body).not.toContain(request(1).view!.image);
    expect(calls[1].body).not.toContain("private-panel");
    first.release(response());
    expect(await stale).toEqual([]);
    expect(await read(task.replan, request(1))).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
    task.retire();
  });
});
