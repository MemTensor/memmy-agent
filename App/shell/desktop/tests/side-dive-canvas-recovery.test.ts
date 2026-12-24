import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { CanvasBook, canvasAction, canvasRecordLimit, drawCommand, type CanvasPage } from "../src/main/side-dive/canvas.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { defaults } from "../src/main/side-dive/contract.js";

const original = { op: "ink", kind: "box", points: [[50, 30], [130, 110]], fill: "#ac3903" };
const next = { ...original, kind: "oval", points: [[165, 85], [225, 145]] };
const done = { op: "done", text: "完成" };
const erase = { op: "erase", id: 1 };
const invalid = { ...next, points: [[20, 580], [80, 640]] };
const malformed = '{"op":"ink","kind":"line","points":[[100,140],[150,180]],}';
const message = (...entries: unknown[]) =>
  entries.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join("\n");
const initial = () => {
  const page = new CanvasBook(false).create()!;
  page.apply(canvasAction.parse(original));
  return page;
};

function run(page: CanvasPage, responses: string[], onSend?: (n: number) => void) {
  let current = true, calls = 0;
  const changes: number[][] = [];
  const bodies: { messages: Array<{ content: string }> }[] = [];
  const controller = new AbortController();
  const signal = controller.signal;
  const send = vi.fn(async (_url: unknown, options?: RequestInit) => {
    calls++;
    bodies.push(JSON.parse(String(options?.body)));
    onSend?.(calls);
    return Response.json({ choices: [{ message: { content: responses[calls - 1] } }] });
  });
  const plan = drawPlan({
    page, signal, preferences: defaults, en: false, instruction: "重新安排图形",
    connect: employeeChat(send),
  });
  const result = renderDrawing(page, plan, signal, () => current,
    () => changes.push(page.strokes.map((stroke) => stroke.id)), vi.fn());
  return { result, changes, send, bodies, controller, lose: () => (current = false) };
}

describe("model vector names", () => {
  const circle = { op: "ink", kind: "circle", center: [485, 290], radius: 190, fill: "#f6e842" };
  it("converts a complete local center/radius into an inscribed oval", () => {
    expect(drawCommand.parse(circle)).toEqual({
      op: "ink", kind: "oval", points: [[295, 100], [675, 480]], fill: "#f6e842",
    });
    expect(canvasAction.safeParse(circle).success).toBe(false);
    expect(drawCommand.parse({ ...circle, kind: "oval" })).toEqual(drawCommand.parse(circle));
    expect(drawCommand.safeParse({ ...circle, kind: "oval", radius: [55, 20] }).success).toBe(false);
  });
  it("round-trips exact circles on later turns without converting other ellipses or fractional radii", async () => {
    const page = new CanvasBook(false).create()!;
    await expect(run(page, [message(circle, done)]).result).resolves.toBe("完成");
    expect(page.strokes[0].kind).toBe("oval");
    expect(page.snapshot().strokes).toEqual([{ ...circle, id: 1 }]);
    const change = { op: "ink", kind: "circle", center: [541, 300], radius: 70, replace: 1 };
    await expect(run(page, [message(change, done)]).result).resolves.toBe("完成");
    expect(page.snapshot().strokes[0]).toEqual({ ...circle, id: 1, center: change.center, radius: change.radius });
    for (const points of [[[25, 25], [78, 78]], [[500, 400], [450, 430]]]) {
      page.apply(canvasAction.parse({ ...next, points }));
      expect(page.snapshot().strokes.at(-1)).toMatchObject({kind: "oval", points});
    }
  });
  it.each([
    { ...circle, center: [150, 180] },
    { ...circle, center: [820, 440] },
    { ...circle, center: [20, 22, 0] },
    { ...circle, radius: 0 },
    { ...circle, radius: 12.5 },
    { ...circle, radius: "99" },
    { ...circle, points: [[285, 90], [685, 490]] },
    { ...circle, args: {} },
  ])("rejects malformed or ambiguous circles %#", (input) => {
    expect(drawCommand.safeParse(input).success).toBe(false);
  });
  it("allows an explicit absence of fill only on model shapes", () => {
    const { fill: _, ...path } = { ...original, kind: "path" };
    const input = { ...path, fill: null };
    expect(drawCommand.parse(input)).toEqual(path);
    expect(input.fill).toBeNull();
    expect(canvasAction.safeParse(input).success).toBe(false);
    for (const fill of ["", "null", "none", "transparent", "#abc", false]) {
      expect(drawCommand.safeParse({ ...path, fill }).success).toBe(false);
    }
    expect(drawCommand.safeParse({ ...input, kind: "text", text: "a", points: [[4, 5]] }).success).toBe(false);
    expect(drawCommand.safeParse({ ...input, op: "erase", id: 1 }).success).toBe(false);
    expect(drawCommand.safeParse({ ...input, color: null }).success).toBe(false);
  });
  it("accepts only a redundant identical positive replacement ID", () => {
    const update = { ...circle, replace: 12 };
    expect(drawCommand.parse({ ...update, id: 12 })).toEqual(drawCommand.parse(update));
    for (const extra of [{ id: 12 }, { replace: 12, id: 13 }, { id: "12", replace: 12 },
      { id: 0, replace: 0 }, { id: 12, replace: 12, extra: true }]) {
      expect(drawCommand.safeParse({ ...circle, ...extra }).success).toBe(false);
    }
    expect(canvasAction.safeParse({ ...original, id: 1, replace: 1 }).success).toBe(false);
  });
  it.each([["circle", "oval"], ["ellipse", "oval"], ["rect", "box"], ["rectangle", "box"]])(
    "converts only equivalent model geometry for %s",
    (kind, expected) => {
      const input = { ...original, kind };
      expect(drawCommand.parse(input)).toEqual({ ...original, kind: expected });
      expect(canvasAction.safeParse(input).success).toBe(false);
      expect(drawCommand.safeParse({ ...input, sideEffect: true }).success).toBe(false);
      expect(drawCommand.safeParse({ ...input, points: [[-5, 0], [40, 45]] }).success).toBe(false);
    },
  );
  it.each([
    { ...original, kind: "circle", points: [[20, 20], [40, 30]] },
    { ...original, kind: "circle", points: [[0, 0], [0, 0]] },
    { ...original, kind: "circle", center: [0, 0], radius: 5 },
    { ...original, kind: "unrecognized" },
    { ...original, kind: "circle", points: [[20, 20], [40, 40], [60, 60]] },
  ])("rejects ambiguous or malformed geometry %#", (input) => {
    expect(drawCommand.safeParse(input).success).toBe(false);
  });
});

