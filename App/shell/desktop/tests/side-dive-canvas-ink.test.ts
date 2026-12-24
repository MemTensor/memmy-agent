import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import {
  CanvasBook,
  canvasEnvelope,
  drawCommand,
  type CanvasPage,
  type CanvasPoint,
} from "../src/main/side-dive/canvas.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { canvasBatch, CanvasInkPlayback } from "../src/main/side-dive/canvas-stream.js";
import { defaults } from "../src/main/side-dive/contract.js";
import {
  inkCurve,
  labelPaint,
  markerOutline,
  markerPaint,
  penOutline,
  penRadii,
} from "../src/main/side-dive/canvas-brush.js";
import {
  bounds,
  labelLayout,
  selectionHandles,
  selectionTarget,
} from "../src/main/side-dive/canvas-selection.js";

const ink = (tool: string, points: string[], gesture?: string, options: object = {}) => ({
  type: "computer.ink",
  tool,
  points,
  gesture,
  ...options,
});
const batch = (batch_seq: number, ...updates: object[]) => ({
  type: "computer.commands",
  batch_seq,
  updates,
});
const begin = {
  op: "begin",
  command_id: "a",
  command_type: "computer.ink",
  preview: { tool: "pen", points: [] },
};
const delta = { op: "delta", command_id: "a", field: "points", append: ["30,60", "+15,+25"] };
const ready = { op: "ready", command_id: "a", command: ink("pen", [...delta.append, "50,80"]) };
const cancelled = { op: "cancelled", command_id: "a" };
const done = { op: "done", text: "画好了" };
const box: CanvasPoint[] = [
  [10, 10],
  [110, 10],
  [110, 110],
  [10, 110],
  [10, 10],
];
const wireBox = box.map((p) => p.join(","));
const board = () => new CanvasBook(false).create()!;

async function run(page: CanvasPage, commands: object[], onChange = () => {}) {
  async function* stream() {
    for (const c of commands) yield { plan: drawCommand.parse(c) };
  }
  return renderDrawing(
    page,
    stream(),
    new AbortController().signal,
    () => true,
    onChange,
    () => {},
  );
}

