import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { canvasAction, CanvasPage, drawCommand } from "../src/main/side-dive/canvas.js";
import { scaleLayers } from "../src/main/side-dive/canvas-selection.js";
import { defaults } from "../src/main/side-dive/contract.js";

function setup() {
  const page = new CanvasPage(1, "Sheet");
  page.apply({
    op: "ink",
    kind: "oval",
    points: [
      [100, 100],
      [300, 300],
    ],
    fill: "#112233",
    width: 4,
  });
  page.apply({
    op: "ink",
    kind: "path",
    points: Array.from({ length: 40 }, (_, i) => [130 + i, 170]),
    width: 3,
  });
  page.apply({
    op: "ink",
    kind: "box",
    points: [
      [340, 100],
      [540, 300],
    ],
    color: "#223344",
  });
  return page;
}
const scaling = { op: "scale" as const, ids: [1, 2], factor: 1.2 };
const done = { op: "done", text: "完成" };
function draw(page: CanvasPage, replies: unknown[][]) {
  const signal = new AbortController().signal;
  const mock = vi.fn(async () =>
    Response.json({
      choices: [
        {
          message: {
            content: replies
              .shift()
              ?.map((s) => JSON.stringify(s))
              .join("\n"),
          },
        },
      ],
    }),
  );
  const flow = drawPlan({
    page,
    instruction: "把左边图层组放大一些",
    preferences: defaults,
    signal,
    en: false,
    connect: employeeChat(mock),
  });
  return renderDrawing(page, flow, signal, () => true, vi.fn(), vi.fn());
}
describe("scale a complete visible selection", () => {
  it("keeps all full-resolution points, IDs and adjacent pixels in a single undo operation", async () => {
    const page = setup();
    const original = page.strokes;
    await expect(draw(page, [[scaling, done]])).resolves.toBe("完成");
    expect(page.strokes[0]).toMatchObject({
      id: 1,
      points: [
        [expect.closeTo(80, 10), expect.closeTo(80, 10)],
        [expect.closeTo(320, 10), expect.closeTo(320, 10)],
      ],
      width: 4.8,
      fill: "#112233",
    });
    expect(page.strokes[1].points).toHaveLength(40);
    expect(page.strokes[1].points[0][0]).toBeCloseTo(116);
    expect(page.strokes[1].points[0][1]).toBeCloseTo(164);
    expect(page.strokes[2]).toBe(original[2]);
    page.apply({ op: "undo" });
    expect(page.strokes).toEqual(original);
    page.apply({ op: "redo" });
    expect(page.strokes[1].points[0][0]).toBeCloseTo(116);
  });
  it("refuses ambiguous IDs, clipping and introducing overlap without partial work", () => {
    const page = setup();
    const before = page.strokes;
    for (const action of [
      { ids: [1, 1] },
      { ids: [1, 4] },
      { ids: [] },
      { factor: 0 },
      { factor: NaN },
      { factor: 1 },
      { factor: 1.4 },
      { factor: Infinity },
      { factor: 3 },
    ]) {
      expect(page.apply({ ...scaling, ...action })).toBe(false);
      expect(page.strokes).toBe(before);
    }
    expect(
      scaleLayers(
        [
          {
            ...before[0],
            masks: [
              {
                points: [
                  [0, 0],
                  [1, 1],
                ],
              },
            ],
          },
        ],
        [1],
        0.9,
      ),
    ).toBeUndefined();
    expect(canvasAction.safeParse(scaling).success).toBe(false);
    expect(drawCommand.safeParse({ ...scaling, ids: [1, 1] }).success).toBe(false);
    expect(drawCommand.safeParse({ ...scaling, rect: [0, 0, 1, 1] }).success).toBe(false);
  });
  it("never invites transformations of incomplete or masked snapshots", async () => {
    const page = setup();
    for (let i = 0; i < 49; i++)
      page.apply({
        op: "ink",
        kind: "line",
        points: [
          [10, i],
          [20, i + 1],
        ],
      });
    const before = page.strokes;
    await expect(
      draw(page, [
        [scaling, done],
        [scaling, done],
      ]),
    ).rejects.toMatchObject({ reason: "format" });
    expect(page.strokes).toBe(before);
  });
  it("binds edits to existing IDs and does not repeat them if there is another edit", async () => {
    const page = setup(),
      before = page.strokes;
    await expect(
      draw(page, [
        [{ ...scaling, ids: [77] }, done],
        [{ ...scaling, ids: [77] }, done],
      ]),
    ).rejects.toMatchObject({ reason: "format" });
    expect(page.strokes).toBe(before);
    await expect(draw(page, [[scaling, { op: "erase", id: 3 }, done]])).rejects.toMatchObject({
      reason: "format",
    });
    expect(page.strokes[2]).toBe(before[2]);
    expect(page.strokes).toHaveLength(3);
  });
});
