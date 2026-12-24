import { addDisplayMarks } from "../src/main/side-dive/display-marks.js";
import { describe, expect, it, vi } from "vitest";
import { desktopPicture, desktopPictureTarget, keyboardFocusPixels, pointerPixels, sameVideoDesktop, type DesktopFrame } from "../src/main/side-dive/desktop-picture.js";
import { commandScreen, displayMark, displayMarks, displayMessages, mapDisplayInput } from "../src/main/side-dive/display-command.js";
import { decodeDisplayBatch } from "../src/main/side-dive/display-batch.js";
import { defaults } from "../src/main/side-dive/contract.js";
import { NativeCommands } from "../src/main/side-dive/native-commands.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
vi.mock("electron", () => ({ nativeImage: {} }));

const raster = {
  resize(b: Buffer, w: number, h: number) { return Buffer.alloc(w * h * 4, b[0]); },
  encode() { return "AA"; },
};
function frame(id = 1): DesktopFrame {
  return {
    topology: 12, activeDisplayID: id, generation: id, revision: 3, captureTime: 5000,
    cursorDisplayID: 2, cursorPosition: [759, -576],
    displays: [
      { displayID: 1, bounds: [0, 0, 1512, 982], size: [1280, 831], jpeg: "AQ==", captureTime: 4999 },
      { displayID: 2, bounds: [-265, -1152, 2048, 1152], size: [1280, 720], jpeg: "Ag==", captureTime: 4900 },
    ],
  };
}
function view(id = 1): DesktopObservation {
  const { layout, image } = desktopPicture(frame(id), raster)!;
  return { layout, image, current: () => true, currentLayout: () => layout,
    boundary: { inputRevision: 4, keysDown: false, buttonsDown: false } };
}
const click = { op: "click", x: 640, y: 360 } as const;

