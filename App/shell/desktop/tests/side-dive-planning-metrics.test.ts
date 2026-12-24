import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { defaults, type Frame, type Receipt, type Step, type View } from "../src/main/side-dive/contract.js";
import { confirmed, feedbackHistory } from "../src/main/side-dive/feedback.js";
import { LiveSession } from "../src/main/side-dive/live-session.js";
import { type LocalTurn, type Request } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import type { PlanningEvent } from "../src/main/side-dive/planning-metrics.js";
import { createTaskInference } from "../src/main/side-dive/task-inference.js";

type Mode = "hit" | "not_sent" | "blocked" | "different" | "no_plan" | "answer" | "old" |
  "preparing" | "preparing_changed" | "preparing_refused" | "transfer" | "refuse" | "reader" | "reader_late" | "reader_answer";
async function run(mode: Mode, throwing = false) {
  const log: PlanningEvent[] = [];
  const sent: Receipt = { dispatch: "sent" };
  const first = { op: "key", key: "right" } as const;
  const second = { op: "click", x: 200, y: 200 } as const;
  const done = { op: "done", text: "private reply" } as const;
  let plans = 0;
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  const primary = {
    prepare: async () => {}, canUpdate: () => true, close() {},
    adoptRevision: vi.fn(() => mode === "transfer"),
    async *stream(_: unknown[], _fast: boolean, signal: AbortSignal, _turn?: LocalTurn, preview?: boolean) {
      if (!preview && plans && mode === "reader_late") {
        release();
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return;
      }
      if (preview && (mode === "transfer" || mode === "refuse")) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return;
      }
      const next = preview ? mode === "answer" ? done : mode === "old" ? first : second : plans++ ? done : first;
      yield { text: JSON.stringify(next) };
    },
  };
  const preparing = mode.startsWith("preparing");
  const take = vi.fn(() => mode !== "preparing_refused");
  const main = preparing ? { ...primary, adoptRevision: undefined, adoptPreparation: take } : primary;
  const fork = { ...primary, prepare: () => started, close: vi.fn(release), stream: vi.fn(primary.stream) };
  const inference = createTaskInference({ current: () => true, voiceAllowed: () => false,
    primary: main, connect: async () => main, planner, isolateActionPreviews: preparing,
    fork: preparing ? () => fork : undefined });
  const target = { app: "private.app", name: "private name", pid: 87654 };
  const jpeg = (n: number) => Buffer.from([255,216,n,255,217]).toString("base64");
  const frame = (n: number, revision = n): Frame => ({
    pid: target.pid, window: 98231, generation: 5, revision, rect: [0,0,500,500],
    captureTime: 1000+n, capturedAt: n, time: n, pictureSize: [500,500],
    keysDown: false, buttonsDown: false, inputRevision: 0,
  });
  let latest = frame(1);
  const live = new LiveSession({
    feed: {
      streaming: true, target, get change() { return latest; }, clear() {},
      active: async () => target, watch: async () => latest,
      sample: async pixels => pixels ? { ...latest, jpeg: jpeg(latest.revision!) } : latest,
    },
    plan: (r, ...args) => inference.plan(preparing && r.view?.receipt ? { ...r, freshVisual: true } : r, ...args),
    replan: mode.startsWith("reader") ? undefined : mode === "no_plan" ? async function* () {} : inference.replan,
    reviewPicture: async () => {
      if (mode === "reader_late") await started;
      return { decision: "continue", next: mode === "reader_answer" ? done : second };
    },
  });
  const owner = { submissionID: "private-id", instruction: "Press right then click the private button",
    controller: new AbortController(), revision: 0, pending: false, dirty: false, draft: false };
  const off = live.observePlanning(e => {
    log.push(e);
    if (throwing) throw Error("failed observer");
  });
  const turn = live.start(owner);
  const view = (): View => ({
    app: target.app, pid: target.pid, window: latest.window, frame: latest,
    rect: latest.rect, observation: "private-" + latest.captureTime, text: "private tree",
    image: "data:image/jpeg;base64," + jpeg(latest.revision!), videoPicture: true, imageSize: [500,500],
    pictureSize: latest.pictureSize, elements: { 5: [80,80,40,40] },
    controls: { 5: { role: "AXButton", title: "Blue", disabled: false, press: true } },
  });
  const request: Request = { submissionID: owner.submissionID, instruction: owner.instruction,
    pixels: true, preferences: defaults, conversation: [], guideOnly: false, en: true };
  async function decide(v: View, previous?: View) {
    const signal = turn.begin(v.frame);
    turn.follow(v);
    const req = { ...request, view: v, recentCommands: previous ? [confirmed(1, first, previous, 1, sent)] : [] };
    const steps: Step[] = [];
    for await (const packet of turn.decisions(req, signal, vi.fn(), vi.fn()))
      if (packet.plan) steps.push(...packet.plan.steps);
    return steps[0];
  }
  try {
    const before = view();
    expect(await decide(before)).toEqual(first);
    await turn.publish(true);
    await turn.dispatch(first, async authorize => {
      expect(authorize(before.frame, before.image)).toBe(true);
      turn.notice(latest = frame(2));
      await tick();
      return { text: "", receipt: sent };
    });
    owner.pending = false;
    latest = frame(3, mode === "different" || mode === "preparing_changed" ? 3 : 2);
    const after = { ...view(), receipt: sent };
    const step = await decide(after, before);
    if (step.op === "click" && mode !== "blocked") {
      await turn.publish(true);
      await turn.dispatch(step, async authorize => {
        expect(authorize(after.frame, after.image)).toBe(true);
        return { text: "", receipt: mode === "not_sent" ? { dispatch: "not_sent" } : sent };
      });
      owner.pending = false;
    } else if (step.op === "done") await turn.publish(false);
    if (preparing) {
      expect(fork.stream).not.toHaveBeenCalled();
      expect(fork.close).toHaveBeenCalledTimes(1);
      if (mode === "preparing_changed") expect(take).not.toHaveBeenCalled();
      else expect(take).toHaveBeenCalledExactlyOnceWith(fork);
    }
    return { log, step, after, adopted: primary.adoptRevision.mock.calls.length };
  } finally {
    const length = log.length;
    off();
    live.close();
    inference.retire();
    expect(log).toHaveLength(length);
  }
}
const hits = (log: PlanningEvent[]) => log.filter(e => e.kind === "receipt" && e.preview && e.dispatch === "sent");

