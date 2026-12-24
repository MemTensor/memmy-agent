import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { CanvasBook, drawCommand, type CanvasPicture } from "../src/main/side-dive/canvas.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { defaults } from "../src/main/side-dive/contract.js";

const current = "照着当前窗口里的图案，在画布上画一幅简笔画";
const picture: CanvasPicture = { image: "data:image/jpeg;base64,AQID", size: [800, 400] };
const instructions = [
  { op: "ink", kind: "line", color: "#224488", points: [[100, 100], [170, 150]] },
  { op: "done", text: "Done" },
].map((obj) => JSON.stringify(obj)).join("\n");

describe("the existing canvas protocol accepts a one-turn visual reference", () => {
  it("keeps reference pixels with the instruction, never in the page, and undoes the same ink group", async () => {
    const controller = new AbortController();
    const book = new CanvasBook(false), page = book.create()!;
    const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { messages } = JSON.parse(String(init?.body));
      expect(messages[0].content).toContain("read-only reference");
      expect(messages[1].content[0]).toEqual({ type: "image_url", image_url: { url: picture.image } });
      const payload = JSON.parse(messages[1].content[1].text);
      expect(payload.referencePixels).toEqual({ width: 800, height: 400 });
      expect(payload.instruction).toBe(current);
      expect(payload.drawing.strokes).toEqual([]);
      expect(JSON.stringify(payload)).not.toContain("base64");
      return Response.json({ choices: [{ message: { content: instructions } }] });
    });
    const stream = drawPlan({
      instruction: current, page, picture, signal: controller.signal, preferences: defaults, en: false, connect: employeeChat(send),
    });
    await expect(renderDrawing(page, stream, controller.signal, () => true, vi.fn(), vi.fn())).resolves.toBe("Done");
    expect(send).toHaveBeenCalledOnce();
    expect(page.strokes).toHaveLength(1);
    expect(JSON.stringify(book.view(page))).not.toContain("base64");
    expect(JSON.stringify(page.snapshot())).not.toContain("base64");
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toHaveLength(0);
    for (const op of ["open", "save", "observe", "click", "paste", "reference"])
      expect(drawCommand.safeParse({ op, image: picture.image }).success).toBe(false);
  });
});