describe("continuous desktop across displays", () => {
  it("paints both displays on the same video grid, with no input in gaps", () => {
    const samples: number[][] = [];
    const { layout } = desktopPicture(frame(), { ...raster, encode(bytes, width) {
      samples.push([bytes[0], bytes[width * 720 * 4], bytes[(width * 720 + 166) * 4]]);
      return "AA";
    } })!;
    expect(samples).toEqual([[2, 18, 1]]);
    expect(layout.size).toEqual([1280, 1334]);
    expect(layout.displays.map(t => t.imageRect)).toEqual([[166, 720, 945, 614], [0, 0, 1280, 720]]);
    expect(desktopPictureTarget(layout, layout, [120, 1000])).toBeUndefined();
    expect(pointerPixels({layout})).toEqual({ x: 640, y: 360 });
    expect(sameVideoDesktop(layout, view(2).layout)).toBe(true);
    expect(sameVideoDesktop(layout, { ...layout, topology: 13 })).toBe(false);
    expect(desktopPictureTarget(layout, { ...layout, topology: 13 }, [640, 360])).toBeUndefined();
  });

  it("projects actual keyboard focus on either full screen, never a gap or a thumbnail", () => {
    const upper = { kind: "editor", bounds: [-105, -992, 320, 160] } as const;
    const lower = { kind: "editor", bounds: [160, 160, 320, 160] } as const;
    for (const id of [1, 2]) {
      const { layout } = view(id);
      expect(keyboardFocusPixels(layout, upper)?.rect).toEqual([100, 100, 299, 199]);
      expect(keyboardFocusPixels(layout, lower)?.rect).toEqual([266, 821, 465, 920]);
      expect(keyboardFocusPixels(layout, { kind: "editor", bounds: [-235, 160, 70, 40] })).toBeUndefined();
    }
    const preview = desktopPicture({ ...frame(), topology: undefined }, raster)!;
    expect(keyboardFocusPixels(preview.layout, upper)).toBeUndefined();
  });

  it("rejects an incomplete, expired or ambiguous set of captures", () => {
    for (const change of [{ jpeg: undefined }, { captureTime: 2499 }, { displayID: 1 }]) {
      const f = frame();
      expect(desktopPicture({ ...f, displays: [f.displays[0], { ...f.displays[1], ...change }] }, raster)).toBeUndefined();
    }
  });

  it("validates a proposed batch on the whole picture but only releases on the refreshed target", () => {
    const first = view(), next = view(2);
    const request = { instruction: "test", submissionID: "t", preferences: defaults, conversation: [],
      en: false, guideOnly: false, desktop: first, displayHistory: [], displayBatch: true as const };
    const steps = [click, { op: "type", text: "value" }];
    expect(decodeDisplayBatch({ op: "batch", steps }, request)).toEqual(steps);
    expect(() => decodeDisplayBatch({ op: "batch", steps: [{ ...click, x: 0, y: 1000 }] }, request)).toThrow();
    expect(commandScreen(click, first)).toBe(2);
    expect(mapDisplayInput(click, first)).toBeUndefined();
    expect(mapDisplayInput(click, next)).toMatchObject({input:{displayID:2, generation:2, x:759, y:-576}});
    const packet = JSON.stringify(displayMessages(request, "", false));
    expect(packet).toContain("imageRect");
    expect(packet).toContain("1280,720");
    expect(packet).toContain("945,614");
    expect(packet).not.toContain("previewCenter");
  });

  it("maps a label from composite pixels back to the lower screen", () => {
    const mark = displayMark(view(), { type: "computer.label", at: [266, 820], text: "test" }, defaults.speed);
    expect(mark?.label).toBe("test");
    expect(mark!.rect[0]).toBeGreaterThan(100);
    expect(mark!.rect[0]).toBeLessThan(200);
    expect(mark!.rect[1]).toBeGreaterThan(100);
    expect(mark!.rect[1]).toBeLessThan(200);
  });

  it("projects an annotation on a different display without requiring an input handoff", () => {
    for (const id of [1, 2]) {
      const v = view(id);
      const label = { type: "computer.label" as const, at: [350, 395] as [number, number], text: "Answer" };
      const marks = displayMarks(v, label, defaults.speed);
      expect(marks).toMatchObject([{ display: 2, label: "Answer" }]);
      expect(marks[0].rect[0]).toBeCloseTo(283);
      expect(marks[0].rect[1]).toBeCloseTo(-532);
      expect(displayMarks(v, { ...label, at: [20, 888] }, defaults.speed)).toEqual([]);
      expect(displayMarks({ ...v, current: () => false }, label, defaults.speed)).toEqual([]);
    }
  });
  it("projects both parts of a spanning drawing and leaves the gap non-interactive", () => {
    const v = view();
    for (const type of ["computer.rect", "computer.line", "computer.platter"] as const) {
      const marks = displayMarks(v, { type, from: [340, 670], to: [550, 798] }, defaults.speed);
      expect(marks).toMatchObject([{display: 1}, {display: 2}]);
      expect(marks[0].rect[1]).toBeLessThan(0);
      expect(marks[1].rect[1] + marks[1].rect[3]).toBeGreaterThan(0);
    }
    expect(displayMarks(v, { type: "computer.polyline", points: [[360, 100], [405, 855]] }, defaults.speed))
      .toMatchObject([{display: 1}, {display: 2}]);
    expect(mapDisplayInput({op: "move", x: 20, y: 888}, v)).toBeUndefined();
  });

  it("preserves a continuous outline beyond twelve updates without joining unrelated strokes", () => {
    const v = view();
    const line = (start: number, end: number) => displayMarks(v, { type: "computer.line",
      from: [start, 270], to: [end, 270], style: { stroke: "red", width: 3 } }, defaults.speed);
    let marks = line(100, 101);
    for (let i = 101; i < 124; i++) marks = addDisplayMarks(marks, line(i, i + 1));
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({kind: "stroke", display: 2});
    expect(marks[0].points).toHaveLength(25);
    expect(marks[0].points![0]).toEqual(line(100, 101)[0].points![0]);
    const more = line(124, 125)[0];
    for (const change of [{ display: 1 }, { drawingId: "new" }, { stroke: "blue" }, { window: 1 }, { thickness: 9 }])
      expect(addDisplayMarks(marks, [{ ...more, ...change }])).toHaveLength(2);
    expect(addDisplayMarks(marks, line(126, 128))).toHaveLength(2);
  });
  it("replaces all fragments of a named drawing together across displays", () => {
    const v = view();
    const spanning = displayMarks(v, { type: "computer.rect", drawing_id: "id", from: [380, 694], to: [420, 772] }, defaults.speed);
    const single = displayMarks(v, { type: "computer.rect", drawing_id: "id", from: [380, 630], to: [420, 692] }, defaults.speed);
    expect(addDisplayMarks(single, spanning)).toEqual(spanning);
    expect(addDisplayMarks(spanning, single)).toEqual(single);
  });

  it("keeps updates in order while switching, without using a retired image to authorize input", () => {
    const initial = view(), retired = { ...initial, current: () => false }, next = view(2);
    const queue = new NativeCommands(initial);
    queue.accept({ type: "computer.commands", batch_seq: 1, updates: [
      { op: "ready", command_id: "move", command: {type:"computer.move",x:{absolute:640},y:{absolute:360}} },
      { op: "ready", command_id: "click", command: {type:"computer.click",button:"left"} },
    ] }, retired);
    expect(() => queue.take(retired)).toThrow();
    expect(queue.take(next)?.command).toMatchObject({ op: "move", x: 640, y: 360 });
    expect(() => queue.take({ ...next, boundary: { inputRevision: 5 } })).toThrow();
  });
});
