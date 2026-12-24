import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import { displayMessages } from "../src/main/side-dive/display-command.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";
import { samplePixels, ScreenChanges } from "../src/main/side-dive/screen-changes.js";

function frame(i: number, at: number, extra: Partial<DesktopObservation> = {}): DesktopObservation {
  const layout: DesktopObservation["layout"] = {
    generation: 1, activeDisplayID: 7, topology: 3, revision: at, captureTime: at, size: [800, 600],
    displays: [{ role: "main", displayID: 7, bounds: [0, 0, 800, 600], imageRect: [0, 0, 800, 600],
      captureTime: at, available: true }],
  };
  return {
    image: "full-" + i, layout, current: () => true, currentLayout: () => layout,
    boundary: { inputRevision: 2, keysDown: false, buttonsDown: false },
    smallPicture: () => ({ pixels: new Uint8Array(6000).fill(i), preview: () => "small-" + i }),
    ...extra,
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function fixture(next: (i: number) => DesktopObservation | Promise<DesktopObservation | undefined>) {
  const changes = new ScreenChanges();
  const controller = new AbortController();
  let n = 0;
  const during = vi.fn(async () => next(++n));
  changes.begin(frame(0, 10, { sampleDuringDecision: during }));
  changes.watch(controller.signal, true);
  return { changes, controller, during };
}

describe("short-lived observations between desktop decisions", () => {
  it("samples RGB, not alpha, and ignores invalid buffer sizes", () => {
    expect([...samplePixels(Buffer.from([4, 5, 6, 255, 7, 8, 9, 0]), 2, 1)!]).toEqual([4, 5, 6, 7, 8, 9]);
    expect(samplePixels(Buffer.alloc(7), 2, 1)).toBeUndefined();
    expect(samplePixels(Buffer.alloc(0), 0, 1)).toBeUndefined();
  });

  it("keeps a transient state, not a control, after a return to the starting scene", async () => {
    const { changes } = fixture(n => frame(n === 1 ? 120 : 0, 10 + n * 210));
    await vi.advanceTimersByTimeAsync(560);
    const latest = frame(0, 550);
    expect(changes.take(latest)).toEqual([{ image: "small-120", beforeMs: 330 }]);
    expect(changes.take(latest)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 18, 140])("skips static views, small JPEG noise, and final refreshes (%d)", async i => {
    const { changes } = fixture(n => frame(i, n * 100));
    await vi.advanceTimersByTimeAsync(1150);
    expect(changes.take(frame(i, 1330))).toBeUndefined();
  });

  it("does not attach an image for a local blink", async () => {
    const pixels = new Uint8Array(6000);
    pixels.fill(255, 0, 12);
    const preview = vi.fn(() => "blink");
    const { changes } = fixture(n => frame(0, n * 100, { smallPicture: () => ({ pixels, preview }) }));
    await vi.advanceTimersByTimeAsync(2200);
    expect(changes.take(frame(0, 3100))).toBeUndefined();
    expect(preview).not.toHaveBeenCalled();
  });

  it("bounds local capture and image count, maintaining time order", async () => {
    const { changes, during } = fixture(n => frame(n % 2 ? 90 : 190, n * 220));
    await vi.advanceTimersByTimeAsync(75000);
    expect(during).toHaveBeenCalledTimes(12);
    const views = changes.take(frame(0, 3300))!;
    expect(views).toHaveLength(5);
    expect(views[0].beforeMs).toBe(3080);
    expect(views.at(-1)!.beforeMs).toBe(660);
    expect(views.every((v, i) => !i || v.beforeMs < views[i-1].beforeMs)).toBe(true);
  });

  it("shares the same observation with a later reviewer for a bounded number of decisions", async () => {
    const { changes, during } = fixture(n => frame(190, n * 220));
    await vi.advanceTimersByTimeAsync(250);
    for (let i = 1; i <= 5; i++) {
      const current = frame(0, i * 770, { sampleDuringDecision: during });
      expect(changes.take(current)).toEqual(i === 5 ? undefined : [{ image: "small-190", beforeMs: i * 770 - 220 }]);
      changes.begin(current);
    }
  });

  it("cannot carry a completed interval through a manual input", async () => {
    const { changes, during } = fixture(n => frame(190, n * 220));
    await vi.advanceTimersByTimeAsync(250);
    const view = frame(50, 700, { sampleDuringDecision: during });
    expect(changes.take(view)).toHaveLength(1);
    changes.begin(view);
    const current = frame(50, 900);
    current.boundary!.inputRevision = 4;
    expect(changes.take(current)).toBeUndefined();
  });

  it("accepts the same visibility filter when the host app is also on screen", async () => {
    const changes = new ScreenChanges();
    const controller = new AbortController();
    const visible = { hostWindowIncluded: true };
    changes.begin(frame(0, 40, { ...visible, sampleDuringDecision: async () => frame(99, 245, visible) }));
    changes.watch(controller.signal);
    await vi.advanceTimersByTimeAsync(340);
    expect(changes.take(frame(255, 520, visible))).toEqual([{ image: "small-99", beforeMs: 275 }]);
  });

  it.each(["generation", "user", "desktop", "key", "overlay", "old", "closed", "detail"])(
    "discards all frames across %s boundaries", async (kind) => {
      const { changes } = fixture(n => frame(160, n * 220));
      await vi.advanceTimersByTimeAsync(300);
      const latest = frame(70, kind === "old" ? 180 : 390);
      if (kind === "generation") latest.layout = { ...latest.layout, generation: 2 };
      if (kind === "desktop") latest.layout = { ...latest.layout, topology: 4 };
      if (kind === "user") latest.boundary!.inputRevision = 8;
      if (kind === "key") latest.boundary!.keysDown = true;
      if (kind === "closed") latest.current = () => false;
      if (kind === "overlay") latest.hostWindowIncluded = true;
      if (kind === "detail") latest.inspection = true;
      expect(changes.take(latest)).toBeUndefined();
      expect(changes.take(frame(70, 400))).toBeUndefined();
    });

  it("never schedules or stores a late result after an abort", async () => {
    const read = Promise.withResolvers<DesktopObservation>();
    const { changes, controller, during } = fixture(() => read.promise);
    await vi.advanceTimersByTimeAsync(400);
    controller.abort();
    read.resolve(frame(155, 250));
    await vi.advanceTimersByTimeAsync(2000);
    expect(during).toHaveBeenCalledOnce();
    expect(changes.take(frame(70, 3000))).toBeUndefined();
  });

  it("keeps a slow sampling error independent from input", async () => {
    const { changes } = fixture(async () => { throw Error("gone"); });
    await vi.advanceTimersByTimeAsync(500);
    expect(changes.take(frame(50, 580))).toBeUndefined();
  });

  it("labels intermediate images, keeps the final full image last, and isolates recall and live tools", () => {
    const request: Request = {
      desktop: frame(70, 800), instruction: "Tell me what changed", preferences: defaults, en: true,
      guideOnly: false, conversation: [], fromVoice: false,
      screenChanges: [{ image: "first", beforeMs: 580 }, { image: "second", beforeMs: 210 }],
    };
    const pack = (r: Request, realtime = false) => {
      const messages = displayMessages(r, "", false, undefined, realtime);
      const [body, ...images] = messages[1].content as { text: string; image_url: { url: string } }[];
      return { payload: JSON.parse(body.text), images: images.map(v => v.image_url.url) };
    };
    expect(pack(request)).toMatchObject({ images: ["first", "second", "full-70"], payload: {
      changesBeforeMs: [580, 210], imageOrder: [{ beforeMs: 580 }, { beforeMs: 210 }, { current: true }],
    } });
    expect(pack(request, true).images).toEqual(["full-70"]);
    expect(pack({ ...request, displayRecall: [] }).images).toEqual([]);
  });
});
