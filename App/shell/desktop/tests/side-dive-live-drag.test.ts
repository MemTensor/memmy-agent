import { describe, expect, it } from "vitest";
import { marker, nativeArgs, type Frame, type Step, type View } from "../src/main/side-dive/contract.js";
import { liveDrag, liveDragSegments, moveTime } from "../src/main/side-dive/motion.js";
const target = { app: "test.example", name: "Canvas", pid: 88 };
const frame: Frame & { revision: number } = {
  window: 92, pid: target.pid, rect: [-900, 200, 680, 400], generation: 2, revision: 1, time: 11, capturedAt: 10,
};
const view: View = {
  app: target.app, pid: target.pid, window: frame.window, rect: frame.rect, observation: "frame-one",
  image: "data:image/png;base64,AAAA", imageSize: [1360,800], text: "test", elements: {},
};

describe("live drag and pointer timing", () => {
  it("shows explicit pauses at the origin, bend and endpoint, including coincident anchors", () => {
    const points: [number,number][] = [[0,0],[0,0],[100,0],[100,0],[100,60]];
    const pauses = [40,10,160,20,95];
    const segments = liveDragSegments(points, "fast", pauses);
    expect(segments.filter(s => s.duration > 25).map(s => [s.origin, s.end, s.duration]))
      .toEqual([[[0,0],[0,0],50],[[100,0],[100,0],180],[[100,60],[100,60],95]]);
    expect(segments.reduce((n,s) => n + s.duration, 0)).toBe(373);
    const cursor = marker({ op:"drag",from:[10,10],to:[100,100],pauses:[45,75] }, view, "fast")!;
    expect(liveDrag(cursor)?.motion.duration).toBe(152);
    expect(liveDrag(cursor)?.approach.pauses).toBeUndefined();
  });
  it("keeps screenshot pixels and desktop points aligned on a scaled secondary display", () => {
    const edge: Step = { op: "drag", from: [1,2], to: [1000,1000] };
    const cursor = marker(edge, view, "fast")!;
    expect(nativeArgs(edge, view).args).toMatchObject({from_x:1, from_y:2, to_x:1359, to_y:799});
    expect(cursor.points).toEqual([[-899.5,201],[-220.5,599.5]]);
    expect(cursor.rect).toEqual([-232.5,587.5,24,24]);
    expect(liveDrag(cursor)?.approach.rect).toEqual([-911.5,189,24,24]);
    expect(liveDrag(cursor)?.motion.duration).toBe(32);
    expect(liveDragSegments([[0,0],[0,0],[520,0]],"balanced").map(s => s.duration)).toEqual([8,8,100]);
    expect(liveDragSegments([[0,0],[520,0]],"deliberate").map(s => s.duration)).toEqual([8,8,200]);
    expect(liveDragSegments([[0,0],[0,0]],"fast")).toEqual([]);
    expect(moveTime(520,"fast",true)).toBe(0);
  });
  it("protects the selection origin on reversed, fractional and multi-part moves", () => {
    expect(liveDragSegments([[100,40],[50,240],[50,245]],"fast")).toEqual([
      {origin:[100,40],end:[100,40],duration:8},
      {origin:[100,40],end:[99.75,41],duration:8},
      {origin:[99.75,41],end:[50,240],duration:16},
      {origin:[50,240],end:[50,245],duration:16},
    ]);
    expect(liveDragSegments([[2,3],[2,1]],"fast").length).toBe(2);
  });
});