describe("canvas ink input", () => {
  it("uses the regular authenticated drawing stream and keeps all edits in one undo group", async () => {
    const page = board(),
      signal = new AbortController().signal;
    const records = [
      ink("pen", ["10,20", "+10,+5"], "hold", { size: 6, color: "red" }),
      ink("pen7", ["90.5,80", "100,95"], "stroke", { speed: 700 }),
      ink("pen", ["+20,28"], "hold"),
      ink("pen", ["+5,+2"], "lift"),
      ink("pen", ["+20,+10", "100,10"]),
      done,
    ];
    const send = vi.fn(async () =>
      Response.json({
        choices: [{ message: { content: records.map((c) => JSON.stringify(c)).join("\n") } }],
      }),
    );
    const stream = drawPlan({
      instruction: "在画布上画图",
      page,
      signal,
      preferences: defaults,
      en: false,
      connect: employeeChat(send),
    });
    await expect(
      renderDrawing(
        page,
        stream,
        signal,
        () => true,
        () => {},
        () => {},
      ),
    ).resolves.toBe(done.text);
    expect(send).toHaveBeenCalledOnce();
    expect(page.strokes).toHaveLength(3);
    expect(page.strokes[0]).toMatchObject({
      id: 1,
      width: 6,
      speed: 480,
      color: "#ff383c",
      points: [
        [10, 20],
        [20, 25],
        [40, 28],
        [45, 30],
      ],
    });
    expect(page.strokes[1]).toMatchObject({ id: 2, width: 8.36, speed: 700 });
    expect(page.strokes[2]).toMatchObject({
      id: 3,
      color: "#ff383c",
      points: [
        [65, 40],
        [100, 10],
      ],
    });
    page.apply({ op: "undo" });
    expect(page.strokes).toHaveLength(0);
    page.apply({ op: "redo" });
    expect(page.strokes).toHaveLength(3);
  });
  it("keeps text backgrounds distinct from the paper color and the flat background marker", async () => {
    const page = board();
    await run(page, [
      ink("bg", [], "on", { color: "yellow" }),
      ink("text1", ["50,50"], "hold", { text: "开" }),
      ink("text1", [], "stroke", { text: "始" }),
      ink("bg", [], "off"),
      ink("text1", ["+60,+30"], undefined, { text: "完成" }),
      ink("bg", ["50,100"], "move"),
      ink("bg", [], "down", { color: "#447788", size: 40 }),
      ink("bg", ["+60,+0", "200,100"], "move"),
      ink("bg", [], "lift"),
      done,
    ]);
    expect(page.view().color).toBe("#ffffff");
    expect(page.strokes).toHaveLength(3);
    expect(page.strokes[0]).toMatchObject({
      text: "开始",
      size: 18,
      background: "#ffcc00",
      points: [[50, 50]],
    });
    expect(page.strokes[1].background).toBeUndefined();
    expect(page.strokes[2]).toMatchObject({
      marker: true,
      width: 40,
      points: [
        [50, 100],
        [110, 100],
        [200, 100],
      ],
    });
  });
  it.each([
    [ink("pen", ["+10,30"])],
    [ink("pen2", ["20,30"], "move")],
    [ink("pen", ["10,30"], "hold"), ink("selection", wireBox)],
    [ink("selection", wireBox, "hold"), ink("pen2", ["10,30"])],
    [ink("selection", wireBox, "hold"), ink("selection", [], "cut")],
    [ink("selection", wireBox.slice(0, -1))],
    [ink("selection", [], "paste")],
    [ink("selection", wireBox, "stroke", { color: "red" })],
    [ink("text1", [], "stroke", { text: "missing anchor" })],
    [ink("text1", ["30,40"], "stroke", { text: "a".repeat(4097) })],
    [ink("text1", ["30,40"], "stroke", { text: "label", speed: 1 })],
    [ink("bg", [], "down")],
    [ink("bg", ["10,10"], "move", { color: "red" })],
    [ink("bg", [], "off", { color: "blue" })],
    [ink("eraser", ["10,10"], "stroke", { color: "red" })],
    [ink("pen", ["1000,100"])],
  ])("rejects an invalid tool or gesture %#", async (...commands) => {
    await expect(run(board(), commands)).rejects.toThrow();
  });
  it("never decodes an ink command as a desktop event or a manual IPC action", () => {
    const command = ink("pen", ["1,2"]);
    expect(canvasEnvelope.safeParse({ action: command, version: 0 }).success).toBe(false);
    for (const c of [
      { type: "computer.click", button: "left" },
      { ...command, app: "x" },
      { ...command, command_id: "y" },
    ]) {
      expect(drawCommand.safeParse(c).success).toBe(false);
      expect(drawCommand.safeParse(batch(2, { ...ready, command: c })).success).toBe(false);
    }
  });
});

