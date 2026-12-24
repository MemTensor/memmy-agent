import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults, type Frame, type Outcome, type Receipt, type View } from "../src/main/side-dive/contract.js";
import { confirmed } from "../src/main/side-dive/feedback.js";
import type { Request } from "../src/main/side-dive/model.js";
import { ConcurrentReview } from "../src/main/side-dive/concurrent-review.js";
import type { ConcurrentInput, ConcurrentVerdict } from "../src/main/side-dive/concurrent-model.js";
import { LiveSession, NewObservation, ReassessAfterInput } from "../src/main/side-dive/live-session.js";
import type { ScreenFeed } from "../src/main/side-dive/watch.js";

function deferred<T>() {
  let resolve!: (result: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const jpeg = (n: number) => Buffer.from([0xff, 0xd8, n, 0xff, 0xd9]).toString("base64");
const image = (n: number) => "data:image/jpeg;base64," + jpeg(n);
const instruction = "Move the meeting and check its new time";
const input = (n: number): ConcurrentInput => ({
  submissionID: "one", instruction, phase: "executing", op: "drag", before: image(1), image: image(n),
});
const valid = () => true;
const stop = { decision: "stop" } as const;
const reobserve = { decision: "reobserve", tokens: 13 } as const;

function reviewer() {
  const calls: {
    input: ConcurrentInput;
    signal: AbortSignal;
    result: ReturnType<typeof deferred<ConcurrentVerdict | undefined>>;
  }[] = [];
  const review = vi.fn((input: ConcurrentInput, signal: AbortSignal) => {
    const result = deferred<ConcurrentVerdict | undefined>();
    calls.push({ input, signal, result });
    // Deliberately ignore abort, so a late resolution exercises the owner.
    return result.promise;
  });
  const publish = vi.fn();
  return { calls, review, publish };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("concurrent visual judgment", () => {
  it("starts immediately and coalesces moving frames without cancelling the running model", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    reader.offer(input(2), valid);
    expect(calls).toHaveLength(1);
    for (let i = 3; i <= 40; i++) reader.offer(input(i), valid);
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);
    calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
    expect(calls.map(c => c.input.image)).toEqual([image(2), image(40)]);
    reader.offer(input(40), valid);
    calls[1].result.resolve(reobserve);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(reobserve);
    expect(calls).toHaveLength(2);
    reader.stop();
  });

  it("does not resurrect an old verdict when A returns after B", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    reader.offer(input(2), valid);
    reader.offer(input(3), valid);
    reader.offer(input(2), valid);
    calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    expect(publish).not.toHaveBeenCalled();
    calls[1].result.resolve({ decision: "continue" });
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith({ decision: "continue" });
    reader.stop();
  });

  it("rechecks the queued candidate before sending and the active one before publication", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let current = true;
    reader.offer(input(2), valid);
    reader.offer(input(3), () => current);
    current = false;
    calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    current = true;
    reader.offer(input(4), () => current);
    current = false;
    calls[1].result.resolve(reobserve);
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
    reader.stop();
  });

  it("cancels replaced owners immediately and makes Stop terminal even if the provider ignores it", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    reader.offer(input(2), valid);
    reader.offer(input(3), valid);
    reader.offer({ ...input(4), submissionID: "two" }, valid);
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls.map(c => c.input.image)).toEqual([image(2), image(4)]);
    reader.offer({ ...input(5), submissionID: "two" }, valid);
    reader.stop();
    expect(calls[1].signal.aborted).toBe(true);
    reader.offer(input(6), valid);
    calls.forEach(c => c.result.resolve(stop));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(publish).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
  });

  it("recovers the latest slot after a stalled, throwing or rejected inference", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    review.mockImplementationOnce(() => { throw Error("not ready"); });
    reader.offer(input(1), valid);
    reader.offer(input(2), valid);
    reader.offer(input(3), valid);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].input).toEqual(input(3));
    calls[0].result.resolve(stop);
    reader.offer(input(4), valid);
    calls[1].result.reject(Error("disconnected"));
    await Promise.resolve();
    expect(calls[2].input).toEqual(input(4));
    calls[2].result.resolve(reobserve);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(reobserve);
    reader.stop();
  });
});

