import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Box, Mark } from "../src/main/side-dive/contract.js";
import { FinishedMarks, type DisplayMark, type MarkOwner, type MarkSurface } from "../src/main/side-dive/finished-marks.js";

const wait = () => new Promise<void>((resolve) => setImmediate(resolve));
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const owner = { pid: 11, window: 22 };
const mark = (): Mark => ({
  kind: "ring", rect: [40, 20, 50, 50], window: 22, label: "A", speed: "fast",
});
function frame(x = 0, rate?: number): MarkSurface {
  const rect: Box = [x, 0, 400, 200];
  return { ...owner, launch: 1, rect, visible: [rect], maximumFramesPerSecond: rate };
}
function setup() {
  const state = { authorized: true, result: [frame()] as MarkSurface[] | undefined };
  const inspect = vi.fn(async (_: MarkOwner[]) => state.result);
  const draw = vi.fn((_marks: DisplayMark[], _retained: boolean) => {});
  const history = new FinishedMarks({ current: () => state.authorized, display: () => 1, inspect, draw });
  const latest = () => draw.mock.calls.at(-1)?.[0];
  const save = async (item = mark()) => {
    history.remember([item], frame());
    await wait();
  };
  const defer = () => {
    let release!: (value: MarkSurface[] | undefined) => void;
    inspect.mockImplementationOnce(() => new Promise<MarkSurface[] | undefined>(done => { release = done; }));
    return (value?: MarkSurface[]) => release(value);
  };
  return { history, state, inspect, draw, latest, save, defer };
}
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("retained ink geometry clock", () => {
  it("wakes only with retained ink, polls every 64 ms and skips static paints", async () => {
    const { history, state, save, inspect, draw } = setup();
    history.show([mark()]);
    await advance(256);
    expect(inspect).not.toHaveBeenCalled();
    await save();
    const paints = draw.mock.calls.length;
    await advance(63);
    expect(inspect).toHaveBeenCalledTimes(1);
    state.result = [frame(0, 120)];
    await advance(1 + 64 * 4);
    expect(inspect).toHaveBeenCalledTimes(6);
    expect(draw).toHaveBeenCalledTimes(paints);
    expect(inspect.mock.calls.every(([owners]) => JSON.stringify(owners) === JSON.stringify([owner]))).toBe(true);
  });

  it.each([[120, 9], [60, 17], [30, 34], [undefined, 17]] as const)(
    "uses the maximum display rate %s only after a geometry change", async (rate, delay) => {
      const { state, save, inspect, latest, draw } = setup();
      await save();
      state.result = [frame(10, rate)];
      await advance(64);
      expect(latest()?.[0].rect).toEqual([50, 20, 50, 50]);
      const paints = draw.mock.calls.length;
      await advance(delay - 1);
      expect(inspect).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(inspect).toHaveBeenCalledTimes(3);
      await advance(500 - delay);
      const count = inspect.mock.calls.length;
      await advance(63);
      expect(inspect).toHaveBeenCalledTimes(count);
      await advance(1);
      expect(inspect).toHaveBeenCalledTimes(count + 1);
      expect(draw).toHaveBeenCalledTimes(paints);
    },
  );

  it("carries fractional deadlines and renews 500 ms from the latest change", async () => {
    const { state, save, inspect, latest } = setup();
    await save();
    state.result = [frame(10, 120)];
    await advance(64 + 25);
    expect(inspect).toHaveBeenCalledTimes(5);
    await advance(450);
    state.result = [frame(20, 120)];
    await advance(9);
    expect(latest()?.[0].rect).toEqual([60, 20, 50, 50]);
    const count = inspect.mock.calls.length;
    await advance(100);
    expect(inspect.mock.calls.length - count).toBe(12);
  });

  it("tracks changes to the visible clip without re-anchoring the original stroke", async () => {
    const { state, save, inspect, latest } = setup();
    const m = mark();
    await save(m);
    state.result = [{ ...frame(0, 120), visible: [[10, 0, 130, 200]] }];
    await advance(64);
    expect(latest()?.[0].clip).toEqual(state.result[0].visible);
    state.result = [frame(0, 120)];
    await advance(9);
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(latest()?.[0].clip).toEqual(state.result[0].visible);
    expect(m).toEqual(mark());
  });

  it("waits for a single slow response and does not replay expired ticks", async () => {
    const { state, save, defer, inspect, latest } = setup();
    await save();
    state.result = [frame(10, 120)];
    await advance(64);
    const release = defer();
    await advance(9 + 1800);
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    release(state.result);
    await wait();
    await advance(63);
    expect(inspect).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(inspect).toHaveBeenCalledTimes(4);
    expect(latest()?.[0].rect).toEqual([50, 20, 50, 50]);
  });

  it("hides a failed or occluded query, never polling faster after failure", async () => {
    const { state, save, inspect, latest, draw } = setup();
    await save();
    state.result = [frame(12, 120)];
    await advance(64);
    inspect.mockRejectedValueOnce(Error("unavailable"));
    await advance(9);
    expect(latest()).toEqual([]);
    expect(draw).toHaveBeenLastCalledWith([], true);
    const paints = draw.mock.calls.length;
    state.result = [{ ...frame(50), visible: [] }];
    await advance(63);
    expect(inspect).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(draw).toHaveBeenCalledTimes(paints);
    state.result = [frame(50)];
    await advance(64);
    expect(latest()?.[0].rect).toEqual([90, 20, 50, 50]);
  });

  it("hides immediately on a switch and folds pending refreshes into one new query", async () => {
    const { history, state, save, inspect, defer, latest } = setup();
    await save();
    const release = defer();
    await advance(64);
    await history.refresh(true);
    await history.refresh(true);
    await history.refresh();
    expect(latest()).toEqual([]);
    state.result = [frame(70)];
    await advance(200);
    expect(inspect).toHaveBeenCalledTimes(2);
    release([frame(30)]);
    await wait();
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(latest()?.[0].rect).toEqual([110, 20, 50, 50]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(["clear", "erase", "lost", "closed", "replaced", "resized"] as const)(
    "cancels timers and ignores late geometry after %s", async mode => {
      const { history, state, save, inspect, defer, latest } = setup();
      await save();
      const release = defer();
      await advance(64);
      if (mode === "clear") history.clear();
      if (mode === "erase") history.erase(0);
      if (mode === "lost") state.authorized = false;
      release(mode === "closed" ? [] : mode === "replaced" ? [{ ...frame(), launch: 2 }] :
        mode === "resized" ? [{ ...frame(), rect: [0, 0, 405, 200] }] : [frame(100)]);
      await advance(750);
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(latest()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("cancels an idle timer on erasing the last owner and checks revocation before querying", async () => {
    const { state, save, history, inspect, latest } = setup();
    await save();
    history.erase(0);
    expect(vi.getTimerCount()).toBe(0);
    await advance(250);
    await save();
    state.authorized = false;
    await advance(64);
    expect(latest()).toEqual([]);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
