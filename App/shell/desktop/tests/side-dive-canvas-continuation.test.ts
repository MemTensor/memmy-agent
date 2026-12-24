import { describe, expect, it } from "vitest";
import { CanvasBook, canvasRecordLimit } from "../src/main/side-dive/canvas.js";

describe("editing the selected drawing", () => {

  it("retains every layer of one reply and exposes only the active selection bounds", () => {
    const page = new CanvasBook(true).create()!;
    for (let i = 0; i < canvasRecordLimit; i++)
      page.apply({ op: "ink", kind: "line", points: [[i, 10], [i, 15]] });
    page.apply({ op: "select", points: [[5, 2], [24, 2], [24, 20], [5, 20], [5, 2]] });
    const data = page.snapshot();
    expect(data.strokes).toHaveLength(canvasRecordLimit);
    expect(data.strokes[0].id).toBe(page.strokes[0].id);
    expect(data.earlierObjectsOmitted).toBeUndefined();
    expect(data.selectionBounds).toEqual({ x: 5, y: 2, w: 19, h: 18 });
    page.apply({ op: "ink", kind: "line", points: [[150, 10], [150, 20]] });
    expect(page.snapshot()).toMatchObject({ earlierObjectsOmitted: true });
    expect(page.snapshot().strokes).toHaveLength(canvasRecordLimit);
    expect(page.snapshot().selectionBounds).toBeUndefined();
    expect(page.strokes).toHaveLength(canvasRecordLimit + 1);
  });
});