describe("bounded correction of a compact drawing", () => {
  it("keeps the current layer style for geometry-only edits, including corrections", async () => {
    const page = initial();
    const styled = { ...original, replace: 1, color: "#28bce4", width: 9, text: "Label", size: 28 };
    const moved = { op: "ink", kind: "box", replace: 1, points: [[60, 40], [200, 310]] };
    const call = run(page, [message(styled, malformed), message(styled, moved, done)]);
    await expect(call.result).resolves.toBe("完成");
    const { replace: _, ...rest } = styled;
    expect(page.strokes).toEqual([{ ...rest, id: 1, points: moved.points }]);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toEqual([{ ...original, id: 1 }]);
  });
  it.each([
    { kind: "box", fill: null }, { kind: "line" }, { kind: "box", color: "#ddeeca" },
  ])("preserves explicit styling or a different kind when replacing %#", async (style) => {
    const page = initial();
    const moved = { op: "ink", ...style, replace: 1, points: [[60, 40], [200, 310]] };
    await expect(run(page, [message(moved, done)]).result).resolves.toBe("完成");
    expect(page.strokes[0].kind).toBe(style.kind);
    expect(page.strokes[0].fill).toBeUndefined();
  });
  it("charges only disclosed, distinct erasures to the source page budget", async () => {
    const page = initial();
    for (let i = 0; i < 20; i++) page.apply(canvasAction.parse(next));
    const before = page.strokes;
    const erased = before.map((s) => ({ op: "erase", id: s.id }));
    const fresh = Array.from({ length: 36 }, (_, i) => ({ ...original, text: String(i) }));
    const call = run(page, [message(...erased, ...fresh, done)]);
    await expect(call.result).resolves.toBe("完成");
    expect(call.send).toHaveBeenCalledOnce();
    expect(page.strokes).toHaveLength(36);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toEqual(before);
  });
  it("does not lend unused erasures to extra drawing records", async () => {
    const page = initial();
    const tooMany = Array.from({ length: canvasRecordLimit + 1 }, (_, i) => ({ ...original, text: String(i) }));
    const call = run(page, [message(...tooMany, done)]);
    await expect(call.result).rejects.toMatchObject({ reason: "format" });
    expect(call.send).toHaveBeenCalledOnce();
    expect(page.strokes).toHaveLength(canvasRecordLimit + 1);
  });
  it.each([erase, { ...next, replace: 1 }])("refuses guesses about an undisclosed layer %#", async (edit) => {
    const page = initial();
    for (let i = 0; i < canvasRecordLimit; i++) page.apply(canvasAction.parse(next));
    const first = page.strokes[0];
    expect(page.snapshot().earlierObjectsOmitted).toBe(true);
    const call = run(page, [message(next, edit, done)]);
    await expect(call.result).rejects.toMatchObject({ reason: "format" });
    expect(call.send).toHaveBeenCalledOnce();
    expect(page.strokes[0]).toEqual(first);
  });
  it("refuses a second erase or replacement after a layer was removed", async () => {
    for (const edit of [erase, { ...next, replace: 1 }]) {
      const page = initial();
      const call = run(page, [message(erase, edit, done)]);
      await expect(call.result).rejects.toMatchObject({ reason: "format" });
      expect(call.send).toHaveBeenCalledOnce();
      expect(page.strokes).toHaveLength(0);
    }
  });
  it.each([malformed, invalid, '{"op":"replace":1,"kind":"oval"}'])("uses the original snapshot and commits the corrected group once %#", async (bad) => {
    const page = initial();
    const before = page.strokes;
    const first = message(erase, next, bad, done);
    const replacement = message(erase, next, { ...original, kind: "line" }, done);
    const call = run(page, [first, replacement], (n) => {
      if (n === 2) expect(page.strokes.map((s) => s.id)).toEqual([2]);
    });
    await expect(call.result).resolves.toBe("完成");
    expect(call.send).toHaveBeenCalledTimes(2);
    expect(call.bodies[0].messages[1]).toEqual(call.bodies[1].messages[1]);
    expect(call.bodies[0].messages[0]).not.toEqual(call.bodies[1].messages[0]);
    expect(call.changes).toEqual([[], [2], [3, 4]]);
    expect(page.strokes.map((s) => s.kind)).toEqual(["oval", "line"]);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toEqual(before);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes).toHaveLength(0);
    expect(page.view().undo).toBe(false);
    expect(page.apply({ op: "redo" })).toBe(true);
    expect(page.strokes).toEqual(before);
    expect(page.apply({ op: "redo" })).toBe(true);
    expect(page.strokes.map((s) => s.id)).toEqual([3, 4]);
  });
  it.each([
    message(next, invalid),
    message(next),
    message(done),
    message({ ...original, replace: 300 }, done),
    message({ type: "computer.ink", tool: "pen", points: ["60,80", "100,120"] }, done),
  ])("keeps the valid prefix and reports a rejected replacement %#", async (replacement) => {
    const page = initial();
    const call = run(page, [message(next, malformed), replacement]);
    await expect(call.result).rejects.toMatchObject({ reason: "format" });
    expect(call.send).toHaveBeenCalledTimes(2);
    expect(page.strokes.map((s) => s.id)).toEqual([1, 2]);
    expect(call.changes).toEqual([[1, 2]]);
    expect(page.apply({ op: "undo" })).toBe(true);
    expect(page.strokes.map((s) => s.id)).toEqual([1]);
  });
  it.each(["abort", "manual", "scope"])("never commits after %s", async (reason) => {
    const page = initial();
    const call = run(page, [message(next, malformed), message(erase, next, done)], (n) => {
      if (n !== 2) return;
      if (reason === "abort") call.controller.abort();
      if (reason === "scope") call.lose();
      if (reason === "manual") page.apply(canvasAction.parse({ ...original, kind: "arrow" }));
    });
    await expect(call.result).rejects.toMatchObject({ name: "AbortError" });
    expect(page.strokes.map((s) => s.id)).toEqual(reason === "manual" ? [1, 2, 3] : [1, 2]);
  });
  it("does not add a third call after a pre-publication retry", async () => {
    const page = initial();
    const call = run(page, [message(invalid), message(next, invalid), message(next, done)]);
    await expect(call.result).rejects.toMatchObject({ reason: "format" });
    expect(call.send).toHaveBeenCalledTimes(2);
  });
  it.each([
    message(next, { type: "computer.commands", batch_seq: 4, updates: [] }),
    message({ type: "computer.ink", tool: "pen", points: ["1,2", "50,80"] }, invalid),
    message(next, { op: "press", key: "tab" }),
    message(next, { op: "erase", id: 999 }),
    message(next, { type: "computer.press", op: "ink" }),
  ])("never replays non-vector, stale or structured commands %#", async (reply) => {
    const page = initial();
    const call = run(page, [reply, message(next, done)]);
    await expect(call.result).rejects.toMatchObject({ reason: "format" });
    expect(call.send).toHaveBeenCalledOnce();
  });
});
