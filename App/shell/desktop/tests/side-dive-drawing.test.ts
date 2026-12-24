import { describe, it, expect } from "vitest";
import { AppEventQueue } from "../src/main/side-dive/app-events.js";
import { marker, planSchema, type View } from "../src/main/side-dive/contract.js";

const surface: View = {
  app: "test",
  pid: 14,
  window: 37,
  observation: "surface",
  rect: [-210, 160, 400, 300],
  imageSize: [400, 300],
  pictureSize: [800, 600],
  elements: {},
  text: "",
};
const draw = (c: unknown) => marker(new AppEventQueue(surface).command(c).steps[0], surface, "fast");
const corners = {
  from: [10, 30],
  to: [150, 100],
  style: { stroke: "red", fill: "#334455ab", width: 3 },
  drawing_id: "a",
};
const stroke = {
  type: "computer.ink",
  tool: "pen",
  gesture: "stroke",
  points: ["10,30", "130.5,50", "150,100"],
  size: 5,
  color: "red",
};
const begin = {
  op: "begin",
  command_id: "a",
  command_type: "computer.ink",
  preview: { tool: "pen", points: [] },
};
const delta = { op: "delta", command_id: "a", field: "points", append: stroke.points.slice(0, 2) };
const ready = { op: "ready", command_id: "a", command: stroke };
const batch = (updates: unknown[], seq = 9) => ({ type: "computer.commands", batch_seq: seq, updates });
const replay = () => new AppEventQueue(surface, undefined, undefined, { nextBatch: 9 });