describe("ink previews", () => {
  it("displays a provisional path without creating a layer, then commits the ready command once", async () => {
    const page = board(),
      views: ReturnType<CanvasPage["view"]>[] = [];
    await run(page, [batch(1, begin, delta), batch(2, ready), done], () => views.push(page.view()));
    expect(views[0].preview?.strokes[0].points).toEqual([
      [30, 60],
      [45, 85],
    ]);
    expect(views[0].strokes).toEqual([]);
    expect(views[0].undo).toBe(false);
    expect(views[1].preview).toBeUndefined();
    expect(page.strokes).toHaveLength(1);
    expect(page.strokes[0].points.at(-1)).toEqual([50, 80]);
  });
  it("requires the first batch of a fresh drawing to be one, even after a previous drawing", async () => {
    const page = board();
    await run(page, [batch(1, ready)]);
    for (const seq of [0, 2, 6]) {
      await expect(run(page, [batch(seq, ready)])).rejects.toThrow();
    }
    expect(page.strokes).toHaveLength(1);
  });
  it.each([0, 7])("does not retry a drawing that starts with an unexpected batch %i", async (seq) => {
    const page = board(),
      signal = new AbortController().signal;
    const send = vi.fn(async () =>
      Response.json({ choices: [{ message: { content: JSON.stringify(batch(seq, ready)) } }] }),
    );
    const stream = drawPlan({
      instruction: "在画布上画图",
      page,
      signal,
      preferences: defaults,
      en: false,
      connect: employeeChat(send),
    });
    await expect(renderDrawing(page, stream, signal, () => true, vi.fn(), vi.fn())).rejects.toMatchObject({
      reason: "format",
    });
    expect(page.strokes).toHaveLength(0);
    expect(send).toHaveBeenCalledOnce();
  });
  it("uses only a local checkpoint for replay and rejects gaps without touching the preview", () => {
    const page = board();
    const playback = new CanvasInkPlayback(page, Symbol(), { nextBatch: 6 });
    const accept = (seq: number, ...updates: object[]) =>
      playback.accept(canvasBatch.parse(batch(seq, ...updates)));
    expect(() => accept(1, cancelled)).toThrow();
    expect(() => accept(7, ready)).toThrow();
    expect(accept(6, begin, delta)).toBe(0);
    expect(() => accept(8, cancelled)).toThrow();
    expect(page.view().preview?.strokes).toHaveLength(1);
    expect(accept(7, ready)).toBe(1);
    expect(page.view().preview).toBeUndefined();
    expect(page.strokes).toHaveLength(1);
    playback.dispose();
  });
  it("rejects invalid checkpoints and never takes a checkpoint from a model packet", () => {
    for (const nextBatch of [0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1])
      expect(() => new CanvasInkPlayback(board(), Symbol(), { nextBatch })).toThrow();
    expect(canvasBatch.safeParse({ ...batch(6, ready), nextBatch: 6 }).success).toBe(false);
  });
  it("shows uncommitted label text and removes it on cancellation", async () => {
    const page = board(),
      views: ReturnType<CanvasPage["view"]>[] = [];
    await run(
      page,
      [
        batch(
          1,
          { ...begin, preview: { tool: "text1", points: ["10,40"] } },
          { ...delta, field: "text", append: "标题" },
        ),
        batch(2, cancelled),
        done,
      ],
      () => views.push(page.view()),
    );
    expect(views[0].preview?.strokes[0].text).toBe("标题");
    expect(page.view().preview).toBeUndefined();
    expect(page.strokes).toHaveLength(0);
    expect(page.version).toBe(0);
  });
  it("skips completed IDs within and across batches without moving the pen or losing new IDs", async () => {
    const page = board();
    await run(page, [
      batch(1, begin, delta, ready, ready),
      batch(2, cancelled, { ...ready, command: ink("pen", ["500,400"]) }),
      batch(3, ready, { ...ready, command_id: "b", command: ink("pen", ["+5,+7", "+3,+4"]) }),
    ]);
    expect(page.strokes).toHaveLength(2);
    expect(page.strokes[0].points.at(-1)).toEqual([50, 80]);
    expect(page.strokes[1].points).toEqual([
      [expect.closeTo(55, 8), expect.closeTo(87, 8)],
      [expect.closeTo(58, 8), expect.closeTo(91, 8)],
    ]);
  });
  it("never reopens a cancelled ID and keeps the other preview active", async () => {
    const page = board(),
      views: ReturnType<CanvasPage["view"]>[] = [];
    await run(
      page,
      [
        batch(1, begin, delta),
        batch(2, cancelled, cancelled, ready, { ...begin, command_id: "b" }, { ...delta, command_id: "b" }),
        batch(3, begin, delta, ready),
        batch(4, { ...ready, command_id: "b" }),
      ],
      () => views.push(page.view()),
    );
    expect(views[2].preview?.strokes).toHaveLength(1);
    expect(views[2].strokes).toHaveLength(0);
    expect(page.view().preview).toBeUndefined();
    expect(page.strokes).toHaveLength(1);
  });
  it("scopes completed and cancelled IDs to a single drawing turn on one page", async () => {
    const book = new CanvasBook(false),
      first = book.create()!,
      second = book.create()!;
    await run(first, [batch(1, cancelled, ready), done]);
    await run(first, [batch(1, ready)]);
    await run(second, [batch(1, ready)]);
    expect(first.strokes).toHaveLength(1);
    expect(second.strokes).toHaveLength(1);
  });
  it.each([1, 3])("checks batch order before skipping a completed ID in batch %i", async (seq) => {
    const page = board();
    await expect(run(page, [batch(1, ready), batch(seq, ready)])).rejects.toThrow();
    expect(page.strokes).toHaveLength(1);
  });
  it("discards the preview immediately when interrupted even before the next network chunk", async () => {
    const page = board(),
      controller = new AbortController();
    async function* stream() {
      yield { plan: drawCommand.parse(batch(1, begin, delta)) };
      expect(page.view().preview?.strokes.length).toBe(1);
      controller.abort();
      expect(page.view().preview).toBeUndefined();
      yield { plan: drawCommand.parse(batch(2, ready)) };
    }
    await expect(
      renderDrawing(
        page,
        stream(),
        controller.signal,
        () => true,
        () => {},
        () => {},
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(page.strokes).toHaveLength(0);
  });
  it.each([
    [batch(1, begin, delta)],
    [batch(1, begin, begin, cancelled), done],
    [batch(1, delta), done],
    [batch(1, cancelled, { ...begin, command_id: "b" }), batch(2, ready), done],
    [batch(1, begin, delta), batch(3, ready)],
    [batch(1, begin, delta), batch(2, { ...ready, command: ink("pen", ["40,10"]) })],
    [batch(1, begin, delta), batch(2, { ...ready, command: ink("pen2", delta.append) })],
    // A replay after cancellation supplies neither a drawing nor a caption.
    [batch(1, begin, delta), batch(2, cancelled, ready)],
  ])("rejects incomplete, inconsistent or empty streams and clears previews %#", async (...commands) => {
    const page = board();
    await expect(run(page, commands)).rejects.toThrow();
    expect(page.view().preview).toBeUndefined();
    expect(page.strokes).toHaveLength(0);
  });
});

describe("selection, erasure and brush geometry", () => {
  it("sweeps a flat nib with limited opacity and switches label contrast on explicit backgrounds", () => {
    expect(
      markerOutline(
        [
          [30, 40],
          [90, 40],
        ],
        20,
      ),
    ).toBe("M29.5 30 L90.5 30 L90.5 50 L29.5 50Z");
    expect(
      markerOutline(
        [
          [30, 40],
          [30, 40],
        ],
        100,
      ),
    ).toBe("M28.5 -10 L31.5 -10 L31.5 90 L28.5 90Z");
    expect(
      markerOutline(
        [
          [30, 40],
          [80, 40],
          [80, 90],
        ],
        20,
      ).match(/Z/g),
    ).toHaveLength(2);
    expect(markerPaint()).toEqual({ fill: "AccentColor", opacity: 0.6 });
    expect(markerPaint("#556677")).toEqual({ fill: "#556677", opacity: 0.8 });
    expect(markerPaint("#556677ee")).toEqual({ fill: "#556677", opacity: 0.8 });
    expect(markerPaint("#55667733")).toEqual({ fill: "#556677", opacity: 0.2 });
    expect(labelPaint(undefined, "#ffffff")).toBe("#000000");
    expect(labelPaint(undefined, "#000000")).toBe("#ffffff");
    expect(labelPaint(undefined, "system")).toBe("CanvasText");
    expect(labelPaint("#334455", "#223344")).toBe("#334455");
  });
  it("keeps unaffected text editable and omits partially erased text from the model snapshot", async () => {
    const page = board();
    await run(page, [
      ink("text1", ["40,40"], "stroke", { text: "开始", size: 20 }),
      ink("text1", ["500,300"], "stroke", { text: "标题", size: 100 }),
      ink("eraser", ["45,30", "45,60"], "stroke", { size: 6 }),
    ]);
    expect(labelLayout(page.strokes[1])).toMatchObject({ x: 500, w: 200, size: 100 });
    expect(page.strokes[0].masks).toHaveLength(1);
    expect(page.strokes[1].masks).toBeUndefined();
    expect(page.snapshot().strokes.map((s) => s.text)).toEqual(["标题"]);
    expect(page.snapshot().strokes[0]).not.toHaveProperty("inkLabel");
    page.apply({ op: "select", points: box });
    expect(page.copySelection(true)?.strokes.map((s) => s.text)).toEqual(["开始"]);
    expect(page.strokes.map((s) => s.text)).toEqual(["标题"]);
  });
  it("clips crossing strokes on both sides, resizes and moves the selected fragment as a unit", async () => {
    const page = board();
    await run(page, [
      ink("pen", ["5,40", "150,40"]),
      ink("pen2", ["55,55", "80,70"]),
      ink("selection", wireBox),
      ink("selection", [], "cut"),
      ink("selection", ["980,600"], "paste"),
      ink("selection", ["900,525", "800,425"]),
      ink("selection", ["900,525", "700,325"]),
    ]);
    expect(page.strokes).toHaveLength(3);
    expect(page.strokes[0].masks?.[0]).toMatchObject({ outside: true, points: box });
    expect(page.strokes[1].masks?.[0].points).toEqual(page.view().selection);
    expect(bounds(page.view().selection!)).toEqual({ x: 600, y: 225, w: 200, h: 200 });
    expect(page.strokes[2].points).toEqual([
      [690, 315],
      [740, 345],
    ]);
    page.apply({ op: "undo" });
    expect(page.strokes).toHaveLength(0);
    expect(page.view().selection).toBeUndefined();
  });
  it("uses all eight resize handles and keeps a pasted selection inside its target canvas", () => {
    const a = new CanvasBook(true),
      b = new CanvasBook(true);
    const first = a.create()!,
      second = a.create()!;
    first.apply({
      op: "ink",
      kind: "line",
      points: [
        [30, 30],
        [90, 90],
      ],
    });
    expect(a.edit(first, { op: "select", points: box })).toBe(true);
    expect(a.edit(first, { op: "copy" })).toBe(true);
    expect(a.edit(second, { op: "paste" })).toBe(true);
    expect(b.edit(b.create()!, { op: "paste" })).toBe(false);
    const handles = selectionHandles(bounds(box));
    expect(handles).toHaveLength(8);
    // A perpendicular drag leaves a diagonal unchanged. Edge handles
    // change a single axis; a corner keeps the original aspect ratio.
    const sizes = [[95, 95], [100, 100], [100, 100], [105, 105], [100, 95], [105, 100], [100, 105], [95, 100]];
    for (const [i, { x, y }] of handles.entries()) {
      const target = selectionTarget(box, [x, y], [x + 5, y + 5])!;
      expect([target.w, target.h]).toEqual(sizes[i]);
    }
    expect(a.edit(second, { op: "deleteSelection" })).toBe(true);
    expect(second.strokes).toHaveLength(0);
    expect(first.strokes).toHaveLength(1);
  });
  it("projects off-axis drags onto the diagonal of a nonsquare selection at each corner", () => {
    const outline: CanvasPoint[] = [[300, 200], [420, 200], [420, 260], [300, 260], [300, 200]];
    for (const { x, y, u, v } of selectionHandles(bounds(outline)).slice(0, 4)) {
      const target = { x: u ? 300 : 288, y: v ? 200 : 194, w: 132, h: 66 };
      const dx = u ? 15 : -15;
      const dy = v ? 30 : -30;
      expect(selectionTarget(outline, [x, y], [x + dx, y])).toEqual(target);
      expect(selectionTarget(outline, [x, y], [x, y + dy])).toEqual(target);
      expect(selectionTarget(outline, [x, y], [x + dx, y - dy])).toEqual(bounds(outline));
    }
  });
  it("limits a corner drag at the first page boundary and keeps the short side at least one unit", () => {
    const outline: CanvasPoint[] = [[800, 525], [920, 525], [920, 585], [800, 585], [800, 525]];
    const limit = { w: expect.closeTo(200, 10), h: expect.closeTo(100, 10) };
    expect(selectionTarget(outline, [920, 585], [1000, 625])).toEqual({ x: 800, y: 525, ...limit });
    expect(selectionTarget(outline, [920, 585], [720, 342])).toEqual({ x: 800, y: 525, w: 2, h: 1 });
    expect(selectionTarget(outline, [800, 585], [340, 620])).toEqual({ x: 720, y: 525, ...limit });
  });
  it("scales an actual selected stroke uniformly, with undo and redo", () => {
    const p = board();
    const outline: CanvasPoint[] = [[300, 200], [420, 200], [420, 260], [300, 260], [300, 200]];
    p.apply({ op: "ink", kind: "line", width: 5, points: [[320, 210], [400, 250]] });
    const initial = p.strokes;
    expect(p.apply({ op: "select", points: outline })).toBe(true);
    expect(p.apply({ op: "select", points: [[420, 260], [435, 260]] })).toBe(true);
    expect(bounds(p.view().selection!)).toEqual({ x: 300, y: 200, w: 132, h: 66 });
    expect(p.strokes.at(-1)).toMatchObject({ width: 5.5, points: [[322, 211], [410, 255]] });
    const scaled = p.strokes;
    expect(p.apply({ op: "undo" })).toBe(true);
    expect(p.strokes).toBe(initial);
    expect(p.apply({ op: "redo" })).toBe(true);
    expect(p.strokes).toBe(scaled);
  });
  it("applies erasure to the existing layers only and can undo it", async () => {
    const page = board();
    page.apply({
      op: "ink",
      kind: "line",
      points: [
        [30, 30],
        [150, 30],
      ],
    });
    await run(page, [ink("eraser", ["50,0", "50,625"]), ink("pen", ["10,30", "100,30"])]);
    expect(page.strokes[0].masks).toEqual([
      {
        points: [
          [50, 0],
          [50, 625],
        ],
        eraseWidth: 30,
      },
    ]);
    expect(page.strokes[1].masks).toBeUndefined();
    expect(page.snapshot().strokes.map((s) => s.id)).toEqual([2]);
    page.apply({ op: "undo" });
    expect(page.strokes[0].masks).toBeUndefined();
  });
  it("keeps text away from a diagonal stroke unmasked even within its bounding rectangle", () => {
    const page = board();
    page.apply({ op: "ink", kind: "text", points: [[450, 75]], text: "保留" });
    page.apply({ op: "ink", kind: "text", points: [[450, 290]], text: "擦除" });
    page.apply({
      op: "scrub",
      points: [
        [0, 0],
        [1000, 625],
      ],
      width: 12,
    });
    expect(page.strokes[0].masks).toBeUndefined();
    expect(page.strokes[1].masks).toHaveLength(1);
    expect(page.snapshot().strokes.map((s) => s.text)).toEqual(["保留"]);
  });
  it("preserves Hermite waypoints, limits short tangents and uses elapsed time for pressure", () => {
    const points: CanvasPoint[] = [
      [0, 0],
      [10, 0],
      [10, 200],
      [40, 200],
      [40, 200],
    ];
    const curve = inkCurve(points);
    expect(curve.distanceTravelled).toBeGreaterThan(240);
    expect(curve.samples.map((s) => s.count)).toEqual([4, 67, 10, 1]);
    expect(
      inkCurve([
        [0, 0],
        [480, 0],
      ]).distanceTravelled,
    ).toBe(480);
    expect(
      inkCurve([
        [0, 0],
        [999, 0],
        [999, 200],
      ]).samples[0].count,
    ).toBe(256);
    expect(curve.samples[0].start).toEqual([5, 0]);
    expect(Math.hypot(...curve.samples[0].end)).toBeCloseTo(10);
    expect(curve.samples[1].start).toEqual(curve.samples[0].end);
    expect(curve.path).not.toContain("NaN");
    const slow = penRadii(points, 8.36, 240, [0, 40, 80, 120, 130]);
    const fast = penRadii(points, 8.36, 240, [0, 5, 10, 15, 20]);
    expect(slow[1]).toBeGreaterThan(fast[1]);
    expect(penOutline(points, curve, slow)).toMatch(/^M.* Z?$|^M.*Z$/);
    expect(penOutline(points, curve, slow)).not.toContain("NaN");
  });
  it("keeps generated pen pressure independent of the distance between collinear records", () => {
    const sparse = penRadii(
      [
        [0, 0],
        [480, 0],
      ],
      8.36,
      480,
    );
    const dense = penRadii(
      Array.from({ length: 121 }, (_, i) => [4 * i, 0]),
      8.36,
      480,
    );
    expect(sparse.at(-1)).toBeCloseTo(dense.at(-1)!, 8);
    expect(
      penRadii(
        [
          [0, 0],
          [480, 0],
        ],
        8.36,
        130,
      ).at(-1),
    ).toBeGreaterThan(sparse.at(-1)!);
    expect(
      penRadii(
        [
          [0, 0],
          [480, 0],
        ],
        8.36,
        900,
      ).at(-1),
    ).toBeLessThan(sparse.at(-1)!);
  });
});
