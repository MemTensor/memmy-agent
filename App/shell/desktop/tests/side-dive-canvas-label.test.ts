import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { CanvasBook, canvasAction, drawCommand } from "../src/main/side-dive/canvas.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { defaults } from "../src/main/side-dive/contract.js";

const shape = { op: "ink", kind: "box", points: [[60, 40], [160, 130]], fill: "#112233", size: 14 };
describe("optional model captions", () => {
  it.each(["box", "oval", "line", "arrow", "path"])("omits a blank caption on %s", (kind) => {
    const input = { ...shape, kind, text: " \u3000" };
    expect(drawCommand.parse(input)).toEqual({ ...shape, kind });
    expect(input.text).toBe(" \u3000");
    expect(drawCommand.parse({ ...input, text: "" })).not.toHaveProperty("text");
    expect(drawCommand.parse({ ...input, text: "  A  " })).toHaveProperty("text", "A");
    expect(canvasAction.safeParse(input).success).toBe(false);
  });
  it.each([
    { ...shape, text: " ", kind: "text", points: [[60, 40]] },
    { ...shape, text: " ", fill: "transparent" },
    { ...shape, text: " ", width: 0 },
    { ...shape, text: " ", size: 9 },
    { ...shape, text: " ", points: [[60, 40], [1001, 130]] },
    { ...shape, text: " ", unrelated: 1 },
    { ...shape, text: " ", kind: "unknown" },
    { ...shape, text: null },
    { ...shape, text: 42 },
    { ...shape, text: " ".repeat(301) },
    { op: "erase", id: 1, text: "" },
    { op: "paper", color: "#ffffff", text: "" },
    { op: "done", text: " " },
  ])("retains independent validation for %#", (value) => {
    expect(drawCommand.safeParse(value).success).toBe(false);
  });
  it("can replace an earlier composition after model erase without a retry or a lost undo step", async () => {
    const page = new CanvasBook(false).create()!;
    page.apply({ op: "ink", kind: "line", points: [[10, 20], [100, 80]] });
    const previous = page.strokes;
    const records = [
      { op: "erase", id: previous[0].id },
      { ...shape, kind: "oval", text: " ", size: 10 },
      { ...shape, text: "终点" },
      { op: "done", text: "完成" },
    ];
    const send = vi.fn(async () => Response.json({
      choices: [{ message: { content: records.map((r) => JSON.stringify(r)).join("\n") } }],
    }));
    const signal = new AbortController().signal;
    const stream = drawPlan({ page, signal, instruction: "调整构图", preferences: defaults, en: false,
      connect: employeeChat(send) });
    await expect(renderDrawing(page, stream, signal, () => true, vi.fn(), vi.fn())).resolves.toBe("完成");
    expect(send).toHaveBeenCalledOnce();
    expect(page.strokes.map((s) => s.kind)).toEqual(["oval", "box"]);
    expect(page.strokes[0]).not.toHaveProperty("text");
    expect(page.strokes[1].text).toBe("终点");
    page.apply({ op: "undo" });
    expect(page.strokes).toEqual(previous);
  });
});