function frame(n: number, extra?: Partial<Frame>): Frame {
  return {
    pid: 23, window: 51, generation: 4, revision: n, rect: [100, 70, 900, 600],
    captureTime: 1000 + n, capturedAt: n / 8, time: n / 8, pictureSize: [900, 600],
    keysDown: false, buttonsDown: false, inputRevision: 0, ...extra,
  };
}

const binding = (revision: number, pixels: number, authorized = valid) => ({
  picture: { pid: 23, window: 51, generation: 4, revision, captureTime: 1000 + revision,
    capturedAt: revision / 8, image: image(pixels), pictureSize: [900, 600] as const },
  authorized,
});
const proposal: ConcurrentVerdict = { decision: "continue", next: { op: "click", x: 12, y: 52 } };

describe("reviewing a continuous authorized window", () => {
  it("finishes one inference across repeated identical captures and binds it to the latest only", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let newest = 1;
    for (let n = 2; n <= 60; n++) {
      newest = n;
      reader.offer({ ...input(2), allowNext: true }, () => newest === n, binding(n, 2));
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);
    calls[0].result.resolve(proposal);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(proposal, binding(60, 2).picture);
    reader.stop();
  });

  it("requires the new authenticated JPEG before releasing a result overtaken by metadata", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let head = 2;
    reader.offer(input(2), () => head === 2, binding(2, 2));
    head = 4;
    calls[0].result.resolve(reobserve);
    await Promise.resolve();
    reader.offer(input(2), () => head === 3, binding(3, 2));
    expect(publish).not.toHaveBeenCalled();
    reader.offer(input(2), () => head === 4, binding(4, 2));
    expect(calls).toHaveLength(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith(reobserve, binding(4, 2).picture);
    reader.stop();
  });

  it("never renews an intervening change, even if that change lagged behind the metadata", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let head = 2;
    reader.offer(input(2), () => head === 2, binding(2, 2));
    head = 4;
    reader.offer(input(1), () => head === 3, binding(3, 1));
    reader.offer(input(2), () => head === 4, binding(4, 2));
    calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    calls[1].result.resolve(reobserve);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(reobserve, binding(4, 2).picture);
    reader.stop();
  });

  it("keeps sampling real motion and never acts on an obsolete stop, reobserve or proposal", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let newest = 2;
    const offer = (n: number) => {
      newest = n;
      reader.offer({ ...input(n), allowNext: true }, () => newest === n, binding(n, n));
    };
    offer(2);
    for (const previous of [stop, reobserve, proposal]) {
      const work = calls.at(-1)!;
      for (let i = 0; i < 15; i++) offer(newest + 1);
      expect(work.signal.aborted).toBe(false);
      work.result.resolve(previous);
      await Promise.resolve();
      expect(calls.at(-1)!.input.image).toBe(image(newest));
      expect(publish).not.toHaveBeenCalled();
    }
    expect(calls).toHaveLength(4);
    calls[3].result.resolve(stop);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(stop, binding(newest, newest).picture);
    reader.stop();
  });

  it("discards a waiting proposal when the next JPEG differs", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    reader.offer({ ...input(2), allowNext: true }, () => false, binding(2, 2));
    calls[0].result.resolve(proposal);
    await Promise.resolve();
    reader.offer({ ...input(3), allowNext: true }, valid, binding(3, 3));
    expect(calls).toHaveLength(2);
    expect(publish).not.toHaveBeenCalled();
    reader.stop();
  });

  it("cannot renew a retired source using a newer identical capture", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let retained = true;
    reader.offer(input(2), () => false, binding(2, 2, () => retained));
    reader.offer(input(2), valid, binding(3, 2));
    retained = false;
    calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
    reader.offer(input(2), valid, binding(4, 2));
    expect(calls).toHaveLength(2);
    reader.stop();
  });

  it("withdraws an old planning grant even on unchanged pixels and refuses new unsolicited commands", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    reader.offer({ ...input(2), allowNext: true }, valid, binding(2, 2));
    reader.offer({ ...input(2), allowNext: false }, valid, binding(3, 2));
    expect(calls[0].signal.aborted).toBe(true);
    calls[0].result.resolve(proposal);
    calls[1].result.resolve(proposal);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith({ decision: "continue" }, binding(3, 2).picture);
    reader.stop();
  });

  it("cannot carry a proposal over a changed receipt history even if the caller reused an array", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    const completed: ("click" | "scroll")[] = ["click"];
    reader.offer({ ...input(2), allowNext: true, completed }, valid, binding(2, 2));
    completed.push("scroll");
    reader.offer({ ...input(2), allowNext: true, completed }, valid, binding(3, 2));
    expect(calls[0].input.completed).toEqual(["click"]);
    expect(calls[0].signal.aborted).toBe(true);
    calls[0].result.resolve(proposal);
    calls[1].result.resolve(reobserve);
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(reobserve, binding(3, 2).picture);
    reader.stop();
  });

  it("releases neither advice nor a proposed step after the held frame loses its grant", async () => {
    const { calls, review, publish } = reviewer();
    const reader = new ConcurrentReview(review, publish);
    let allowed = true;
    reader.offer({ ...input(2), allowNext: true }, () => false, binding(2, 2, () => allowed));
    calls[0].result.resolve(proposal);
    await Promise.resolve();
    allowed = false;
    reader.offer({ ...input(2), allowNext: true }, valid, binding(3, 2));
    expect(calls).toHaveLength(2);
    expect(publish).not.toHaveBeenCalled();
    reader.stop();
    calls[1].result.resolve(proposal);
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
  });
});

