import { describe, expect, it, vi } from "vitest";
import type { Box, Mark } from "../src/main/side-dive/contract.js";
import { FinishedMarks, isReplyBackdrop, type DisplayMark, type MarkOwner, type MarkSurface } from "../src/main/side-dive/finished-marks.js";
const rect: Box = [-400, 10, 400, 200];
const owner = { pid: 11, window: 22, rect };
const surface: MarkSurface = { ...owner, visible: [rect], launch: 300 };
const ring = (): Mark => ({
  kind: "ring", rect: [-220, 40, 120, 60], points: [[-220, 40], [-100, 100]],
  window: owner.window, label: "位置", speed: "fast", motion: { origin: [300, 350], duration: 100 },
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup() {
  const state = { authorized: true, surfaces: [surface] as MarkSurface[] | undefined };
  const inspect = vi.fn(async (_: MarkOwner[]) => state.surfaces);
  const draw = vi.fn((_marks: DisplayMark[], _retained: boolean) => {});
  const history = new FinishedMarks({ current: () => state.authorized, display: ([x]) => x < 0 ? 1 : 2, inspect, draw });
  const shown = () => draw.mock.calls.at(-1)?.[0];
  const save = async (mark = ring()) => {
    history.show([mark]);
    const frame = { ...owner, jpeg: "discard", observation: "discard" };
    history.remember([mark], frame);
    await tick();
  };
  return { history, state, inspect, draw, shown, save };
}
describe("visual-only finished annotations", () => {
  it("retires only adjacent same-display backgrounds even when another display consumes a slot", () => {
    const { history, shown } = setup();
    const plate: DisplayMark = { kind: "rect", window: 0, display: 1, speed: "fast", label: "",
      fill: "#ffffff", stroke: "#000000", rect: [490, 370, 460, 88] };
    const label: DisplayMark = { kind: "note", window: 0, display: 1, speed: "fast", label: "收到",
      textStyle: "title1", rect: [518, 385, 24, 24] };
    const size = { width: 270, height: 83 };
    expect(isReplyBackdrop(plate, label, size)).toBe(true);
    expect(isReplyBackdrop({ ...plate, kind: "box" }, label, size)).toBe(true);
    expect(isReplyBackdrop({ ...plate, fill: undefined }, label, size)).toBe(false);
    expect(isReplyBackdrop({ ...plate, display: 2 }, label, size)).toBe(false);
    expect(isReplyBackdrop({ ...plate, rect: [490, 370, 960, 480] }, label, size)).toBe(false);
    const other = { ...ring(), display: 2 };
    history.show([plate, other, label]);
    expect(history.closeReply(2, 0)).toEqual([label, plate]);
    expect(shown()).toEqual([other]);
    const next = { ...label };
    const sameScreen = { ...other, display: 1 };
    history.show([{ ...plate }, sameScreen, next]);
    expect(history.closeReply(2, 0)).toEqual([next]);
    expect(shown()).toHaveLength(2);
  });

  it("retires a desktop reply and its backdrop together without erasing other marks", () => {
    const { history, shown } = setup();
    const label: Mark = { ...ring(), window: 0, kind: "note", rect: [-220, 40, 24, 24], textStyle: "body", label: "收到" };
    const plate: Mark = { ...ring(), window: 0, kind: "platter", label: "" };
    const circle = ring();
    history.show([plate, label, circle]);
    const id = shown()![1].replyId;
    expect(id).toBeTypeOf("number");
    history.show([circle, plate, label]);
    expect(shown()![2].replyId).toBe(id);
    expect(history.closeReply(0)).toBeUndefined();
    expect(history.closeReply(2, 1)).toEqual([label, plate]);
    expect(shown()).toEqual([circle]);
    history.show([circle, plate, label, { ...label }]);
    expect(shown()).toHaveLength(2);
    expect(shown()![1].replyId).not.toBe(id);
  });
  it("keeps only graphics after a focus change and follows the owner's origin without drift", async () => {
    const { history, state, inspect, shown, draw, save } = setup();
    const mark = ring();
    await save(mark);
    expect(inspect).toHaveBeenCalledExactlyOnceWith([{ pid: 11, window: 22 }]);
    history.show([]);
    expect(shown()).toHaveLength(1);
    expect(shown()![0]).toMatchObject({ clip: [rect], display: 1, settled: true, label: "位置" });
    for (const field of ["motion", "jpeg", "observation", "captureTime", "controls", "anchor"])
      expect(shown()![0]).not.toHaveProperty(field);
    const calls = draw.mock.calls.length;
    await history.refresh();
    expect(draw).toHaveBeenCalledTimes(calls);
    const clipped: Box[] = [[-350, 30, 220, 200], [-50, 30, 100, 200]];
    state.surfaces = [{ ...surface, rect: [-350, 30, 400, 200], visible: clipped }];
    const switched = history.refresh(true);
    expect(shown()).toEqual([]);
    await switched;
    expect(shown()![0]).toMatchObject({ rect: [-170, 60, 120, 60], points: [[-170, 60], [-50, 120]], clip: clipped });
    state.surfaces = [surface];
    await history.refresh();
    expect(shown()![0].points).toEqual(mark.points);
    expect(mark).toEqual(ring());
  });
  it("hides minimized, covered and unverified owners, reviving only a confirmed window", async () => {
    const { history, state, shown, draw, save } = setup();
    await save();
    history.show([]);
    for (const off of [undefined, [{ ...surface, visible: [] }]]) {
      state.surfaces = off;
      await history.refresh();
      expect(draw).toHaveBeenLastCalledWith([], true);
      state.surfaces = [surface];
      await history.refresh();
      expect(shown()).toHaveLength(1);
    }
    state.surfaces = [{ ...surface, rect: [-400, 10, 404, 202] }];
    await history.refresh();
    expect(shown()).toHaveLength(1);
  });
  it.each([
    ["closed", []], ["other process", [{ ...surface, pid: 21 }]], ["different window", [{ ...surface, window: 23 }]],
    ["reused PID", [{ ...surface, launch: 301 }]], ["new display", [{ ...surface, rect: [10, 10, 400, 200] }]],
    ["resized", [{ ...surface, rect: [-400, 10, 400, 203] }]],
  ] as [string, MarkSurface[]][])("retires %s without falling back to stale live geometry", async (_, next) => {
    const { history, state, inspect, shown, draw, save } = setup();
    const mark = ring();
    await save(mark);
    state.surfaces = next;
    await history.refresh();
    expect(draw).toHaveBeenLastCalledWith([], false);
    state.surfaces = [surface];
    history.show([mark]);
    history.remember([mark], owner);
    await history.refresh();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(shown()).toEqual([]);
  });
  it("separates same-named graphics by window, maps erase only to a matching live graphic", async () => {
    const { history, state, inspect, shown, save } = setup();
    const mark = { ...ring(), drawingId: "a" };
    await save(mark);
    await save({ ...mark, label: "替换" });
    history.show([]);
    expect(shown()?.map((m) => m.label)).toEqual(["替换"]);
    const second = { ...surface, window: 42 };
    state.surfaces = [surface, second];
    const next = { ...mark, window: second.window, label: "新窗口" };
    history.show([next]);
    history.remember([next], second);
    await tick();
    expect(inspect).toHaveBeenLastCalledWith([{ pid: 11, window: 22 }, { pid: 11, window: 42 }]);
    expect(shown()?.map((m) => m.label)).toEqual(["替换", "新窗口"]);
    expect(history.erase(6)).toBeUndefined();
    expect(history.erase(0)).toBeUndefined();
    expect(shown()?.map((m) => m.label)).toEqual(["新窗口"]);
    expect(history.erase(0)).toBe(0);
    expect(shown()).toEqual([]);
  });
  it.each(["clear", "revoke", "switch"] as const)("rejects late geometry after %s", async (mode) => {
    const { history, state, inspect, shown, save } = setup();
    await save();
    history.show([]);
    let release!: (result: MarkSurface[]) => void;
    inspect.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const old = history.refresh();
    if (mode === "switch") {
      state.surfaces = [{ ...surface, visible: [] }];
      await history.refresh(true);
      await history.refresh();
    } else if (mode === "clear") history.clear();
    else state.authorized = false;
    release([surface]);
    await old;
    await tick();
    expect(shown()).toEqual([]);
    expect(inspect).toHaveBeenCalledTimes(mode === "switch" ? 3 : 2);
    if (mode !== "switch") {
      state.authorized = true;
      history.show([]);
      await history.refresh();
      expect(shown()).toEqual([]);
    }
  });
  it("ignores transient cursors and unrelated windows, bounds retained graphics and scans once per window", async () => {
    const { history, inspect, shown } = setup();
    history.remember([{ ...ring(), kind: "cursor" }, { ...ring(), window: 900 }], owner);
    await tick();
    expect(inspect).not.toHaveBeenCalled();
    history.remember(Array.from({ length: 16 }, (_, i) => ({ ...ring(), label: String(i) })), owner);
    await tick();
    expect(inspect).toHaveBeenCalledExactlyOnceWith([{ pid: 11, window: 22 }]);
    expect(shown()).toHaveLength(12);
    expect(shown()?.[0].label).toBe("4");
  });
});

describe("display ink after a pinned action", () => {
  it("keeps fixed display pixels across an owner's move and partial cover without restoring input", async () => {
    const { history, state, draw, shown } = setup();
    const mark = ring();
    history.show([mark]);
    history.remember([mark], { ...owner, displayLaunch: surface.launch });
    await tick();
    history.show([]);
    const calls = draw.mock.calls.length;
    state.surfaces = [{ ...surface, rect: [-355, 110, 400, 200], visible: [[-355, 110, 40, 50]] }];
    await history.refresh();
    expect(draw).toHaveBeenCalledTimes(calls);
    expect(shown()).toEqual([expect.objectContaining({
      rect: mark.rect, points: mark.points, display: 1, settled: true,
    })]);
    for (const field of ["motion", "clip", "launch", "contact", "ripples", "observation"])
      expect(shown()![0]).not.toHaveProperty(field);
    expect(history.erase(0)).toBeUndefined();
    expect(shown()).toEqual([]);
    history.clear();
  });
  it("rejects a replacement process even on the very first snapshot", async () => {
    const { history, shown } = setup();
    const mark = ring();
    history.show([mark]);
    history.remember([mark], { ...owner, displayLaunch: surface.launch + 1 });
    await tick();
    expect(shown()).toEqual([]);
    history.clear();
  });
  it("retains the original clip and hides on loss of visibility, retiring across displays", async () => {
    const { history, state, shown } = setup();
    const mark = { ...ring(), clip: [rect] };
    history.remember([mark], { ...owner, displayLaunch: surface.launch });
    await tick();
    state.surfaces = [{ ...surface, visible: [] }];
    await history.refresh();
    expect(shown()).toEqual([]);
    state.surfaces = [{ ...surface, visible: [[-355, 110, 40, 50]] }];
    await history.refresh();
    expect(shown()![0].clip).toEqual([rect]);
    state.surfaces = [{ ...surface, rect: [20, 10, 400, 200] }];
    await history.refresh();
    state.surfaces = [surface];
    await history.refresh();
    expect(shown()).toEqual([]);
    history.clear();
  });
});