describe("opt-in in-process planning counters", () => {
  it.each(["hit", "reader"] as const)("counts only the dispatched prediction from %s", async mode => {
    const { log, step } = await run(mode);
    expect(step.op).toBe("click");
    expect(hits(log)).toMatchObject([{ submission: 1, action: 2, preview: 1, origin: mode === "hit" ? "planner" : "reader" }]);
    expect(log.filter(e => e.kind === "formal_start")).toHaveLength(1);
    expect(log.filter(e => e.kind === "preview_yield")).toMatchObject([{ result: "input" }]);
    expect(log.every(Object.isFrozen)).toBe(true);
    expect(log.every((e, i) => !i || e.atMs >= log[i-1].atMs)).toBe(true);
    expect(JSON.stringify(log)).not.toMatch(/private|87654|98231|click|key|right|jpeg|Blue|title|control|\.app/iu);
  });
  it.each(["preparing", "preparing_refused", "preparing_changed"] as const)(
    "does not credit a cold handshake as an early plan (%s)", async mode => {
      const { log, adopted } = await run(mode);
      expect(adopted).toBe(0);
      expect(log.filter(e => e.kind === "preparation_reused")).toHaveLength(mode === "preparing" ? 1 : 0);
      expect(log.filter(e => e.kind === "formal_result")).toHaveLength(2);
      expect(log.some(e => e.kind === "transfer_accepted" || e.kind === "preview_yield")).toBe(false);
      expect(hits(log)).toEqual([]);
    });
  it.each(["transfer", "refuse"] as const)("separates actual transport adoption and review from dispatch (%s)", async mode => {
    const { log, adopted } = await run(mode);
    expect(adopted).toBe(1);
    expect(log.map(e => e.kind)).toContain(mode === "transfer" ? "transfer_accepted" : "transfer_declined");
    expect(log.map(e => e.kind)).toContain("review_used");
    expect(log.filter(e => e.kind === "formal_result")).toHaveLength(2);
    expect(hits(log)).toEqual([]);
  });
  it.each(["blocked", "not_sent", "different", "answer", "no_plan", "old", "reader_answer"] as const)(
    "never credits %s as a dispatched action", async mode => {
      const { log } = await run(mode);
      expect(hits(log)).toEqual([]);
      if (mode === "blocked" || mode === "not_sent" || mode === "reader_answer") {
        expect(log.filter(e => e.kind === "preview_yield")).toMatchObject([
          { result: mode === "reader_answer" ? "answer" : "input" },
        ]);
      } else {
        expect(log.filter(e => e.kind === "preview_discard")).toMatchObject([{
          reason: mode === "answer" ? "terminal" : mode === "different" ? "newer_frame" :
            mode === "old" ? "replay" : "no_plan",
        }]);
        expect(log.filter(e => e.kind === "formal_result" && e.action === 1)[0].elapsedMs).toBeGreaterThanOrEqual(0);
      }
    });
  it("isolates observer failures", async () => {
    expect(hits((await run("hit", true)).log)).toHaveLength(1);
  });
});

describe("receipt ownership after an independently proposed action", () => {
  it.each(["reader", "reader_late"] as const)("keeps the exact approved target when %s wins", async mode => {
    const { log, step, after } = await run(mode);
    expect(hits(log)).toHaveLength(1);
    expect(log.some(e => e.kind === "formal_cancel")).toBe(mode === "reader_late");
    const sent = { dispatch: "sent" } as const;
    const command = confirmed(2, step, after, 3, sent);
    expect(command.command).toEqual({ op: "click", x: 200, y: 200 });
    for (const continuing of [true, false]) {
      const history = feedbackHistory([command], "private-id", undefined, continuing);
      expect(history.at(-1)).toMatchObject({ kind: "command_result", actions: [{
        origin: "parallel_review", control: "Blue", controlRole: "AXButton",
      }] });
    }
    expect(confirmed(3, { ...step }, after, 3, sent).control).toBeUndefined();
    expect(confirmed(3, step, { ...after }, 3, sent).control).toBeUndefined();
    after.observation = "new";
    expect(confirmed(3, step, after, 3, sent).control).toBeUndefined();
  });
});
