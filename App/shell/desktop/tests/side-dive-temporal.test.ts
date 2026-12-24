import { afterEach, describe, expect, it, vi } from "vitest";
import { type Frame, type View } from "../src/main/side-dive/contract.js";
import { coversInterval, laterPicture, earlierPictures, sampleMotion } from "../src/main/side-dive/temporal.js";

const next = (ms: number): Frame => ({
  window: 333, pid: 22, generation: 2, rect: [112, 40, 500, 270],
  pictureSize: [750, 405], revision: ms + 1,
  time: (ms + 5) / 1000, capturedAt: ms / 1000,
  captureTime: 44000 + ms, jpeg: "YWJj",
});
const view: View = {
  app: "Demo", window: 333, pid: 22, rect: [112, 40, 500, 270], frame: next(1670), observation: "obs",
  text: "Title", pictureSize: [750, 405], elements: {}, imageSize: [500, 270],
  image: "data:image/jpeg;base64,LzQ=",
};

afterEach(() => vi.useRealTimers());
describe("motion comparisons in the same live window", () => {
  it("takes a bounded sample and skips captures before submission or from another generation", async () => {
    vi.useFakeTimers();
    const sample = vi.fn().mockResolvedValueOnce(next(1100)).mockResolvedValueOnce(next(1380));
    const pending = sampleMotion({ sample }, next(1100), 1.12, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(480);
    const got = await pending;
    expect(got).toHaveLength(1);
    expect(earlierPictures(got, view, true)).toEqual([{ beforeMs: 290, image: "data:image/jpeg;base64,YWJj" }]);
    expect(earlierPictures(got, view, false)).toEqual([]);
    for (const f of [{ generation: 7 }, { window: 11 }, { pid: 3 }, { retiredCaptureTime: 45381 },
                     { captureTime: 45380 }, { revision: 1 }]) {
      expect(earlierPictures(got, { ...view, frame: { ...view.frame!, ...f } }, true)).toEqual([]);
    }
    expect(earlierPictures(got, { ...view, pictureSize: [900, 486] }, true)).toEqual([]);
    expect(earlierPictures(got, { ...view, frame:next(5500) }, true)).toEqual([]);
  });
  it("never reuses a still buffer or blocks a stop", async () => {
    vi.useFakeTimers();
    const sample = vi.fn().mockResolvedValue(next(1100));
    const pending = sampleMotion({ sample }, next(1100), 1, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(480);
    expect(await pending).toHaveLength(1);
    const controller = new AbortController();
    const stop = sampleMotion({ sample }, next(1100), 1, controller.signal);
    await vi.advanceTimersByTimeAsync(20);
    controller.abort();
    await expect(stop).rejects.toMatchObject({ name: "AbortError" });
    expect(sample).toHaveBeenCalledTimes(3);
  });
  it("checks the age of the first valid sample with the same tolerance as a later live image", () => {
    const image = "data:image/jpeg;base64,AAAA";
    expect(coversInterval([], 1000)).toBe(false);
    for (const age of [949, 1901, NaN, Infinity]) expect(coversInterval([{ image, beforeMs: age }], 1000)).toBe(false);
    for (const age of [950, 1010, 1900]) expect(coversInterval([{ image, beforeMs: age }], 1000)).toBe(true);
  });
});

describe("observation intervals", () => {
  it("gets a new picture from the retained window at the requested time",async () => {
    vi.useFakeTimers();
    const sample = vi.fn(async () => next(4000));
    const provider = laterPicture({ sample }, next(1000), 3000, () => true);
    expect(provider.remainingMs?.()).toBeCloseTo(2995);
    const promise = provider(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2900);
    expect(provider.remainingMs?.()).toBeCloseTo(95);
    expect(sample).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toEqual({ afterMs: 3000, image: "data:image/jpeg;base64,YWJj" });
  });
  it.each([{generation:5},{pid:1},{pictureSize:[900,405]},{retiredCaptureTime:45000},{window:980}])(
    "refuses a changed or retired source %o", async mismatch => {
      const provider = laterPicture({ sample: async () => ({ ...next(4000), ...mismatch }) as Frame },
        next(1000), 3000, () => true, vi.fn().mockReturnValueOnce(0).mockReturnValue(3100));
      await expect(provider(new AbortController().signal)).resolves.toBeUndefined();
    },
  );
  it("never samples after cancellation or loss of the current employee",async () => {
    const sample = vi.fn(async () => next(4000));
    const c = new AbortController();
    const promise = laterPicture({ sample }, next(1000), 3000, () => true)(c.signal);
    c.abort();
    await expect(promise).rejects.toThrow();
    await expect(laterPicture({ sample }, next(1000), 3000, () => false)(new AbortController().signal)).resolves.toBeUndefined();
    expect(sample).not.toHaveBeenCalled();
  });
});
