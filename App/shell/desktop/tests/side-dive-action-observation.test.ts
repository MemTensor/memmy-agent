import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults, type Frame, type Receipt, type View } from "../src/main/side-dive/contract.js";
import { confirmed } from "../src/main/side-dive/feedback.js";
import { LiveSession } from "../src/main/side-dive/live-session.js";
import { type LocalModel, type Request } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import type { ScreenFeed } from "../src/main/side-dive/watch.js";

const click = { op: "click", index: "1" } as const;
const sent: Receipt = { dispatch: "sent" };
const jpeg = (n: number) => Buffer.from([0xff, 0xd8, n, 0xff, 0xd9]).toString("base64");
const image = (n: number) => "data:image/jpeg;base64," + jpeg(n);
function frame(n: number, extra?: Partial<Frame>): Frame {
  return {
    pid: 23, window: 7, generation: 6, rect: [20, 20, 640, 360], revision: n,
    capturedAt: 20 + n / 8, time: 20 + n / 8, captureTime: 1000 + n,
    pictureSize: [640, 360], inputRevision: 0, buttonsDown: false, keysDown: false,
    ...extra,
  };
}
function view(f: Frame): View {
  return {
    app: "Gallery", pid: f.pid, window: f.window, rect: f.rect, frame: f,
    videoPicture: true, image: image(f.revision!), imageSize: [640, 360], pictureSize: f.pictureSize,
    observation: "native-handle-" + f.revision, text: "1 button Details\n2 label state-" + f.revision,
    elements: { "1": [30, 30, 60, 20] },
  };
}

// Real turn, ticket ledger, publication checks, request construction and
// command decoder. Only the OS feed and the model transport are stand-ins.
async function startAction(realtime: boolean) {
  const owner = { submissionID: "one", controller: new AbortController(), revision: 0,
    pending: false, dirty: false, draft: false };
  let active = true;
  const source = frame(1), first = view(source);
  let latest = source;
  const target = { app: first.app, name: first.app, pid: first.pid };
  const feed: ScreenFeed = {
    streaming: true, target,
    get change() { return latest; },
    active: async () => target, watch: async () => latest, clear() {},
    sample: async pixels => pixels ? { ...latest, jpeg: jpeg(latest.revision!) } : latest,
  };
  const delivered: { image: string; current(): boolean }[] = [];
  const requests: Request[] = [], messages: unknown[][] = [];
  const model: LocalModel = {
    async *stream(input, _fast, _signal, turn) {
      // The retained local path builds compact continuation messages.
      messages.push(!realtime && turn?.continuation ? turn.continuation() : input);
      yield { text: JSON.stringify(messages.length === 1 ? click : { op: "done", text: "Ready" }) + "\n" };
    },
  };
  const plan = planner(async () => model);
  const runtime = new LiveSession({
    feed, current: () => active,
    plan(request, ...args) { requests.push(request); return plan(request, ...args); },
    observeDuringInput: realtime ? (image, current) => {
      delivered.push({ image, current });
      return true;
    } : undefined,
  });
  const turn = runtime.start(owner);
  async function decide(window: View) {
    const signal = turn.begin(window.frame);
    turn.follow(window);
    const request: Request = {
      submissionID: owner.submissionID, instruction: "Show details and read back the status",
      view: window, captureTime: window.frame?.captureTime, pixels: true, preferences: defaults,
      conversation: [], guideOnly: false, en: true,
      recentCommands: window === first ? [] : [confirmed(1, click, first, source.time, sent)],
    };
    const steps = [];
    for await (const packet of turn.decisions(request, signal, vi.fn(), vi.fn()))
      if (packet.plan) steps.push(...packet.plan.steps);
    return steps;
  }
  expect(await decide(first)).toMatchObject([click]);
  await turn.publish(true);
  const ticket = turn.reserve("click")!;
  owner.pending = true;
  expect(turn.authorize(ticket, source)).toBe(true);
  const notice = (n: number, extra?: Partial<Frame>) => turn.notice(latest = frame(n, extra));
  async function settle(receipt = sent) {
    await turn.settle(ticket, { text: "", receipt });
    owner.pending = false;
  }
  async function next(n: number, extra?: Partial<Frame>) {
    notice(n, extra);
    expect(await decide({ ...view(latest), receipt: sent })).toMatchObject([{ op: "done" }]);
    const user = messages.at(-1)![1] as { content: Array<{ image_url?: { url: string } }> };
    return user.content.flatMap(part => part.image_url ? [part.image_url.url] : []);
  }
  return { owner, feed, target, runtime, turn, requests, messages, delivered, notice, settle, next,
    revoke() { active = false; } };
}

