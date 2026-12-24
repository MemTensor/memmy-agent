import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { CanvasBook, canvasAction, canvasRecordLimit, drawCommand, type CanvasPage } from "../src/main/side-dive/canvas.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { defaults } from "../src/main/side-dive/contract.js";

function page() {
  return new CanvasBook(false).create()!;
}
function box(target: CanvasPage, x: number, y: number, w: number, h: number, width?: number) {
  expect(target.apply(canvasAction.parse({
    op: "ink", kind: "box", points: [[x, y], [x + w, y + h]], width,
  }))).toBe(true);
}

describe("selection gap estimates for planning", () => {
  it("accounts for both outlines and independent page margins", () => {
    const p = page();
    expect(p.snapshot()).not.toHaveProperty("clearanceById");
    box(p, 310, 70, 120, 80);
    expect(p.snapshot().clearanceById).toEqual({ 1: 68 });
    box(p, 301, 180, 110, 140, 10);
    expect(p.snapshot().clearanceById).toEqual({ 1: 23, 2: 23 });
    box(p, 310, 320, 90, 80, 6);
    expect(p.snapshot().clearanceById?.[1]).toBe(23);
    expect(p.apply({ op: "undo" })).toBe(true);
    expect(p.snapshot().clearanceById).toEqual({ 1: 23, 2: 23 });
  });
  it("measures a diagonal neighbor on both axes and counts contact as zero", () => {
    const p = page();
    box(p, 160, 150, 50, 100, 4);
    box(p, 230, 290, 90, 60, 4);
    expect(p.snapshot().clearanceById).toEqual({ 1: 36, 2: 36 });
    box(p, 324, 290, 60, 80, 4);
    expect(p.snapshot().clearanceById).toEqual({ 1: 36, 2: 0, 3: 0 });
  });
  it("keeps overlapping detail separate from other obstacles without inventing a group", () => {
    const p = page();
    box(p, 115, 130, 150, 220, 6);
    box(p, 120, 135, 30, 60, 4);
    box(p, 308, 200, 30, 70, 6);
    const version = p.version, before = p.strokes;
    const snapshot = p.snapshot();
    expect(snapshot.clearanceById).toEqual({ 1: 37, 3: 37 });
    expect(p.version).toBe(version);
    expect(p.strokes).toBe(before);
    expect(snapshot.strokes.every(s => !("clearanceById" in s))).toBe(true);
    expect(p.view()).not.toHaveProperty("clearanceById");
  });
  it("reports zero clearance for crossing boxes and retains equal outer boundaries", () => {
    const p = page();
    box(p, 70, 175, 260, 70, 6);
    box(p, 70, 175, 260, 70, 6);
    expect(p.snapshot().clearanceById).toEqual({ 1: 67, 2: 67 });
    box(p, 200, 225, 220, 100, 6);
    expect(p.snapshot().clearanceById).toEqual({ 1: 0, 2: 0, 3: 0 });
  });
  it("withholds estimates if a layer was clipped or omitted", () => {
    const clipped = page();
    box(clipped, 310, 130, 130, 100);
    box(clipped, 106, 221, 43, 95);
    expect(clipped.apply({op: "scrub", points: [[301, 150], [320, 190]], width: 6})).toBe(true);
    expect(clipped.snapshot().strokes.map(s => s.id)).toEqual([2]);
    expect(clipped.snapshot()).not.toHaveProperty("clearanceById");
    const many = page();
    for (let i = 0; i < canvasRecordLimit; i++) box(many, 5*i, 70, 4, 5);
    expect(Object.keys(many.snapshot().clearanceById!)).toHaveLength(canvasRecordLimit);
    expect(many.snapshot().clearanceById?.[1]).toBe(0);
    box(many, 530, 75, 30, 40);
    expect(many.snapshot().earlierObjectsOmitted).toBe(true);
    expect(many.snapshot()).not.toHaveProperty("clearanceById");
  });
  it("sends advisory gaps but never changes a requested size or accepts an echoed hint", async () => {
    const p = page();
    box(p, 150, 160, 100, 110, 8);
    box(p, 278, 190, 100, 110, 4);
    const edit = { op: "ink", kind: "box", points: [[110, 116], [290, 314]], replace: 1 };
    expect(drawCommand.safeParse({ ...edit, clearanceById: { 1: 22 } }).success).toBe(false);
    const response = [edit, {op: "done", text: "已调整"}].map(v => JSON.stringify(v)).join("\n");
    const send = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)).messages;
      expect(JSON.parse(messages[1].content).drawing.clearanceById).toEqual({ 1: 22, 2: 22 });
      expect(messages[0].content).toContain("clearanceById");
      return Response.json({ choices: [{ message: { content: response } }] });
    });
    const signal = new AbortController().signal;
    const stream = drawPlan({
      instruction: "将左侧矩形扩展到和右侧重叠", page: p, signal,
      preferences: defaults, en: false, connect: employeeChat(send),
    });
    const other = p.strokes[1];
    await expect(renderDrawing(p, stream, signal, () => true, vi.fn(), vi.fn())).resolves.toBe("已调整");
    expect(send).toHaveBeenCalledOnce();
    expect(p.strokes[0].points).toEqual(edit.points);
    expect(p.strokes[1]).toBe(other);
    expect(p.apply({op: "undo"})).toBe(true);
    expect(p.strokes[0].points).toEqual([[150, 160], [250, 270]]);
  });
});
