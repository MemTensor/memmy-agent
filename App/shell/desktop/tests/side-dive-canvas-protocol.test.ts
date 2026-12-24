import { describe, expect, it } from "vitest";
import { CanvasBook, drawCommand } from "../src/main/side-dive/canvas.js";
import { applyDrawing, projectDrawing } from "../src/main/side-dive/canvas-projection.js";
import type { DesktopPictureLayout } from "../src/main/side-dive/desktop-picture.js";
import type { Mark } from "../src/main/side-dive/contract.js";
import {
  canvasFrame,
  canvasListResult,
  parseCanvasCommand,
  type CanvasStep,
} from "../src/main/side-dive/canvas-protocol.js";
import { type View } from "../src/main/side-dive/contract.js";

const view: View = {
  observation: "observation",
  app: "Example",
  window: 17,
  pid: 18,
  rect: [-1400, 40, 1200, 800],
  imageSize: [1200, 800],
  pictureSize: [2400, 1600],
  elements: {},
  text: "",
};
const wire = {
  type: "computer.canvas",
  canvas_id: "proof",
  title: "Private label",
  origin: [100, 80],
  size: [1600, 1200],
};
const list = { op: "canvasList" } as const;
const open = { ...parseCanvasCommand(wire), op: "canvas" } as Extract<CanvasStep, { op: "canvas" }>;
describe("computer.canvas protocol", () => {

  it("separates list, window placement, and actual ink", () => {
    expect(parseCanvasCommand({ type: "computer.canvas.list" })).toEqual(list);
    expect(parseCanvasCommand(wire)).toEqual({
      op: "canvas",
      canvas_id: "proof",
      title: "Private label",
      origin: [100, 80],
      size: [1600, 1200],
    });
    expect(drawCommand.safeParse(wire).success).toBe(false);
    expect(() => parseCanvasCommand({ type: "computer.canvas.list", title: "other" })).toThrow();
    expect(() => parseCanvasCommand({ ...wire, op: "canvasList" })).toThrow();
  });
  it.each([
    { canvas_id: "" },
    { canvas_id: "a b" },
    { canvas_id: "x\ty" },
    { title: "x\ny" },
    { title: "x\ry" },
    { origin: [1] },
    { origin: "1,2" },
    { origin: [-1, 0] },
    { origin: [1.1, 0] },
    { size: [10, 0] },
    { size: [100, 10, 30] },
    { size: [10, 32769] },
    { app: "outside" },
  ])("rejects invalid fields %j", (patch) =>
    expect(() => parseCanvasCommand({ ...wire, ...patch })).toThrow(),
  );
  it("places a rectangle on the observed screen in picture pixels, rejecting missing or invalid geometry", () => {
    expect(canvasFrame(open, view)).toEqual({ x: -1350, y: 80, width: 800, height: 600 });
    expect(canvasFrame(open, { ...view, pictureSize: undefined })).toBeUndefined();
    expect(canvasFrame(open, { ...view, rect: [0, NaN, 400, 300] })).toBeUndefined();
    expect(canvasFrame(open, undefined)).toBeUndefined();
    expect(canvasFrame({ ...open, origin: [800, 400] }, view)).toEqual({
      x: -1000,
      y: 240,
      width: 800,
      height: 600,
    });
    expect(canvasFrame({ ...open, origin: [801, 400] }, view)).toBeUndefined();
  });
  it("fits a native canvas to its source display, never padding, unavailable tiles or thumbnails", () => {
    const layout: DesktopPictureLayout = {
      generation: 1, revision: 1, captureTime: 1, activeDisplayID: 2, size: [1800, 700],
      displays: [
        { displayID: 1, bounds: [-1440, 40, 1440, 900], imageRect: [40, 50, 960, 600], role: "screen", available: true },
        { displayID: 2, bounds: [0, 0, 800, 600], imageRect: [1000, 0, 800, 600], role: "main", available: true },
      ],
    };
    expect(canvasFrame(open, layout)).toEqual({ x: -1440, y: 40, width: 1440, height: 900 });
    expect(canvasFrame({ ...open, size: [400, 200] }, layout)).toEqual({ x: -1350, y: 85, width: 600, height: 300 });
    expect(canvasFrame({ ...open, origin: [1, 1] }, layout)).toBeUndefined();
    expect(canvasFrame(open, { ...layout, displays: [{ ...layout.displays[0], role: "thumbnail" }] })).toBeUndefined();
    expect(canvasFrame(open, { ...layout, displays: [{ ...layout.displays[0], available: false }] })).toBeUndefined();
  });
  it("clips a native rectangle at a fractional paper edge without adopting an outside mark", () => {
    const wall: Mark = { kind: "rect", label: "", rect: [250, 300, 300, 201], points: [[250, 300], [550, 501]],
      fill: "#0088ff", speed: "fast", window: 0, drawingId: "wall" };
    const paper: [number, number, number, number] = [90, 50, 720, 450];
    const frame: [number, number, number, number] = [0, 0, 900, 560];
    expect(projectDrawing(wall, paper, frame)?.points[1][1]).toBe(625);
    expect(projectDrawing({ ...wall, points: [[250, 300], [550, 630]] }, paper, frame)).toBeUndefined();
    expect(projectDrawing({ ...wall, rect: [250, 510, 300, 20], points: [[250, 510], [550, 530]] },
      paper, frame)).toBeUndefined();
  });
  it("keeps the native drawing identity on replacement, but not on a pasted copy or a planner snapshot", () => {
    const book = new CanvasBook(true), page = book.create("example")!;
    const mark: Mark = { kind: "rect", label: "", rect: [-600, 100, 80, 40], points: [[-600, 100], [-520, 140]],
      fill: "#0088ff", speed: "fast", window: 0, drawingId: "left" };
    const shape = projectDrawing(mark, [-680, 60, 800, 500])!;
    expect(shape).toMatchObject({ kind: "box", width: 0, points: [[100, 50], [200, 100]] });
    expect(projectDrawing(mark, [-590, 60, 800, 500])).toBeUndefined();
    const group = Symbol();
    expect(applyDrawing(page, shape, group)).toBe(true);
    expect(applyDrawing(page, { ...shape, fill: "#ff383c" }, group)).toBe(true);
    expect(page.strokes).toMatchObject([{ id: 1, fill: "#ff383c" }]);
    expect(page.snapshot().strokes[0]).not.toHaveProperty("nativeId");
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toHaveLength(0);
    expect(page.apply({ op: "redo" })).toBe(true);
    expect(book.edit(page, { op: "copy", id: 1 })).toBe(true);
    expect(book.edit(page, { op: "paste" })).toBe(true);
    expect(page.strokes.map(s => s.nativeId)).toEqual(["left", undefined]);
  });
  it("returns only ID and status, sorted, and refuses a partial list over 32 entries", () => {
    const entries = Array.from({ length: 32 }, (_, n) => ({
      canvasId: String(32 - n),
      open: n > 0,
      title: "private",
    }));
    const response = canvasListResult(entries);
    expect(response.canvases).toHaveLength(32);
    expect(response.canvases?.[0]).toEqual({ canvas_id: "1", status: "open" });
    expect(response.canvases).toContainEqual({ canvas_id: "32", status: "closed" });
    expect(canvasListResult([...entries, { canvasId: "more", open: false }])).toEqual({
      code: "too_many_canvases",
    });
  });
});