describe("SideDive desktop drawing wire records", () => {
  it.each(["box", "rect", "line", "platter", "fill"])(
    "uses the current picture scale and origin for %s",
    (kind) => {
      expect(draw({ type: "computer." + kind, ...corners, radius: 14 })).toMatchObject({
        kind,
        rect: [-205, 175, 70, 35],
        stroke: "#ff383c",
        fill: "#334455ab",
        thickness: 1.5,
        radius: 7,
        drawingId: "a",
      });
    },
  );
  it("keeps a circle round on a non-square display", () => {
    expect(draw({ type: "computer.circle", center: [300, 200], radius: 64 })).toMatchObject({
      kind: "ring",
      rect: [-92, 228, 64, 64],
    });
  });
  it("uses an explicit ring radius in picture pixels at the same center as a desktop circle", () => {
    const ring = { op: "mark", kind: "ring", x: 375, y: 500, radius: 64, color: "#11AA88", thickness: 4 } as const;
    const mark = marker(planSchema.parse({ steps: [ring] }).steps[0], surface, "fast");
    const circle = draw({ type: "computer.circle", center: [300, 300], radius: 64 });
    expect(mark).toMatchObject({ rect: circle!.rect, points: circle!.points, color: ring.color, thickness: 4 });
  });
  it("scales the requested radius on both axes around an indexed control, even on a second screen", () => {
    const view: View = { ...surface, pictureSize: [1600, 600], elements: { "8": [100, 32, 80, 56] } };
    const ring = { op: "mark", kind: "ring", index: "8" } as const;
    expect(marker({ ...ring, radius: 64 }, view, "fast")).toMatchObject({
      rect: [-86, 188, 32, 64],
      points: [[-86, 188], [-54, 252]],
    });
    expect(marker(ring, view, "fast")?.rect).toEqual([-110, 192, 80, 56]);
  });
  it("keeps a ring specified by opposite corners independent from center-radius geometry", () => {
    expect(marker({ op: "mark", kind: "ring", x: 400, y: 700, to: [100, 300] }, surface, "fast")).toMatchObject({
      rect: [-170, 250, 120, 120],
      points: [[-50, 370], [-170, 250]],
    });
  });
  it("rejects invalid center-radius geometry without falling back to a small placeholder ring", () => {
    const ring = { op: "mark", kind: "ring", x: 125, y: 500 } as const;
    for (const radius of [0, 0.5, 101, Infinity]) {
      expect(marker({ ...ring, radius }, surface, "fast")).toBeUndefined();
    }
    expect(marker({ ...ring, radius: 100 }, surface, "fast")?.rect).toEqual([-210, 260, 100, 100]);
    expect(marker({ ...ring, x: 875, radius: 100 }, surface, "fast")).toBeUndefined();
    expect(marker({ ...ring, radius: 8 }, { ...surface, pictureSize: [0, 0] }, "fast")).toBeUndefined();
  });
  it.each([
    [10, 10, 20, [-215, 155, 20, 20]],
    [790, 590, 32, [169, 439, 32, 32]],
    [799, 1, 27, [176, 147, 27, 27]],
    [0, 599, 2, [-211, 458.5, 2, 2]],
  ] as const)("clips the vector path, preserving the centre at %i,%i", (x, y, radius, rect) => {
    for (const value of [
      { type: "computer.circle" },
      { type: "computer.arc", start_degrees: 123, end_degrees: 23 },
    ]) {
      const mark = draw({ ...value, center: [x, y], radius });
      expect(mark).toMatchObject({ clip: [surface.rect], window: 37 });
      rect.forEach((n, i) => expect(mark?.rect[i]).toBeCloseTo(n, 9));
    }
  });
  it("projects a clipped circle from the transport picture independently of the interaction scale", () => {
    const view: View = { ...surface, rect: [50,149,704,396], pictureSize: [1056,594] };
    const step = new AppEventQueue(view).command({
      type: "computer.circle", center: [842,84], radius: 117, style: { color: "#AABBCC", width: 6 },
    }).steps[0];
    const m = marker(step, view, "fast")!;
    expect(m.rect[0]).toBeCloseTo(50 + (842 - 117) / 1.5, 9);
    expect(m.rect.slice(1)).toEqual([127,156,156]);
    expect(m).toMatchObject({ kind: "ring", thickness: 4, clip: [view.rect], color: "#aabbcc" });
    expect(m.points?.[1]?.[1]).toBe(283);
  });
  it("never accepts an out-of-frame centre or an input target beyond a picture edge", () => {
    for (const center of [[800, 1], [0, 600], [-1, 4], [1.25, 10]]) {
      expect(() => draw({ type:"computer.circle", center, radius:20 })).toThrow();
    }
    for (const op of ["point","click"]) {
      expect(planSchema.safeParse({steps:[{op,x:450,y:-21}]}).success).toBe(false);
    }
    expect(planSchema.safeParse({steps:[{op:"mark",kind:"ring",x:2,y:2,radius:45,clip:[surface.rect]}]}).success).toBe(false);
  });
  it("converts arc end into signed sweep", () => {
    expect(
      draw({ type: "computer.arc", center: [300, 200], radius: 64, start_degrees: 123, end_degrees: 23 }),
    ).toMatchObject({ kind: "arc", angle: 123, sweep: -100, rect: [-92, 228, 64, 64] });
  });
  it("translates text styles on a new label", () => {
    expect(
      draw({
        type: "computer.label",
        text: "Sample",
        at: [1, 3],
        style: { text_style: "headline", color: "blue" },
      }),
    ).toMatchObject({ kind: "note", textStyle: "headline", color: "#0088ff", label: "Sample" });
  });
  it("uses integer pairs for a polyline", () => {
    expect(
      draw({
        type: "computer.polyline",
        points: [
          [10, 30],
          [150, 100],
        ],
      }),
    ).toMatchObject({
      kind: "stroke",
      brush: { kind: "polyline" },
      points: [
        [-205, 175],
        [-135, 210],
      ],
    });
  });
  it("waits for the complete stroke and keeps string ink points separate from the desktop polyline", () => {
    const stream = replay();
    expect(stream.accept(batch([begin, delta]))).toEqual([]);
    const done = stream.accept(batch([ready], 10));
    expect(done).toHaveLength(1);
    expect(marker(done[0].plan.steps[0], surface, "fast")).toMatchObject({
      kind: "stroke",
      brush: { kind: "pen", speed: 240, height: 300 },
      points: [
        [-205, 175],
        [-144.75, 185],
        [-135, 210],
      ],
      thickness: 2.5,
    });
  });
  it("keeps drawing speed private to validated ink and scales it with the picture", () => {
    const plan = new AppEventQueue(surface).command({ ...stroke, speed: 900 });
    expect(marker(plan.steps[0], surface, "deliberate")?.brush).toMatchObject({ kind: "pen", speed: 450 });
    expect(JSON.stringify(plan)).not.toContain("brush");
    const normalized = planSchema.parse(JSON.parse(JSON.stringify(plan)));
    expect(marker(normalized.steps[0], surface, "deliberate")?.brush).toBeUndefined();
    for (const fields of [
      { brush: { kind: "pen", speed: 1, height: 1, id: "spoof" } },
      { brush: { kind: "polyline" } },
      { brush: { kind: "text", size: 14 } },
      { inkSpeed: 1 },
      { polyline: true },
      { speed: 1 },
    ]) {
      expect(planSchema.safeParse({ steps: [{ ...plan.steps[0], ...fields }] }).success).toBe(false);
      expect(() =>
        draw({
          type: "computer.polyline",
          points: [
            [5, 10],
            [30, 40],
          ],
          ...fields,
        }),
      ).toThrow();
      if (!("speed" in fields)) expect(() => draw({ ...stroke, ...fields })).toThrow();
    }
  });
  it("measures pen and text sizes against picture width on a nonuniform capture", () => {
    const view: View = { ...surface, rect: [0, 0, 400, 240] };
    const queue = new AppEventQueue(view);
    const show = (command: object) => marker(queue.command(command).steps[0], view, "balanced");
    expect(show(stroke)).toMatchObject({ thickness: 2.5, brush: { speed: 240, height: 240 } });
    expect(
      show({ type: "computer.ink", tool: "text1", points: ["22,15"], text: "标题", size: 26 }),
    ).toMatchObject({
      label: "标题",
      brush: { kind: "text", size: 13 },
    });
    expect(show({ type: "computer.line", ...corners, style: { width: 5 } })?.thickness).toBe(2);
  });
  it("resolves offsets per axis and per pen, including clamping at the picture edges", () => {
    const queue = new AppEventQueue(surface);
    const apply = (input: unknown) => marker(queue.command(input).steps[0], surface, "fast")!;
    apply({ ...stroke, points: ["10,20", "100,100"] });
    expect(() => apply({ ...stroke, tool: "pen2", points: ["+5,-1"] })).toThrow();
    const second = apply({ type: "computer.ink", tool: "pen2", points: ["130,120", "140,120"] });
    expect(second.thickness).toBeCloseTo(4.18);
    const moved = apply({ type: "computer.ink", tool: "pen", points: ["+20,200", "40,-100", "-100,+600"] });
    expect(moved.color).toBe("#ff383c");
    expect(moved.thickness).toBe(2.5);
    expect(moved.points!.slice(0, 2)).toEqual([
      [-150, 260],
      [-190, 210],
    ]);
    expect(moved.points![2][0]).toBe(-210);
    expect(moved.points![2][1]).toBeCloseTo(460);
    const resumed = apply({ type: "computer.ink", tool: "pen2", points: ["+20,+20", "130,250"] });
    expect(resumed.points![0]).toEqual([-130, 230]);
  });
  it("replaces only the current held stroke, then ends it on lift", () => {
    const queue = new AppEventQueue(surface);
    const apply = (input: unknown) => marker(queue.command(input).steps[0], surface, "fast")!;
    const first = apply({ ...stroke, gesture: "hold", points: ["10,30"] });
    const separate = apply({ ...stroke, tool: "pen4", gesture: "hold" });
    expect(first.drawingId).toBeTruthy();
    expect(separate.drawingId).not.toBe(first.drawingId);
    const samePen = { type: "computer.ink", tool: "pen" };
    expect(() => apply({ ...samePen, size: 7, points: ["+80,+40"] })).toThrow();
    const last = apply({ ...samePen, gesture: "lift", points: ["+20,+20"] });
    expect(last.drawingId).toBe(first.drawingId);
    expect(last.points).toEqual([
      [-205, 175],
      [-195, 185],
    ]);
    expect(apply({ ...samePen, points: ["+20,+20"] }).drawingId).toBeUndefined();
  });
  it("does not carry an anchor over a clear, another queue, or a rejected command", () => {
    const stream = new AppEventQueue(surface);
    const relative = { ...stroke, points: ["+5,6", "10,12"] };
    expect(() => stream.command({ ...stroke, points: ["2,3", "801,600"] })).toThrow();
    expect(() => stream.command(relative)).toThrow();
    stream.command(stroke);
    expect(() => new AppEventQueue(surface).command(relative)).toThrow();
    stream.command({ type: "computer.annotations.clear" });
    expect(() => stream.command(relative)).toThrow();
  });
  it.each([
    { type: "computer.rect", ...corners, to: [0, 12] },
    { type: "computer.line", ...corners, to: corners.from },
    { type: "computer.box", ...corners, style: { stroke: "url(https://example.test/)" } },
    { type: "computer.circle", center: [800, 10], radius: 20 },
    { type: "computer.circle", center: [0, -1], radius: 10 },
    { type: "computer.circle", center: [10, 10], radius: 1.25 },
    { type: "computer.circle", center: [10, 10], radius: 0 },
    { type: "computer.arc", center: [770, 600], radius: 32, start_degrees: 0, end_degrees: 180 },
    { type: "computer.polyline", points: stroke.points },
    {
      type: "computer.polyline",
      points: [
        [1, 4],
        [1, 4],
      ],
    },
    { type: "computer.platter", ...corners, radius: -1 },
    { type: "computer.label", text: "", at: [5, 5] },
    { ...stroke, gesture: "cut" },
    { ...stroke, points: ["+2,8", "2,9"] },
    { ...stroke, points: ["1,2", "3,4", "--1,15"] },
    { ...stroke, size: 3.99 },
    { ...stroke, size: 9.01 },
    { ...stroke, speed: 0 },
    { ...stroke, speed: 10001 },
    { ...stroke, points: ["1,2", "3..4,5"] },
    { ...stroke, points: ["1,2", "3,-"] },
    {
      ...stroke,
      points: [
        [3, 5],
        [6, 9],
      ],
    },
  ])("rejects malformed, unsupported and offscreen geometries %#", (input) => {
    expect(() => draw(input)).toThrow();
  });
  it.each([
    [begin, { ...delta, append: [[3, 8]] }],
    [{ ...begin, command_type: "computer.text" }, delta],
    [begin, delta, { ...ready, command: { ...stroke, points: ["1,2", "2,3"] } }],
  ])("rejects replaced or invalid ink updates %#", (...updates) => {
    expect(() => replay().accept(batch(updates))).toThrow();
  });
});