// Drive LiveTurn.dispatch as the native task would. The authorization callback
// and the eventual native receipt are deliberately independent boundaries.
function panel() {
  const { calls, review, publish } = reviewer();
  let latest = frame(1), authorized = true;
  const target = { pid: latest.pid, app: "Calendar", name: "Calendar" };
  const feed: ScreenFeed = {
    streaming: true, target,
    get change() { return latest; },
    active: async () => target, watch: async () => latest, clear() {},
    sample: async pixels => pixels ? { ...latest, jpeg: latest.jpeg ?? jpeg(latest.revision!) } : latest,
  };
  const receipt = vi.fn();
  const session = new LiveSession({
    feed, current: () => authorized, reviewPicture: review, onVerdict: publish, onReceipt: receipt,
    plan: async function* () { throw Error("The reviewer cannot dispatch or launch a planner"); },
  });
  const owner = { submissionID: "one", instruction, controller: new AbortController(),
    revision: 0, pending: false, dirty: false, draft: false };
  const turn = session.activate(owner).live;
  function begin() {
    const view: View = {
      app: target.app, window: latest.window, pid: latest.pid, frame: latest,
      image: image(latest.revision!), imageSize: [900, 600], pictureSize: latest.pictureSize,
      videoPicture: true, observation: "private-ax", rect: latest.rect, elements: {}, text: "private-control",
    };
    const signal = turn.begin(latest);
    turn.follow(view);
    return signal;
  }
  const first = begin();
  const notice = (n: number, extra?: Partial<Frame>) => turn.notice(latest = frame(n, extra));
  async function issue() {
    await turn.publish(true);
    const native = deferred<Outcome>();
    let admit!: (source: Frame, before: string) => boolean;
    const done = turn.dispatch("drag", async authorize => {
      admit = authorize;
      return native.promise;
    });
    async function finish(dispatch: Receipt["dispatch"] = "sent") {
      native.resolve({ text: "", receipt: { dispatch } });
      const outcome = await done;
      owner.pending = false;
      return outcome;
    }
    return { allow: () => admit(latest, image(latest.revision!)), finish };
  }
  function revoke() { authorized = false; turn.checkSurface(); }
  return { turn, session, owner, calls, publish, receipt, first, begin, issue, notice, revoke };
}

