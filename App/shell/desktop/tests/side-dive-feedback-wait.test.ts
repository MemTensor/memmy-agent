import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planSchema, type Frame } from "../src/main/side-dive/contract.js";
import { waitForFeedback } from "../src/main/side-dive/feedback-wait.js";
import { samePicture, sameResult } from "../src/main/side-dive/result-review.js";
import type { FrameNotice } from "../src/main/side-dive/watch.js";

const baseline: Frame = {
  pid: 1, window: 2, generation: 3, revision: 4, rect: [0, 0, 200, 100], capturedAt: 10, time: 10, captureTime: 128,
};
const changed = { ...baseline, revision: 5, capturedAt: 10.2, time: 10.2, captureTime: 129 };
function fixture(sampled = baseline, cached?: FrameNotice, budget = 1500) {
  const controller = new AbortController(), off = vi.fn();
  let send!: (n?: FrameNotice) => void;
  const work = waitForFeedback(baseline, sampled, budget, controller.signal, fn => {
    send = fn;
    fn(cached);
    return off;
  });
  return { send, work, controller, off };
}

describe("screen update wait", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it("counts time spent deciding against the original picture", async () => {
    const a = fixture({ ...baseline, time: 12 });
    await expect(a.work).resolves.toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("uses a newer observation even before the listener is installed", async () => {
    const a = fixture({ ...baseline, time: 10.5 }, changed);
    await vi.advanceTimersByTimeAsync(0);
    expect(await a.work).toBe("changed");
    expect(a.off).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("waits for the last change without resetting on another copy of the same picture", async () => {
    const a = fixture();
    a.send(changed);
    await vi.advanceTimersByTimeAsync(100);
    a.send({ ...changed, revision: 6, captureTime: 130 });
    await vi.advanceTimersByTimeAsync(80);
    a.send({ ...changed, revision: 6, captureTime: 131 });
    await vi.advanceTimersByTimeAsync(39);
    expect(a.off).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await a.work).toBe("changed");
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([{ window: 4 }, { pid: 2 }, { generation: 2 }, { captureTime: 128 }, { capturedAt: 9 }])(
    "ignores an unrelated or old notification %j", async patch => {
      const a = fixture({ ...baseline, time: 11 });
      a.send({ ...changed, ...patch });
      await vi.advanceTimersByTimeAsync(499);
      expect(a.off).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await a.work).toBe("timeout");
      expect(vi.getTimerCount()).toBe(0);
    });
  it.each([{ invalidated: true }, { generation: 4 }, { retiredCaptureTime: 128 }])(
    "releases the subscription when the originating observation expires %j", async patch => {
      const a = fixture(baseline, { ...changed, ...patch });
      expect(await a.work).toBe("retired");
      expect(a.off).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  it("does not extend the deadline during animation", async () => {
    const a = fixture({ ...baseline, time: 11 }, undefined, 1200);
    for (let i = 0; i < 4; i++) {
      a.send({ ...changed, revision: 5 + i, capturedAt: 11 + 0.05 * i, captureTime: 129 + i });
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(await a.work).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cancels both timers on stop", async () => {
    const a = fixture();
    a.send(changed);
    const error = new Error("stop");
    a.controller.abort(error);
    await expect(a.work).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
    expect(a.off).toHaveBeenCalledTimes(1);
  });
  it.each([{ app: "Editor" }, { window: 42 }, { ms: 2500 }, { until: 12 }])(
    "keeps the refresh bound to the observed window and separate from timers %j", patch => {
      expect(planSchema.safeParse({ steps: [{ op: "observe", onChange: true, ...patch }] }).success).toBe(false);
    });
  it("accepts an event-driven refresh only as the last step", () => {
    const update = { op: "observe", onChange: true };
    expect(planSchema.safeParse({ steps: [update] }).success).toBe(true);
    expect(planSchema.safeParse({ steps: [update, { op: "click", index: 4 }] }).success).toBe(false);
    expect(planSchema.safeParse({ steps: [{ op: "wait", change: 2500 }] }).success).toBe(false);
  });
  it("preserves the semantics of absolute and explicit delays", () => {
    for (const value of [{ ms: 0 }, { ms: 15000 }, { until: 9999 }]) {
      const steps = [{ op: "wait", ...value }];
      expect(planSchema.parse({ steps }).steps).toEqual(steps);
    }
  });
});

describe("checking a changed result frame", () => {
  const frame = () => ({ width: 320, height: 180, bgra: new Uint8Array(320 * 180 * 4).fill(255) });
  it("ignores a single blinking caret only in an identified editor", () => {
    const a = frame(), b = frame();
    for (let i = 10; i < 25; i++) b.bgra[(i * 320 + 20) * 4] = 0;
    expect(samePicture(a, b, true)).toBe(true);
    expect(samePicture(a, b, false)).toBe(false);
    b.bgra[1] = 0;
    expect(samePicture(a, b, true)).toBe(false);
  });
  it("detects small localized changes, including a status badge at the edge", () => {
    const a = frame(), b = frame();
    for (let y = 174; y < 180; y++) for (let x = 314; x < 320; x++) b.bgra[4 * (y * 320 + x)] = 0;
    expect(samePicture(a, b, true)).toBe(false);
  });
  it("rejects changing scale and partial images", () => {
    const a = frame();
    expect(samePicture(a, { ...a, width: 180, height: 320 }, false)).toBe(false);
    expect(samePicture(a, { ...a, bgra: a.bgra.subarray(1) }, false)).toBe(false);
  });
});

describe("Window observations", () => {
  it("requires distinct observations of the same window and stable pixels for result equivalence", () => {
    const first = { app: "a", pid: 2, window: 3, text: "visible", image: "picture",
      imageSize: [100,80] as [number,number], rect: [0,0,100,80] as [number,number,number,number], elements: {}, observation: "before" };
    const second = { ...first, observation: "after" };
    expect(sameResult(first, second)).toBe(true);
    expect(sameResult(first, first)).toBe(false);
    expect(sameResult(first, { ...second, image: "different" })).toBe(false);
    expect(sameResult(first, { ...second, pid: 4 })).toBe(false);
    expect(sameResult(first, { ...second, liveSheet: [3, 4] })).toBe(false);
  });
});
