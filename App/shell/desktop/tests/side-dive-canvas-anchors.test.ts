import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { canvasAction, CanvasPage, drawCommand } from "../src/main/side-dive/canvas.js";
import { bounds, selectionHandles, type Bounds } from "../src/main/side-dive/canvas-selection.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { defaults } from "../src/main/side-dive/contract.js";

const scale = { op: "scale" as const, ids: [1, 2], factor: 1.25 };
const original = { x: 300, y: 200, w: 120, h: 100 };

function add(page: CanvasPage, { x, y, w, h }: Bounds, kind: "oval" | "box" = "box") {
  expect(page.apply({
    op: "ink", kind, width: 4, fill: "#135E81",
    points: [[x + 2, y + 2], [x + w - 2, y + h - 2]],
  })).toBe(true);
}
function subject() {
  const page = new CanvasPage(1, "Sheet");
  add(page, original, "oval");
  page.apply({ op: "ink", kind: "line", width: 2, points: [[332, 236], [388, 244]] });
  return page;
}
function area(page: CanvasPage) {
  const stroke = page.strokes[0];
  return bounds(stroke.points, (stroke.width ?? 3) / 2);
}
const adjacent = {
  top: { x: 315, y: 144, w: 84, h: 60 },
  right: { x: 416, y: 219, w: 60, h: 64 },
  bottom: { x: 315, y: 296, w: 84, h: 60 },
  left: { x: 244, y: 219, w: 60, h: 64 },
};
const anchors = ["topLeft", "topRight", "bottomLeft", "bottomRight", "top", "right", "bottom", "left"] as const;