describe("action pictures across a live session", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("streams only after authorization, stays read-only, and keeps the grant valid through the next decision", async () => {
    const { runtime, turn, delivered, requests, notice, settle, next } = await startAction(true);
    expect(delivered).toEqual([]);
    expect(turn.watching).toBe(false);
    notice(2);
    await vi.advanceTimersByTimeAsync(1);
    notice(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(turn.pendingReceipt).toBe(true);
    expect(turn.reserve("click")).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(delivered.map(p => p.image)).toEqual([image(2), image(3)]);
    await settle();
    expect(turn.pendingReceipt).toBe(false);
    expect(delivered.every(p => p.current())).toBe(true);
    expect(await next(4)).toEqual([image(4)]);
    expect(requests[1].liveHistory).toBeUndefined();
    expect(delivered.every(p => p.current())).toBe(true);
    runtime.stop();
    expect(delivered.some(p => p.current())).toBe(false);
  });

  it.each(["window", "generation", "application", "retirement", "input", "replacement", "revocation", "stop"])(
    "invalidates an already buffered image on %s after a normal receipt", async reason => {
      const task = await startAction(true);
      task.notice(2);
      await vi.advanceTimersByTimeAsync(1);
      await task.settle();
      const buffered = task.delivered[0];
      expect(buffered.current()).toBe(true);
      switch (reason) {
        case "window": task.notice(3, { window: 97 }); break;
        case "generation": task.notice(3, { generation: 7 }); break;
        case "application": task.target.pid++; break;
        case "retirement": task.notice(3, { retiredCaptureTime: 1002 }); break;
        case "input":
          task.feed.input = { kind: "key", edge: "down", keysDown: true, buttonsDown: false,
            inputRevision: 1, inputAt: 21, keyAt: 21 };
          break;
        case "replacement": task.runtime.start({ ...task.owner, submissionID: "two" }); break;
        case "revocation": task.revoke(); break;
        case "stop": task.runtime.stop(); break;
      }
      expect(buffered.current()).toBe(false);
      task.runtime.close();
    });

  it.each(["uncertain", "not_sent", "unreported"] as const)("withdraws buffered images on %s", async dispatch => {
    const task = await startAction(true);
    task.notice(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(task.delivered[0].current()).toBe(true);
    await task.settle({ dispatch });
    expect(task.delivered[0].current()).toBe(false);
    task.runtime.close();
  });

  it("gives the local continuation ordered prior pictures and only the latest control tree", async () => {
    const task = await startAction(false);
    for (let revision = 2; revision <= 5; revision++) {
      task.notice(revision);
      await vi.advanceTimersByTimeAsync(125);
    }
    expect(task.messages).toHaveLength(1);
    await task.settle();
    expect(await task.next(6)).toEqual([image(4), image(5), image(6)]);
    expect(task.requests[1].liveHistory).toEqual([
      { image: image(4), beforeMs: 250 }, { image: image(5), beforeMs: 125 },
    ]);
    const content = JSON.stringify(task.messages[1]);
    expect(content).toContain("state-6");
    expect(content).not.toContain("state-1");
    expect(content).not.toContain("native-handle-");
    task.runtime.close();
  });

  it("never carries pictures into another capture generation", async () => {
    const task = await startAction(false);
    task.notice(2);
    await vi.advanceTimersByTimeAsync(1);
    await task.settle();
    expect(await task.next(3, { generation: 7 })).toEqual([image(3)]);
    expect(task.requests[1].liveHistory).toBeUndefined();
    task.runtime.close();
  });

  it("does not let an unresponsive action encoder block a new decision or leak a late image", async () => {
    const task = await startAction(true);
    let release!: (picture: Frame) => void;
    const stalled = new Promise<Frame>(resolve => { release = resolve; });
    const sample = vi.spyOn(task.feed, "sample").mockReturnValueOnce(stalled);
    task.notice(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sample).toHaveBeenCalledTimes(1);
    const settled = task.settle();
    await vi.advanceTimersByTimeAsync(51);
    await settled;
    expect(await task.next(3)).toEqual([image(3)]);
    const decision = task.turn.decision!;
    task.notice(4);
    await vi.advanceTimersByTimeAsync(101);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(decision.signal.aborted).toBe(true);
    release({ ...frame(2), jpeg: jpeg(2) });
    await vi.advanceTimersByTimeAsync(150);
    expect(task.delivered).toEqual([]);
    task.runtime.close();
  });

  it("invalidates the stream immediately on takeover while the original receipt is still pending", async () => {
    const task = await startAction(true);
    task.notice(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(task.delivered[0].current()).toBe(true);
    task.owner.dirty = true;
    task.turn.invalidate();
    expect(task.delivered[0].current()).toBe(false);
    expect(task.turn.pendingReceipt).toBe(true);
    task.notice(3);
    await vi.advanceTimersByTimeAsync(200);
    await task.settle();
    expect(task.turn.pendingReceipt).toBe(false);
    expect(task.delivered).toHaveLength(1);
    task.runtime.close();
  });
});
