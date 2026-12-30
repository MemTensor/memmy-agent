import { describe, expect, it, vi } from "vitest";
import { placeReply, replyLimits } from "../src/main/side-dive/reply-placement.js";
import { progressPosition, replyPicture } from "../src/main/side-dive/reply-picture.js";
import { recallRequest, RealtimeMemory } from "../src/main/side-dive/realtime-memory.js";
import type { DesktopPictureLayout } from "../src/main/side-dive/desktop-picture.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";

const layout: DesktopPictureLayout = { topology: 3, generation: 5, revision: 1, captureTime: 20, activeDisplayID: 7,
  size: [1500, 920], displays: [
    { displayID: 7, bounds: [0, 0, 1600, 900], imageRect: [700, 470, 800, 450], role: "screen", available: true },
    { displayID: 9, bounds: [-1000, -800, 1000, 800], imageRect: [0, 0, 625, 400], role: "screen", available: true },
    { displayID: 2, bounds: [1600, 0, 960, 600], imageRect: [1000, 0, 120, 90], role: "thumbnail", available: true },
    { displayID: 3, bounds: [0, -900, 1600, 900], imageRect: [800, 100, 160, 90], role: "screen", available: false },
  ] };
const frame: DesktopObservation = { image: "", layout, current: () => true, currentLayout: () => layout };

describe("progress hints", () => {
  it("uses actual picture dimensions and converts from each tile to DIP once", () => {
    expect(replyPicture(layout)).toEqual({ width: 1500, height: 920, cardWidth: 177, cardHeight: 44 });
    expect(progressPosition(frame, [125, 100])).toEqual({ display: 9, anchor: [-800, -600] });
    expect(progressPosition(frame, [800, 570])).toEqual({ display: 7, anchor: [200, 200] });
    expect(progressPosition(frame, [700, 470])).toEqual({ display: 7, anchor: [0, 0] });
    expect(progressPosition({ ...frame, currentLayout: () => undefined }, [800, 570])).toBeUndefined();
    expect(progressPosition({ ...frame, currentLayout: () => { throw Error("detached"); } }, [800, 570])).toBeUndefined();
    expect(progressPosition({ ...frame, currentLayout: () => ({ ...layout, captureTime: 19 }) }, [800, 570])).toBeUndefined();
    expect(progressPosition({ ...frame, currentLayout: () => ({ ...layout, generation: 6 }) }, [800, 570])).toBeUndefined();
  });

  it.each([undefined, null, "", "x,y", [-5, 10], {}, "1.3,2", "-1,0", "1,2,3", "111111111111,3", "625,20",
    "1120,0", "1000,0", "800,100", "1500,919", "1499,920"].map(value => [value]))(
    "ignores unusable hints without losing progress or the lookup (%j)", async value => {
      const request = recallRequest({ query: "青山", progress: "正在查找", progressAnchor: value })!;
      const pos = progressPosition(frame, request.progressAnchor);
      expect(pos).toBeUndefined();
      const life = new AbortController().signal, feedback = vi.fn(), recall = vi.fn(async () => []);
      const memory = new RealtimeMemory({ lifetime: life, feedback, recall }, life);
      await memory.lookup(request.query, async () => {}, "call", request, pos);
      expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup", progress: "正在查找" }));
      expect(recall).toHaveBeenCalledOnce();
    },
  );
  it("accepts only the new optional key and keeps the query checks", () => {
    const args = { query: "青山", progress: "查找", progressAnchor: " 820, 360 " };
    expect(recallRequest(args)?.progressAnchor).toEqual([820, 360]);
    expect(recallRequest({ ...args, query: " " })).toBeUndefined();
    expect(recallRequest({ ...args, extra: 1 })).toBeUndefined();
    expect(recallRequest({ ...args, mode: "all" })).toBeUndefined();
    expect(recallRequest({ ...args, progress: "" })?.progressAnchor).toBeUndefined();
  });
});

describe("one work area per visible card", () => {
  const area = { x: 20, y: 25, width: 1180, height: 705 };
  const panel = { x: 480, y: 25, width: 240, height: 75 };
  it("tries right then left then below, allowing the final measured width", () => {
    expect(placeReply({ area, panel }, 354, 88)).toEqual({ x: 732, y: 37 });
    expect(placeReply({ area, panel: { ...panel, x: 900 } }, 354, 88)).toEqual({ x: 534, y: 37 });
    const compact = { area: { ...area, width: 740 }, panel: { ...panel, x: 270 } };
    expect(placeReply(compact, 354, 88)).toEqual({ x: 213, y: 112 });
    expect(placeReply(compact, 136, 64)).toEqual({ x: 522, y: 37 });
  });
  it("chooses the nearest clear location and keeps that correction through later updates", () => {
    const zone = { area, panel, anchor: { x: 700, y: 48 } };
    const pos = placeReply(zone, 200, 88);
    expect(pos).toEqual({ x: 732, y: 48 });
    expect(placeReply({ area, panel, anchor: { x: 46, y: 174 } }, 354, 184, pos)).toEqual(pos);
    const lower = placeReply(zone, 200, 112, { x: 822, y: 630 });
    expect(lower).toEqual({ x: 822, y: 606 });
    expect(placeReply(zone, 136, 64, lower)).toEqual(lower);
  });
  it("moves out of the active editor by the shortest clear translation and stays there", () => {
    const locked = { x: 752, y: 48 };
    const zone = { area, panel, editor: { x: 700, y: 45, width: 260, height: 125 } };
    const moved = placeReply(zone, 200, 88, locked);
    expect(moved).toEqual({ x: 752, y: 182 });
    expect(placeReply(zone, 200, 88, moved)).toEqual(moved);
    expect(placeReply({ area, panel }, 136, 64, moved)).toEqual(moved);
    expect(placeReply(zone, 200, 88, { x: 90, y: 48 })).toEqual({ x: 90, y: 48 });
  });
  it("protects the first lines of a full-screen editor without leaving the work area", () => {
    const zone = { area, panel, editor: area };
    const moved = placeReply(zone, 354, 148, { x: 520, y: 112 });
    expect(moved.x).toBe(520);
    expect(moved.y).toBeGreaterThan(160);
    expect(moved.y + 148).toBeLessThan(730);
    expect(placeReply(zone, 354, 590, { x: 520, y: 112 })).toEqual({ x: 520, y: 112 });
  });
  it("fits negative origins, vertical arrangements, menu bars and docks on any edge", () => {
    for (const x of [-1440, 0, 1200]) for (const y of [-800, 0, 85]) for (const dock of ["left", "right", "bottom"]) {
      const area = { x: x + (dock === "left" ? 70 : 0), y: y + 25, width: dock === "bottom" ? 1200 : 1130,
        height: dock === "bottom" ? 385 : 455 };
      const zone = { area, anchor: { x: x + 1199, y: y + 479 } };
      const { width, height } = replyLimits(zone);
      const r = placeReply(zone, width, height);
      expect(r.x).toBeGreaterThanOrEqual(area.x);
      expect(r.y).toBeGreaterThanOrEqual(area.y);
      expect(r.x + width).toBeLessThanOrEqual(area.x + area.width);
      expect(r.y + height).toBeLessThanOrEqual(area.y + area.height);
    }
  });
});