describe("resize a subject next to other layers", () => {
  it.each(anchors)("keeps the explicitly fixed %s handle and transforms every detail around it", (anchor) => {
    const p = subject();
    const index = anchors.indexOf(anchor);
    const { x, y } = selectionHandles(original)[index];
    expect(p.apply({ ...scale, anchor })).toBe(true);
    expect(selectionHandles(area(p))[index]).toMatchObject({ x, y });
    expect(area(p)).toMatchObject({ w: 150, h: 125 });
    expect(p.strokes[1].points).toEqual([[332, 236], [388, 244]].map(([a, b]) =>
      [x + (a - x) * 1.25, y + (b - y) * 1.25]));
    expect(p.strokes[1].width).toBe(2.5);
  });

  it.each([
    ["top", 285, 200],
    ["bottom", 285, 175],
    ["left", 300, 187.5],
    ["right", 270, 187.5],
  ] as const)("preserves a prior overlap on the %s without moving any neighbor", (side, x, y) => {
    const p = subject();
    add(p, adjacent[side]);
    const before = p.strokes;
    expect(p.apply(scale)).toBe(true);
    expect(area(p)).toEqual({ x, y, w: 150, h: 125 });
    expect(p.strokes[2]).toBe(before[2]);
    const after = p.strokes;
    expect(p.apply({ op: "undo" })).toBe(true);
    expect(p.strokes).toBe(before);
    expect(p.apply({ op: "redo" })).toBe(true);
    expect(p.strokes).toBe(after);
  });

  it("uses a corner for two touching edges and keeps unrelated nested detail and background intact", () => {
    const p = subject();
    add(p, { ...adjacent.top, y: 140 });
    add(p, { ...adjacent.right, x: 420 });
    add(p, { x: 324, y: 238, w: 21, h: 24 });
    add(p, { x: 120, y: 64, w: 600, h: 450 });
    const before = p.strokes;
    expect(p.apply({ ...scale, anchor: "auto" })).toBe(true);
    expect(area(p)).toEqual({ x: 270, y: 200, w: 150, h: 125 });
    p.strokes.slice(2).forEach((stroke, i) => expect(stroke).toBe(before[i + 2]));
    expect(p.strokes.map((s) => s.id)).toEqual(before.map((s) => s.id));
  });

  it("keeps the center when a gap is sufficient or the subject is getting smaller", () => {
    for (const [factor, gap] of [[1.25, 29], [0.75, -4]]) {
      const p = subject();
      add(p, { ...adjacent.left, x: 240 - gap });
      expect(p.apply({ ...scale, factor, anchor: "auto" })).toBe(true);
      const { x, y, w, h } = area(p);
      expect([x + w / 2, y + h / 2, w, h]).toEqual([360, 250, 120 * factor, 100 * factor]);
    }
  });

  it("requires permission to shift an otherwise separate subject and never substitutes a specified pivot", () => {
    const p = subject();
    add(p, { ...adjacent.left, x: 235 });
    const before = p.strokes;
    for (const anchor of [undefined, "center", "right"] as const) {
      expect(p.apply({ ...scale, anchor })).toBe(false);
      expect(p.strokes).toBe(before);
    }
    expect(p.apply({ ...scale, anchor: "auto" })).toBe(true);
    expect(area(p)).toEqual({ x: 300, y: 187.5, w: 150, h: 125 });
  });

  it("keeps the requested factor at the page edge without clipping", () => {
    const p = new CanvasPage(1, "Sheet");
    add(p, { ...original, x: 0 });
    expect(p.apply({ ...scale, ids: [1], anchor: "auto" })).toBe(true);
    expect(area(p)).toEqual({ x: 0, y: 187.5, w: 150, h: 125 });
  });

  it("can extend an existing shared edge without covering a wider neighbor", () => {
    const p = subject();
    add(p, { x: 86, y: 140, w: 508, h: 60 });
    const other = p.strokes[2];
    expect(p.apply(scale)).toBe(true);
    expect(area(p)).toEqual({ x: 285, y: 200, w: 150, h: 125 });
    expect(p.strokes[2]).toBe(other);
  });

  it("protects the original intersection when the neighbor is partially offset", () => {
    const p = subject();
    add(p, { x: 252, y: 145, w: 112, h: 58 });
    // Fixing just the top would still cover a new part of the left side.
    expect(p.apply({ ...scale, anchor: "top" })).toBe(false);
    expect(p.apply(scale)).toBe(true);
    expect(area(p)).toEqual({ x: 300, y: 200, w: 150, h: 125 });
  });

  it("retains every sample of a long stroke and honors the fixed edge with an implicit line width", () => {
    const p = new CanvasPage(1, "Sheet");
    const points: [number, number][] = Array.from({ length: 701 }, (_, i) => [310 + i % 91, 212 + i % 74]);
    p.apply({ op: "ink", kind: "path", points });
    add(p, { x: 322, y: 182, w: 51, h: 30 });
    const before = area(p);
    expect(p.apply({ ...scale, ids: [1] })).toBe(true);
    const fixedX = before.x + before.w / 2;
    expect(area(p).y).toBeGreaterThanOrEqual(before.y);
    expect(p.strokes[0].points).toHaveLength(points.length);
    for (const i of [0, 44, 400, 699, 700]) {
      const [x, y] = points[i];
      expect(p.strokes[0].points[i]).toEqual([
        fixedX + (x - fixedX) * scale.factor,
        before.y + (y - before.y) * scale.factor,
      ]);
    }
  });

  it("does not squeeze between opposing neighbors, silently move the selection, or create an undo record", () => {
    const p = subject();
    add(p, adjacent.left);
    add(p, adjacent.right);
    const before = p.strokes, version = p.version;
    expect(p.apply({ ...scale, anchor: "auto" })).toBe(false);
    expect(p.version).toBe(version);
    expect(p.strokes).toBe(before);
    expect(p.apply({ op: "undo" })).toBe(true);
    expect(p.strokes).toHaveLength(3);
  });

  it("keeps the option exclusive to the model shorthand and refuses unknown or malformed pivots", () => {
    for (const anchor of [...anchors, "center", "auto"]) {
      const action = { ...scale, anchor };
      expect(drawCommand.parse(action)).toEqual(action);
      expect(canvasAction.safeParse(action).success).toBe(false);
    }
    for (const anchor of ["up", "top-left", "constructor", null, [1, 0], 1, { x: 0, y: 0 }])
      expect(drawCommand.safeParse({ ...scale, anchor }).success).toBe(false);
  });

  it("applies one model operation and restores the entire selection in a single undo", async () => {
    const page = subject();
    add(page, adjacent.bottom);
    const before = page.strokes;
    const signal = new AbortController().signal;
    const send = vi.fn(async (_: unknown, init?: RequestInit) => {
      const { messages } = JSON.parse(String(init?.body));
      expect(messages[0].content).toContain('"anchor":"auto"');
      expect(JSON.parse(messages[1].content).drawing.strokes).toHaveLength(3);
      const content = [{ ...scale, anchor: "bottom" }, { op: "done", text: "完成" }]
        .map((s) => JSON.stringify(s)).join("\n");
      return Response.json({ choices: [{ message: { content } }] });
    });
    const flow = drawPlan({
      page, signal, instruction: "保留下边缘，稍微放大这组图案", en: false, preferences: defaults, connect: employeeChat(send),
    });
    await expect(renderDrawing(page, flow, signal, () => true, vi.fn(), vi.fn())).resolves.toBe("完成");
    expect(send).toHaveBeenCalledOnce();
    expect(area(page)).toEqual({ x: 285, y: 175, w: 150, h: 125 });
    expect(page.strokes[2]).toBe(before[2]);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toBe(before);
  });
});