async function inFlight() {
  const task = panel();
  const operation = await task.issue();
  expect(operation.allow()).toBe(true);
  task.notice(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(task.calls).toHaveLength(1);
  return { ...task, operation };
}

// Real authorization, in-flight planning, settlement and formal evidence.
// Leave the independent judgment pending until after the next model starts.
async function afterReceipt(change = "", motion = false) {
  const { review, calls, publish } = reviewer();
  const first = frame(1);
  let latest = first;
  const target = { app: "Gallery", name: "Gallery", pid: first.pid };
  const feed: ScreenFeed = {
    streaming: true, target, get change() { return latest; }, clear() {},
    active: async () => target, watch: async () => latest,
    sample: async pixels => pixels ? { ...latest, jpeg: latest.jpeg ?? jpeg(latest.revision!) } : latest,
  };
  const owner = { submissionID: "one", instruction, controller: new AbortController(),
    revision: 0, pending: false, dirty: false, draft: false };
  const key = { op: "key", key: "right" } as const;
  const formal = deferred<void>(), requests: Request[] = [];
  const session = new LiveSession({
    feed, reviewPicture: review,
    onVerdict(id, verdict) {
      publish(id, verdict);
      if (verdict.decision === "stop") session.stop();
    },
    async *plan(request) {
      requests.push(request);
      if (requests.length === 1) yield { plan: { steps: [key] } };
      else {
        await formal.promise;
        yield { plan: { steps: [{ op: "done", text: "Done" }] } };
      }
    },
    async *replan(_, signal) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  const turn = session.start(owner);
  const view = (n: number): View => ({
    app: target.app, pid: latest.pid, window: latest.window, frame: latest,
    observation: "bound-" + n, image: image(n), imageSize: [900, 600], pictureSize: latest.pictureSize,
    videoPicture: true, rect: latest.rect, elements: {}, text: "",
  });
  const before = view(1);
  const initial = turn.begin(first);
  turn.follow(before);
  const request: Request = { submissionID: "one", instruction, view: before, pixels: true,
    preferences: defaults, conversation: [], guideOnly: false, en: true };
  for await (const _ of turn.decisions(request, initial, vi.fn(), vi.fn())) { /* drain */ }
  await turn.publish(true);
  const result = deferred<Outcome>();
  const native = turn.dispatch(key, authorize => {
    expect(authorize(first, image(1))).toBe(true);
    return result.promise;
  });
  turn.notice(latest = frame(2));
  await vi.advanceTimersByTimeAsync(1);
  expect(calls.map(c => c.input.phase)).toEqual(["executing"]);
  let finalPixel = 2;
  if (motion) {
    for (const pixels of (change === "revisit" ? [3, 2] : [change === "return" ? 1 : 3])) {
      calls.at(-1)!.result.resolve({ decision: "continue" });
      await vi.advanceTimersByTimeAsync(1);
      finalPixel = pixels;
      turn.notice(latest = frame(latest.revision! + 1, { jpeg: jpeg(pixels) }));
      await vi.advanceTimersByTimeAsync(101);
      expect(calls.at(-1)!.input.image).toBe(image(pixels));
    }
  }
  const revision = latest.revision!;
  const sent: Receipt = { dispatch: "sent" };
  result.resolve({ text: "", receipt: sent });
  await native;
  owner.pending = false;
  latest = frame(change === "old capture" ? revision : revision + 1, { revision });
  const after = view(finalPixel);
  after.observation = "after-receipt";
  after.receipt = change === "copied receipt" ? { ...sent } : sent;
  if (change === "other pixels") after.image = image(7);
  const signal = turn.begin(latest);
  turn.follow(after);
  const command = change === "other key" ? { ...key, key: "left" } : key;
  const stream = turn.decisions({ ...request, view: after, pixels: change !== "no pixels",
    recentCommands: [confirmed(1, command, before, first.time, after.receipt)] }, signal, vi.fn(), vi.fn());
  const answer = change !== "not started" ? stream.next().catch(error => error) : undefined;
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(answer ? 2 : 1);
  if (change === "pointer") feed.input = { kind: "motion", inputRevision: 1, inputAt: 1,
    motionAt: 1, buttonsDown: false, keysDown: false };
  const advance = () => turn.notice(latest = frame(revision + 2));
  if (change === "new pixels") advance();
  expect(signal.aborted).toBe(false);
  return { signal, requests, publish, advance, resolve: calls.at(-1)!.result.resolve, commit: () => turn.publish(false),
    async answer() { formal.resolve(); return answer; },
    async finish() {
      formal.resolve();
      const packet = await answer;
      await stream.return(undefined);
      session.close();
      return packet;
    } };
}

describe("live session review through native authorization and receipt", () => {

  it("accepts transient motion only when the final picture is reviewed and still current on both checks", async () => {
    const task = await afterReceipt("", true);
    expect(task.requests[1].receiptTransfer).toBeDefined();
    task.resolve({ decision: "continue" });
    expect(await task.answer()).toMatchObject({ value: { plan: { steps: [{ op: "done" }] } } });
    await expect(task.commit()).resolves.toBe(false);
    await expect(task.commit()).resolves.toBe(false);
    expect(task.signal.aborted).toBe(false);
    await task.finish();
  });

  it.each(["return", "revisit", "copied receipt", "old capture", "other pixels", "other key", "no pixels",
    "pointer", "not started", "new pixels", "timeout", "no verdict", "reobserve"])(
    "retains the motion veto on %s", async change => {
      const task = await afterReceipt(change, true);
      if (change !== "timeout") task.resolve(change === "reobserve" ? reobserve :
        change === "no verdict" ? undefined : { decision: "continue" });
      await task.answer();
      const attempt = task.commit().catch(error => error);
      await vi.advanceTimersByTimeAsync(1250);
      expect(await attempt).toBeInstanceOf(NewObservation);
      expect(task.signal.aborted).toBe(true);
      await task.finish();
    });

  it("withdraws an approved result if the current screen changes before the second publication check", async () => {
    const task = await afterReceipt("", true);
    task.resolve({ decision: "continue" });
    await task.answer();
    await expect(task.commit()).resolves.toBe(false);
    task.advance();
    await expect(task.commit()).rejects.toBeInstanceOf(NewObservation);
    expect(task.signal.aborted).toBe(true);
    await task.finish();
  });

  it("keeps the formal same-picture recheck alive when the execution reader asks to reobserve", async () => {
    const task = await afterReceipt();
    expect(task.requests[1].receiptTransfer).toBeDefined();
    task.resolve(reobserve);
    await Promise.resolve();
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", reobserve);
    expect(task.signal.aborted).toBe(false);
    expect(await task.finish()).toMatchObject({ value: { plan: { steps: [{ op: "done" }] } } });
    expect(task.requests).toHaveLength(2);
  });

  it("keeps planning but refuses to commit a disputed result while the matching review settles", async () => {
    const task = await afterReceipt();
    const attempt = task.commit().catch(error => error);
    await vi.advanceTimersByTimeAsync(40);
    task.resolve(reobserve);
    await vi.advanceTimersByTimeAsync(1);
    expect(await attempt).toBeInstanceOf(NewObservation);
    expect(task.signal.reason).toBeInstanceOf(NewObservation);
    await task.finish();
  });

  it("allows a completed review to confirm the same answer", async () => {
    const task = await afterReceipt();
    const attempt = task.commit();
    task.resolve({ decision: "continue" });
    await vi.advanceTimersByTimeAsync(1);
    await expect(attempt).resolves.toBe(false);
    await task.finish();
  });

  it.each(["timeout", "no verdict"])("requires a read-only recheck on %s", async mode => {
    const task = await afterReceipt();
    const attempt = task.commit().catch(error => error);
    if (mode === "no verdict") task.resolve(undefined);
    await vi.advanceTimersByTimeAsync(1250);
    expect(await attempt).toBeInstanceOf(NewObservation);
    expect(task.signal.reason).toBeInstanceOf(NewObservation);
    await task.finish();
  });

  it("still honors a late stop on the exact admitted execution frame", async () => {
    const task = await afterReceipt();
    expect(task.requests[1].receiptTransfer).toBeDefined();
    task.resolve(stop);
    await Promise.resolve();
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", stop);
    expect(task.signal.aborted).toBe(true);
    await task.finish();
  });

  it.each(["copied receipt", "old capture", "other pixels", "other key", "no pixels", "pointer", "not started"])(
    "requires another observation after a late review with %s", async change => {
      const task = await afterReceipt(change);
      task.resolve(reobserve);
      await Promise.resolve();
      expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", reobserve);
      expect(task.signal.reason).toBeInstanceOf(NewObservation);
      await task.finish();
    });

  it("does not let the late execution review hide a new screen change", async () => {
    const task = await afterReceipt("new pixels");
    task.resolve(reobserve);
    await vi.advanceTimersByTimeAsync(120);
    expect(task.signal.reason).toBeInstanceOf(NewObservation);
    await task.finish();
  });

  it("publishes an effective in-flight judgment under repeated same-picture notices", async () => {
    const task = await inFlight();
    for (let n = 3; n <= 14; n++) {
      task.notice(n, { jpeg: jpeg(2) });
      await vi.advanceTimersByTimeAsync(101);
    }
    task.calls[0].result.resolve(reobserve);
    await Promise.resolve();
    expect(task.calls).toHaveLength(1);
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", reobserve);
    expect(task.first.reason).toBeInstanceOf(ReassessAfterInput);
    await task.operation.finish();
    task.session.close();
  });

  it("starts the executing reader only after admission and only on a post-admission picture", async () => {
    const task = panel();
    const operation = await task.issue();
    task.notice(2);
    await vi.advanceTimersByTimeAsync(120);
    expect(task.calls).toHaveLength(0);
    expect(operation.allow()).toBe(true);
    expect(operation.allow()).toBe(false);
    await vi.advanceTimersByTimeAsync(120);
    expect(task.calls).toHaveLength(0);
    task.notice(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(task.calls.map(c => c.input)).toEqual([{ ...input(3), before: image(2) }]);
    expect(task.session.pendingReceipt).toBe(true);
    expect(task.receipt).not.toHaveBeenCalled();
    task.calls[0].result.resolve(reobserve);
    await Promise.resolve();
    expect(task.first.reason).toBeInstanceOf(ReassessAfterInput);
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", reobserve);
    expect(task.turn.reserve("drag")).toBeUndefined();
    expect((await operation.finish())?.receipt?.dispatch).toBe("sent");
    expect(task.session.pendingReceipt).toBe(false);
    expect(task.receipt).toHaveBeenCalledOnce();
    task.session.close();
  });

  it("discards an older stop even when the new notification arrived before its JPEG", async () => {
    const task = await inFlight();
    task.notice(3);
    task.calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(task.publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(task.calls[1].input).toEqual(input(3));
    task.notice(4);
    await vi.advanceTimersByTimeAsync(100);
    task.notice(5);
    await vi.advanceTimersByTimeAsync(100);
    expect(task.calls).toHaveLength(2);
    task.calls[1].result.resolve(stop);
    await Promise.resolve();
    expect(task.calls[2].input).toEqual(input(5));
    task.calls[2].result.resolve({ decision: "continue" });
    await Promise.resolve();
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", { decision: "continue" });
    expect(task.first.aborted).toBe(false);
    await task.operation.finish();
    task.session.close();
  });

  it("hands off a short action's review to the next unsent proposal without holding up the receipt", async () => {
    const task = await inFlight();
    await task.operation.finish();
    expect(task.receipt).toHaveBeenCalledOnce();
    expect(task.session.pendingReceipt).toBe(false);
    const cycles = task.turn.cycles();
    expect((await cycles.next()).value).toEqual({ resumed: false, revision: 0 });
    const next = task.begin();
    expect(task.calls[0].signal.aborted).toBe(false);
    expect(next.aborted).toBe(false);
    task.calls[0].result.resolve(reobserve);
    await Promise.resolve();
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", reobserve);
    expect(next.aborted).toBe(true);
    expect(() => task.turn.reserve("click")).toThrow();
    expect(task.receipt).toHaveBeenCalledOnce();
    await cycles.return(undefined);
    task.session.close();
  });

  it("expires a handed-off review at the next reservation, even for the same action", async () => {
    const task = await inFlight();
    await task.operation.finish();
    const next = task.begin();
    const second = await task.issue();
    expect(task.calls[0].signal.aborted).toBe(true);
    task.calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(task.publish).not.toHaveBeenCalled();
    expect(next.aborted).toBe(false);
    expect(second.allow()).toBe(true);
    await second.finish();
    expect(task.receipt).toHaveBeenCalledTimes(2);
    task.session.close();
  });

  it("does not let a settled action veto the successor on a newer picture", async () => {
    const task = await inFlight();
    await task.operation.finish();
    task.notice(3);
    const next = task.begin();
    task.calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(task.publish).not.toHaveBeenCalled();
    expect(next.aborted).toBe(false);
    task.session.close();
  });

  it.each(["revoke", "switch", "generation", "takeover", "replace", "stop"])(
    "cancels the active model on %s and ignores a delayed verdict without losing the native receipt", async reason => {
      const task = await inFlight();
      switch (reason) {
        case "revoke": task.revoke(); break;
        case "switch": task.notice(3, { window: 99 }); break;
        case "generation": task.notice(3, { generation: 5 }); break;
        case "takeover": task.owner.dirty = true; task.turn.invalidate(); break;
        case "replace": task.session.activate({ ...task.owner, submissionID: "two", pending: false }); break;
        case "stop": task.session.stop(); break;
      }
      expect(task.calls[0].signal.aborted).toBe(true);
      expect(task.session.pendingReceipt).toBe(true);
      task.calls[0].result.resolve(reobserve);
      await task.operation.finish();
      expect(task.publish).not.toHaveBeenCalled();
      expect(task.receipt).toHaveBeenCalledOnce();
      expect(task.session.pendingReceipt).toBe(false);
      task.session.close();
    });

  it.each(["uncertain", "not_sent", "unreported"] as const)(
    "refuses to transfer a review after a %s receipt", async dispatch => {
      const task = await inFlight();
      await task.operation.finish(dispatch);
      expect(task.calls[0].signal.aborted).toBe(true);
      task.calls[0].result.resolve(stop);
      await Promise.resolve();
      expect(task.publish).not.toHaveBeenCalled();
      task.session.close();
    });

  it.each(["new decision", "new input", "new owner", "revoke"] as const)(
    "drops the thinking veto following a repaint and %s", async reason => {
      const task = panel();
      task.notice(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(task.first.reason).toBeInstanceOf(NewObservation);
      expect(task.calls).toHaveLength(1);
      if (reason === "new decision") task.begin();
      if (reason === "new input") task.notice(3, { inputRevision: 1 });
      if (reason === "new owner") task.session.activate({ ...task.owner, submissionID: "two" });
      if (reason === "revoke") task.revoke();
      task.calls[0].result.resolve(stop);
      await Promise.resolve();
      expect(task.publish).not.toHaveBeenCalled();
      task.session.close();
    });

  it("starts independent thinking review before the old decision retires on changed pixels", async () => {
    const task = panel();
    task.notice(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(task.calls.map(c => c.input)).toEqual([{ ...input(2), phase: "thinking", op: "observe" }]);
    expect(task.first.reason).toBeInstanceOf(NewObservation);
    expect(task.calls[0].signal.aborted).toBe(false);
    task.calls[0].result.resolve(stop);
    await Promise.resolve();
    expect(task.publish).toHaveBeenCalledExactlyOnceWith("one", stop);
    task.session.close();
  });
});
