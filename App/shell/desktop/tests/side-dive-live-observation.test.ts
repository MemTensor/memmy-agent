import { afterEach, describe, expect, it, vi } from "vitest";
import type { Frame } from "../src/main/side-dive/contract.js";
import { DecisionWatch } from "../src/main/side-dive/decision-watch.js";
import { LiveObservation, type LivePicture } from "../src/main/side-dive/live-observation.js";
import type { ScreenFeed } from "../src/main/side-dive/watch.js";

const image = (n: number) => "data:image/jpeg;base64," + Buffer.from([n]).toString("base64");
function frame(n: number, extra: Partial<Frame> = {}): Frame {
  return {
    pid: 7, window: 12, generation: 4, rect: [40, 20, 640, 480], revision: n,
    captureTime: 1000 + n, capturedAt: n / 100, time: n / 100, pictureSize: [640, 480],
    inputRevision: 0, keysDown: false, buttonsDown: false, jpeg: image(n).split(",")[1],
    ...extra,
  };
}
function setup() {
  const owner = new AbortController();
  const current = vi.fn(() => true);
  const target = { pid: 7, app: "example", name: "Example" };
  let next = frame(1);
  const sample = vi.fn(async (): Promise<Frame | undefined> => next);
  const feed = {
    get change() { return next; },
    target, sample, active: async () => target, watch: async () => next, clear() {},
  } satisfies ScreenFeed;
  const live = new LiveObservation(feed, owner.signal, current);
  const notice = (n: number, extra?: Partial<Frame>) => live.notice(next = frame(n, extra));
  const start = (n: number, extra?: Partial<Frame>) => live.start(next = frame(n, extra), image(n));
  start(1);
  return { owner, current, feed, sample, live, notice, start, target };
}
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("live observations during a desktop task", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("samples a busy stream at bounded intervals without waiting for it to stop", async () => {
    vi.useFakeTimers();
    const { live, notice, sample } = setup();
    const seen: LivePicture[] = [];
    live.subscribe(p => { seen.push(p); });
    for (let i = 2; i <= 21; i++) {
      notice(i);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(sample).toHaveBeenCalledTimes(4);
    expect(seen.map(p => p.revision)).toEqual([6, 11, 16, 21]);
    expect(live.recent().map(p => p.revision)).toEqual([11, 16, 21]);
    expect(seen.at(-1)).toEqual({
      pid: 7, window: 12, generation: 4, revision: 21, image: image(21),
      captureTime: 1021, capturedAt: 0.21, pictureSize: [640, 480],
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(sample).toHaveBeenCalledTimes(4);
    live.cancel();
  });

  it("joins a pending native sample, skips the stale result and fetches the latest only", async () => {
    const { live, notice, sample } = setup();
    const first = pending<Frame>();
    sample.mockImplementationOnce(() => first.promise);
    const seen: number[] = [];
    live.subscribe(p => { seen.push(p.revision); });
    notice(2);
    const a = live.flush(), b = live.flush();
    await Promise.resolve();
    expect(sample).toHaveBeenCalledTimes(1);
    notice(3);
    notice(4);
    first.resolve(frame(2));
    expect((await Promise.all([a, b])).map(p => p?.revision)).toEqual([4, 4]);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([4]);
    live.cancel();
  });

  it("keeps the review lane moving while the encoder trails metadata without publishing old frames", async () => {
    vi.useFakeTimers();
    const { live, notice, sample } = setup();
    const reviews: number[] = [], published: number[] = [];
    live.subscribeReview(p => { reviews.push(p.revision); });
    live.subscribe(p => { published.push(p.revision); });
    notice(2);
    for (let i = 2; i <= 6; i++) {
      const encoded = pending<Frame>();
      sample.mockImplementationOnce(() => encoded.promise);
      await vi.advanceTimersByTimeAsync(100);
      notice(i + 1);
      encoded.resolve(frame(i));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(reviews).toEqual([2, 3, 4, 5, 6]);
    expect(published).toEqual([]);
    expect(live.recent().map(p => p.revision)).toEqual([1]);
    expect((await live.flush())?.revision).toBe(7);
    expect(reviews).toEqual([2, 3, 4, 5, 6, 7]);
    expect(published).toEqual([7]);
    live.cancel();
  });

  it.each([true, false])("continues a moving decision without publishing a trailing JPEG (same pixels=%s)", async same => {
    vi.useFakeTimers();
    const { live, notice, sample, feed } = setup();
    const refresh = vi.fn(), published = vi.fn();
    const watch = new DecisionWatch(frame(1), image(1), false, feed, () => true, refresh, undefined, live);
    live.subscribe(published);
    notice(2);
    let revision = 2;
    sample.mockImplementation(async () => {
      const encoded = frame(revision, same ? { jpeg: frame(1).jpeg } : {});
      notice(++revision);
      return encoded;
    });
    await vi.advanceTimersByTimeAsync(105);
    if (same) expect(refresh).not.toHaveBeenCalled();
    else expect(refresh).toHaveBeenCalledTimes(1);
    await watch.beforePublish();
    const changed = same ? revision : 3;
    expect(refresh.mock.calls).toEqual([[{ generation: 4, revision: changed, captureTime: 1000 + changed }]]);
    expect(published).not.toHaveBeenCalled();
    expect(live.recent().map(p => p.revision)).toEqual([1]);
    live.cancel();
  });

  it("does not misreport a failed capture as continued motion after an overtaken sample", async () => {
    const { live, notice, sample, feed } = setup();
    const refresh = vi.fn();
    const watch = new DecisionWatch(frame(1), image(1), false, feed, () => true, refresh, undefined, live);
    notice(2);
    sample.mockImplementationOnce(async () => {
      notice(3);
      return frame(2, { jpeg: frame(1).jpeg });
    }).mockResolvedValue(undefined);
    await watch.beforePublish();
    expect(refresh.mock.calls).toEqual([[undefined]]);
    expect(live.motionBoundary()).toBeUndefined();
    live.cancel();
  });

  it("revokes a review subscription before an outstanding JPEG arrives", async () => {
    vi.useFakeTimers();
    const { live, notice, sample } = setup();
    const encoded = pending<Frame>();
    sample.mockImplementationOnce(() => encoded.promise);
    const review = vi.fn();
    const off = live.subscribeReview(review);
    notice(2);
    await vi.advanceTimersByTimeAsync(100);
    notice(3);
    off();
    encoded.resolve(frame(2));
    await vi.advanceTimersByTimeAsync(200);
    expect(review).not.toHaveBeenCalled();
    live.cancel();
  });

  it("drops backlog independently for slow readers and aborts their work on pause", async () => {
    const { live, notice } = setup();
    const sent: number[] = [], fast: number[] = [], stop = pending<void>();
    const signals: AbortSignal[] = [];
    live.subscribe(async (p, signal) => {
      sent.push(p.revision);
      signals.push(signal);
      if (p.revision === 2) await stop.promise;
    });
    live.subscribe(p => { fast.push(p.revision); });
    for (let i = 2; i <= 5; i++) {
      notice(i);
      await live.flush();
    }
    expect(fast).toEqual([2, 3, 4, 5]);
    expect(sent).toEqual([2]);
    stop.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([2, 5]);
    live.pause();
    expect(signals.every(s => s.aborted)).toBe(true);
    expect(live.recent()).toEqual([]);
  });

  it("cancels immediately while waiting for a JPEG and never delivers it to a replacement", async () => {
    const { live, owner, start, notice, sample } = setup();
    const blocked = pending<Frame>();
    sample.mockImplementationOnce(() => blocked.promise);
    const old = vi.fn(), replacement = vi.fn();
    live.subscribe(old);
    notice(2);
    const waiting = live.flush();
    await Promise.resolve();
    live.pause();
    expect(await waiting).toBeUndefined();
    start(3, { window: 93, generation: 5 });
    live.subscribe(replacement);
    blocked.resolve(frame(2));
    notice(4, { window: 93, generation: 5 });
    await live.flush();
    expect(old).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(live.recent().map(p => p.window)).toEqual([93, 93]);
    owner.abort();
    expect(start(5)).toBe(false);
    expect(live.recent()).toEqual([]);
  });

  it("forgets retired captures and refuses a changed target even if the owner callback still allows it", async () => {
    const { live, notice, target, sample } = setup();
    notice(2);
    await live.flush();
    notice(3, { retiredCaptureTime: 1001 });
    expect(live.recent().map(p => p.revision)).toEqual([2]);
    target.pid = 99;
    expect(await live.flush()).toBeUndefined();
    expect(live.recent()).toEqual([]);
    expect(sample).toHaveBeenCalledTimes(1);
  });

  it("discards an invalidated window, new generation, external input or revoked authorization", async () => {
    const { live, start, notice, current } = setup();
    live.notice({ ...frame(2), invalidated: true });
    expect(live.recent()).toEqual([]);
    start(3);
    notice(4, { generation: 5 });
    expect(live.recent()).toEqual([]);
    start(5);
    notice(6, { buttonsDown: true, inputRevision: 1, pointerInputAt: 0.06, inputAt: 0.06 });
    expect(live.recent()).toEqual([]);
    start(7);
    current.mockReturnValue(false);
    expect(await live.flush()).toBeUndefined();
    expect(live.recent()).toEqual([]);
  });

  it("does not reuse a foreign capture or grant a stopped decision access to future frames", async () => {
    const { live, notice, sample, feed } = setup();
    const invalidated = vi.fn();
    const watch = new DecisionWatch(frame(1), image(1), false, feed, () => true, invalidated, undefined, live);
    watch.stop();
    notice(2);
    expect((await live.flush())?.revision).toBe(2);
    expect(invalidated).not.toHaveBeenCalled();
    sample.mockResolvedValueOnce(frame(3, { window: 33 }));
    notice(3);
    expect(await live.flush()).toBeUndefined();
    expect(live.recent()).toEqual([]);
  });

  it("does not expose a stale decision after the active model loses its evidence", async () => {
    const { live, notice, sample, feed } = setup();
    const invalidated = vi.fn();
    const watch = new DecisionWatch(frame(1), image(1), false, feed, () => true, invalidated, undefined, live);
    sample.mockRejectedValue(new Error("capture unavailable"));
    notice(2);
    await watch.beforePublish();
    expect(sample).toHaveBeenCalledTimes(2);
    expect(invalidated).toHaveBeenCalledTimes(1);
    live.cancel();
  });
});

describe("read-only pictures while native input is in flight", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("isolates the action window, keeps three ordered pictures and closes without cancelling accepted delivery", async () => {
    vi.useFakeTimers();
    const { live, notice, sample, start } = setup();
    expect(live.observeOnly(frame(1))).toBeUndefined();
    live.pause();
    notice(2);
    const delivery = pending<void>(), received: number[] = [], decision = vi.fn();
    let accepted: AbortSignal | undefined;
    const action = live.observeOnly(frame(1), (picture, signal) => {
      received.push(picture.revision);
      if (picture.revision === 6) {
        accepted = signal;
        return delivery.promise;
      }
    })!;
    expect(live.observeOnly(frame(1))).toBeUndefined();
    live.subscribe(decision);
    expect(action.recent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(sample).not.toHaveBeenCalled();
    for (let i = 3; i <= 6; i++) {
      notice(i);
      await vi.advanceTimersByTimeAsync(i === 3 ? 1 : 100);
    }
    expect(received).toEqual([3, 4, 5, 6]);
    expect(decision).not.toHaveBeenCalled();
    expect(live.recent()).toEqual([]);
    expect(await live.flush()).toBeUndefined();
    expect((await action.finish()).map(p => p.revision)).toEqual([4, 5, 6]);
    expect(accepted?.aborted).toBe(false);
    expect(action.recent()).toEqual([]);
    delivery.resolve();
    expect(start(7)).toBe(true);
    action.stop();
    expect(live.recent().map(p => p.revision)).toEqual([7]);
    live.cancel();
  });

  it("makes progress on a moving surface even when notifications overtake the encoder", async () => {
    vi.useFakeTimers();
    const { live, notice, sample } = setup();
    live.pause();
    const first = pending<Frame>();
    sample.mockImplementationOnce(() => first.promise);
    const action = live.observeOnly(frame(1))!;
    notice(2);
    await vi.advanceTimersByTimeAsync(1);
    notice(3);
    notice(4);
    first.resolve(frame(2));
    await vi.advanceTimersByTimeAsync(101);
    expect(action.recent().map(p => p.revision)).toEqual([2, 4]);
    expect(sample).toHaveBeenCalledTimes(2);
    action.stop();
  });

  it("discards action evidence on takeover, replacement, cancellation or revocation", async () => {
    vi.useFakeTimers();
    for (const reason of ["input", "window", "pid", "generation", "cancel", "revoked", "stopped"]) {
      const { live, notice, target, owner, current } = setup();
      live.pause();
      const receive = vi.fn((_p: LivePicture, _signal: AbortSignal) => {});
      const action = live.observeOnly(frame(1), receive)!;
      notice(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(action.recent()).toHaveLength(1);
      if (reason === "input") notice(3, { inputRevision: 1, keyAt: 0.03, inputAt: 0.03, keysDown: true });
      if (reason === "window") notice(3, { window: 78 });
      if (reason === "pid") target.pid++;
      if (reason === "generation") notice(3, { generation: 5 });
      if (reason === "cancel") owner.abort();
      if (reason === "revoked") current.mockReturnValue(false);
      if (reason === "stopped") action.stop();
      expect(action.recent()).toEqual([]);
      expect(receive.mock.calls[0][1].aborted).toBe(true);
      expect(await action.finish()).toEqual([]);
      live.cancel();
    }
  });

  it("refuses pictures captured before dispatch or after the receipt, and bounds the wait for encoding", async () => {
    vi.useFakeTimers();
    const { live, notice, sample } = setup();
    live.pause();
    const receive = vi.fn();
    const action = live.observeOnly(frame(1, { time: 0.02 }), receive)!;
    notice(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(sample).not.toHaveBeenCalled();
    notice(3);
    const ending = action.finish();
    notice(4);
    expect(await ending).toEqual([]);
    const blocked = pending<Frame>();
    sample.mockImplementationOnce(() => blocked.promise);
    const next = live.observeOnly(frame(4), receive)!;
    notice(5);
    const closing = next.finish();
    await vi.advanceTimersByTimeAsync(51);
    expect(await closing).toEqual([]);
    blocked.resolve(frame(5));
    await vi.advanceTimersByTimeAsync(200);
    expect(receive).not.toHaveBeenCalled();
    live.cancel();
  });
});
