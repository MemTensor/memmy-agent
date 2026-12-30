import { describe, expect, it, vi } from "vitest";
import type { DesktopFrame } from "../src/main/side-dive/desktop-picture.js";
import { desktopVision } from "../src/main/side-dive/desktop-vision.js";
import type { ScreenFeed } from "../src/main/side-dive/watch.js";

vi.mock("electron", () => {
  function image(bitmap: Buffer, width: number, height: number) {
    return {
      isEmpty: () => false,
      toBitmap: () => bitmap,
      toJPEG: () => Buffer.from("jpeg"),
      resize({ width: w, height: h }: { width: number; height: number }) {
        const resized = Buffer.alloc(w * h * 4);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const start = (Math.floor(y * height / h) * width + Math.floor(x * width / w)) * 4;
            bitmap.copy(resized, (y * w + x) * 4, start, start + 4);
          }
        }
        return image(resized, w, h);
      },
    };
  }
  return {
    nativeImage: {
      createFromBitmap: (bitmap: Buffer, { width, height }: { width: number; height: number }) => image(bitmap, width, height),
      createFromBuffer(bytes: Buffer) {
        const size = bytes[0] * 200;
        const bitmap = Buffer.alloc(size * size * 4, 32);
        for (let y = size / 4; y < size / 2; y++) {
          bitmap.fill(bytes[1], (y * size + size / 4) * 4, (y * size + size / 2) * 4);
        }
        return image(bitmap, size, size);
      },
    },
  };
});

function frame(revision: number, inspection = false, brighter = false): DesktopFrame {
  const size = inspection ? 400 : 200;
  return {
    activeDisplayID: 1, generation: 4, captureTime: revision * 100, revision, inspection,
    displays: [{
      displayID: 1, bounds: [-800, -300, 800, 800], size: [size, size],
      captureTime: revision * 100, jpeg: Buffer.from([inspection ? 2 : 1, brighter ? 160 : 64]).toString("base64"),
    }],
  };
}

function vision(desktopFrame: NonNullable<ScreenFeed["desktopFrame"]>) {
  return desktopVision({
    desktopFrame, active: async () => undefined, watch: async () => undefined,
    sample: async () => undefined, clear() {},
  }, () => true, () => [-550, 0]);
}

