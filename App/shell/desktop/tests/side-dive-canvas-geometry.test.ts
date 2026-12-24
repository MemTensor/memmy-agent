import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { canvasAction, CanvasPage, drawCommand } from "../src/main/side-dive/canvas.js";
import { defaults } from "../src/main/side-dive/contract.js";

const ends = { x1: 620, y1: 492.5, x2: 135, y2: 220 };
const points = [[620, 492.5], [135, 220]];
const box = { op: "ink", kind: "box", ...ends, fill: "#3058b2", width: 1.5 };
const circle = { op: "circle", radius: 37, center: [735, 250], color: "#ae4f42" };
const done = { op: "done", text: "完成" };

function draw(page: CanvasPage, ...records: unknown[]) {
  const signal = new AbortController().signal;
  const content = records.map((r) => typeof r === "string" ? r : JSON.stringify(r)).join("\n");
  const send = vi.fn(async (_url: unknown, _init?: RequestInit) =>
    Response.json({ choices: [{ message: { content } }] }),
  );
  const plan = drawPlan({
    page, signal, preferences: defaults, en: false, instruction: "编辑图形",
    connect: employeeChat(send),
  });
  return { send, result: renderDrawing(page, plan, signal, () => true, vi.fn(), vi.fn()) };
}

describe("local model geometry", () => {
  it("passes different drawing instructions intact under the same tool contract", async () => {
    const instructions = ["只画一条线", "标题放在边界上，让十个图形完全重叠"];
    const prompts: string[] = [];
    for (const instruction of instructions) {
      const page = new CanvasPage(1, "Sheet");
      const signal = new AbortController().signal;
      const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const { messages } = JSON.parse(String(init?.body));
        expect(JSON.parse(messages[1].content).instruction).toBe(instruction);
        prompts.push(messages[0].content);
        return Response.json({ choices: [{ message: { content: JSON.stringify(done) } }] });
      });
      const plan = drawPlan({ page, signal, preferences: defaults, en: false, instruction, connect: employeeChat(send) });
      await renderDrawing(page, plan, signal, () => true, vi.fn(), vi.fn());
      expect(send).toHaveBeenCalledOnce();
    }
    expect(prompts[0]).toEqual(prompts[1]);
    for (const kind of ["box", "oval", "line", "arrow", "circle", "text", "path"])
      expect(prompts[0]).toContain(kind);
    expect(prompts[0]).not.toMatch(/3-7 strokes|36\.\.964|unrequested headings|Next steps/u);
  });

  it.each(["box", "oval", "line", "arrow"])("keeps explicit %s endpoints in order", (kind) => {
    const canonical = { op: "ink", kind, points, fill: box.fill, width: box.width };
    const input = { ...box, kind };
    expect(drawCommand.parse(input)).toEqual(canonical);
    expect(canvasAction.safeParse(input).success).toBe(false);
    expect(input).toEqual({ ...box, kind });
  });

  it.each(["box", "oval", "line", "arrow", "path"])("resolves only one %s discriminator", (op) => {
    const record = { op, points, replace: 2 };
    expect(drawCommand.parse(record)).toEqual({ op: "ink", kind: op, points, replace: 2 });
    expect(canvasAction.safeParse(record).success).toBe(false);
    expect(drawCommand.safeParse({ ...record, kind: op }).success).toBe(false);
  });

  it.each([
    { ...box, y1: undefined }, { ...box, x2: -1 }, { ...box, y1: 626 }, { ...box, y1: "324" },
    { ...box, x1: null }, { ...box, points }, { ...box, id: 1 }, { ...box, radius: 2 },
    { ...box, kind: "path" }, { ...box, kind: "circle" }, { ...box, kind: "text" },
    { ...box, type: "computer.box" }, { ...circle, op: "computer.circle" },
    { ...circle, kind: "line" }, { ...circle, id: 1 }, { ...circle, radius: 37.1 },
    { ...circle, center: [10, 20] }, { ...circle, points }, { ...circle, args: {} },
    { op: "oval", bbox: [10, 25, 40, 75] }, { op: "ink", kind: "oval", bounds: points },
  ])("does not guess conflicting, unsupported, or missing data %#", (record) => {
    expect(drawCommand.safeParse(record).success).toBe(false);
    expect(canvasAction.safeParse(record).success).toBe(false);
  });

  it("preserves the other layer, styling, IDs and group undo without an extra model call", async () => {
    const page = new CanvasPage(1, "Sheet");
    const first = draw(page, box, circle, done);
    await expect(first.result).resolves.toBe(done.text);
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(page.strokes[1]).toMatchObject({ id: 2, kind: "oval", points: [[698, 213], [772, 287]] });
    expect(canvasAction.safeParse(circle).success).toBe(false);
    const before = page.strokes;
    const second = draw(page, { op: "box", ...ends, x1: 330, replace: 1 }, done);
    await expect(second.result).resolves.toBe(done.text);
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(page.strokes[0]).toMatchObject({ ...before[0], points: [[330, 492.5], [135, 220]] });
    expect(page.strokes[1]).toBe(before[1]);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toEqual(before);
  });

  it("keeps snapshot identity checks and refuses malformed input", async () => {
    for (const record of [{ ...circle, replace: 51 }, '{"op":"circle":1,"radius":50,"center":[120,220]}']) {
      const page = new CanvasPage(1, "Sheet");
      await expect(draw(page, record, done).result).rejects.toMatchObject({ reason: "format" });
      expect(page.strokes).toHaveLength(0);
    }
  });
});