describe("SideDive desktop observations", () => {
  it("detaches an optional frame when the model returns and ignores its late result", async () => {
    const slow = Promise.withResolvers<DesktopFrame>();
    const controller = new AbortController();
    let reads = 0;
    const source = vision(async (_id, signal) => {
      reads++;
      if (reads === 2) {
        expect(signal).toBe(controller.signal);
        return slow.promise;
      }
      return frame(reads);
    });
    const view = (await source.sample())!;
    expect(view.smallPicture!()!.preview()).toContain("data:image/jpeg;base64,");
    const old = view.sampleDuringDecision!(controller.signal);
    controller.abort();
    const required = await source.next(new AbortController().signal, "dispatch");
    expect(required?.layout.revision).toBe(3);
    slow.resolve(frame(2));
    expect(await old).toBeUndefined();
    expect(required?.currentLayout()?.revision).toBe(3);
  });

  it("keeps the last valid layout and permission state if only background reads fail", async () => {
    let reads = 0;
    const source = vision(async () => ++reads === 1 ? frame(1) : undefined);
    const view = (await source.sample())!;
    for (let i = 0; i < 7; i++) expect(await view.sampleDuringDecision!(new AbortController().signal)).toBeUndefined();
    expect(view.current()).toBe(true);
    expect(source.captureStatus).toBe("verified");
  });

  it("retires a successful permission check when the open panel stops receiving usable frames", async () => {
    let readable = true;
    const source = vision(async () => readable ? frame(1) : undefined);
    expect(source.captureStatus).toBeUndefined();
    await source.sample();
    source.reset();
    expect(source.captureStatus).toBe("verified");
    readable = false;
    await source.sample();
    expect(source.captureStatus).toBeUndefined();
    for (let i = 1; i < 6; i++) await source.sample();
    expect(source.captureStatus).toBe("unavailable");
    source.reset();
    expect(source.captureStatus).toBe("unavailable");
    readable = true;
    await source.sample("inspection", true);
    await source.sample("wait-for-repaint", false, undefined, 50);
    expect(source.captureStatus).toBe("unavailable");
    await source.sample();
    expect(source.captureStatus).toBe("verified");
  });

  it("does not clear an outage with a late frame from an old display generation", async () => {
    const source = vision(async () => frame(1));
    source.markUnavailable();
    const pending = source.sample();
    source.reset();
    expect(await pending).toBeUndefined();
    expect(source.captureStatus).toBe("unavailable");
  });

  it("moves the observation to the verified window without moving the pointer or accepting an old frame", async () => {
    let revision = 0;
    const source = vision(async displayID => {
      const picture = frame(++revision);
      return { ...picture, cursorDisplayID: 1, activeDisplayID: displayID ?? 1, generation: displayID === 5 ? 5 : 4,
        displays: [...picture.displays, { ...picture.displays[0], displayID: 5, bounds: [-800, -1100, 800, 800] }] };
    });
    const initial = (await source.sample())!;
    source.followForeground(900, initial);
    expect(initial.current()).toBe(true);
    const inFlight = source.sample();
    source.followForeground(5, initial);
    expect(initial.current()).toBe(false);
    expect(await inFlight).toBeUndefined();
    const next = (await source.next(new AbortController().signal, "next"))!;
    expect(next.layout).toMatchObject({ activeDisplayID: 5, cursorDisplayID: 1, cursorPosition: [-550, 0] });
    expect(next.current()).toBe(true);
    source.followPointer();
    expect(next.current()).toBe(false);
    source.followForeground(5, initial);
    expect((await source.sample())?.layout.activeDisplayID).toBe(1);
  });

  it("retains only an active task's live generation during slow reasoning, without publishing new pictures", async () => {
    vi.useFakeTimers();
    let active = true;
    const desktopRetain = vi.fn(), desktopStop = vi.fn();
    const desktopFrame = vi.fn(async () => frame(1));
    const source = desktopVision({
      desktopFrame, desktopRetain, desktopStop, active: async () => undefined,
      watch: async () => undefined, sample: async () => undefined, clear() {},
    }, () => active, () => [-550, 0]);
    try {
      source.executing(true);
      vi.advanceTimersByTime(8000);
      expect(desktopRetain).not.toHaveBeenCalled();
      const picture = await source.sample();
      source.executing(true);
      vi.advanceTimersByTime(8000);
      expect(desktopRetain.mock.calls).toEqual([[4], [4], [4], [4]]);
      expect(picture?.current()).toBe(true);
      expect(desktopFrame).toHaveBeenCalledTimes(1);
      source.executing(false);
      vi.advanceTimersByTime(8000);
      expect(desktopRetain).toHaveBeenCalledTimes(4);
      source.executing(true);
      active = false;
      vi.advanceTimersByTime(8000);
      expect(desktopRetain).toHaveBeenCalledTimes(4);
      active = true;
      source.executing(true);
      source.reset();
      vi.advanceTimersByTime(8000);
      expect(desktopRetain).toHaveBeenCalledTimes(4);
      expect(desktopStop).toHaveBeenCalledOnce();
      expect(picture?.current()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      source.executing(false);
      vi.useRealTimers();
    }
  });

  it("takes the first main frame newer than the input even when its pixels are identical", async () => {
    let revision = 0;
    const read = vi.fn(async () => {
      const next = frame(++revision);
      // A recent composite timestamp cannot make the old main tile eligible.
      return { ...next, captureTime: next.captureTime + 50 };
    });
    const source = vision(read);
    const before = (await source.sample())!;
    const after = await source.next(new AbortController().signal, "receipt", undefined, false, undefined, 200);
    expect(after?.layout.displays[0].captureTime).toBe(300);
    expect(after?.image).toBe(before.image);
    expect(read).toHaveBeenCalledTimes(3);
    expect(after).not.toHaveProperty("effect");
  });

  it("does not reuse a pending voice frame across a panel focus handoff", async () => {
    const requested: Array<number | undefined> = [];
    let revision = 0;
    const source = vision(async (_id, _signal, _trace, _inspect, _title, afterMs) => {
      requested.push(afterMs);
      return frame(++revision);
    });
    const old = source.sample("voice");
    const handoff = source.next(new AbortController().signal, "keyboard", undefined, false, undefined, 100);
    expect((await old)?.layout.revision).toBe(1);
    expect((await handoff)?.layout.revision).toBe(2);
    expect(requested).toEqual([undefined, 100]);
    source.reset();
  });

  it("projects the visible focus to this picture only, including a negative display origin", async () => {
    let revision = 0;
    const source = vision(async (_id, _signal, _trace, inspect) => ({
      ...frame(++revision, inspect),
      keyboardFocus: {
        kind: "editor" as const,
        bounds: revision === 1 ? [-600, -100, 400, 80] as const : [100, 100, 100, 30] as const,
      },
    }));
    const full = await source.next(new AbortController().signal, "one", undefined, true);
    expect(full?.keyboardFocus).toEqual({ kind: "editor", rect: [100, 100, 299, 139] });
    expect(full?.editorBounds).toEqual([-600, -100, 400, 80]);
    const next = await source.sample();
    expect(next?.keyboardFocus).toBeUndefined();
    expect(next?.editorBounds).toBeUndefined();
  });

  it("binds optional title matches to one frame, query and inspection, without leaking into voice samples", async () => {
    let revision = 0;
    const names: (string | undefined)[] = [];
    const source = vision(async (_id, _signal, _trace, inspect, expectedTitle) => {
      names.push(expectedTitle);
      return { ...frame(++revision, inspect), titleCenters: expectedTitle === "Plan" ? [[.5, .5]] : [] };
    });
    const a = source.next(new AbortController().signal, "one", undefined, true, "Plan");
    const b = source.sample("two", true, "Planning");
    const voice = source.sample();
    const [first, second, ordinary] = await Promise.all([a, b, voice]);
    expect(first?.titleMatches).toEqual({ title: "Plan", centers: [{x: 200, y: 200}] });
    expect(second?.titleMatches).toEqual({ title: "Planning", centers: [] });
    expect(ordinary?.titleMatches).toBeUndefined();
    expect(names).toEqual(["Plan", "Planning", undefined]);
    source.reset();
    expect(first?.current()).toBe(false);
  });

  it("checks the validity of earlier geometry across different observation resolutions", async () => {
    let revision = 0;
    const source = vision(async (_id, _signal, _trace, inspect) => frame(++revision, inspect, revision === 3));
    const regular = (await source.sample())!;
    const detail = (await source.sample("detail", true))!;
    const changed = (await source.sample("changed", true))!;
    expect(regular.unchanged?.(detail, [[150, 150]])).toBe(false);
    expect(regular.unchanged?.(detail, [[150, 150]], { compareResolutions: true })).toBe(true);
    expect(regular.unchanged?.(changed, [[150, 150]], { compareResolutions: true })).toBe(false);
    expect(detail.unchanged?.(regular, [[75, 75]], { compareResolutions: true })).toBe(true);
  });

  it.each([false, true])("does not classify pixels on an input receipt (new pixels=%s)", async changed => {
    let revision = 0;
    const source = vision(async () => ({
      ...frame(++revision, false, revision > 1 && changed), inputRevision: 1, keysDown: false, buttonsDown: false,
      controlHints: [{ kind: "editor", bounds: [-600, -100, 550, 200] }],
    }));
    const first = (await source.sample())!;
    const fresh = (await source.next(new AbortController().signal, "click", undefined, false, undefined, 101))!;
    expect(fresh.layout.revision).toBe(2);
    expect(first).not.toHaveProperty("effect");
    expect(fresh).not.toHaveProperty("effect");
    // Preflight of a revision-bound target is still independent of the receipt.
    expect(first.unchanged?.(fresh, [[72, 72]])).toBe(!changed);
    expect(first.unchanged?.(fresh, [[162, 72]])).toBe(true);
    source.reset();
    expect(fresh.current()).toBe(false);
  });

  it("accepts the native fallback without identifying an ordinary frame as detail", async () => {
    const capture = vi.fn(async () => frame(2, false));
    const result = await vision(capture).next(new AbortController().signal, "fallback", undefined, true);
    expect(result?.current()).toBe(true);
    expect(result?.inspection).toBe(false);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("waits for the inspection without returning it to the ordinary voice sampler", async () => {
    let finish!: (value: DesktopFrame) => void;
    const waiting = new Promise<DesktopFrame>(resolve => { finish = resolve; });
    const capture = vi.fn(async (_id, _signal, _trace, inspect) => inspect ? waiting : frame(2));
    const source = vision(capture);
    const detail = source.sample("detail", true);
    const voice = source.sample("voice");
    expect(capture).toHaveBeenCalledTimes(1);

    finish(frame(1, true));
    expect((await detail)?.inspection).toBe(true);
    expect((await voice)?.inspection).toBe(false);
    expect(capture.mock.calls.map(call => call[3])).toEqual([true, false]);
  });
});
