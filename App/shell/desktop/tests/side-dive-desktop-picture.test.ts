import { detailArea, markDetail } from "../src/main/side-dive/target-detail.js";
import { colorAreas, paletteSamples, sampledAt, measureInk } from "../src/main/side-dive/color-areas.js";
import { describe, expect, it, vi } from "vitest";
import {
  keyboardFocusPixels, controlHintsInPixels, desktopPicture, scrollPanePixels, titlePixels, desktopPictureImagePoint, desktopPictureTarget, desktopPointInWindow, sameVideoDesktop, type DesktopFrame,
} from "../src/main/side-dive/desktop-picture.js";
import { defaults, type View } from "../src/main/side-dive/contract.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import { mapDisplayInput } from "../src/main/side-dive/display-command.js";

const jpeg = Buffer.from("screen").toString("base64");

function frame(): DesktopFrame {
  return {
    activeDisplayID: 2, generation: 1, revision: 3, captureTime: 81_000,
    displays: [
      { displayID: 2, bounds: [-720, -400, 720, 1200], size: [1440, 2400], jpeg, captureTime: 81_000 },
      { displayID: 1, bounds: [0, 0, 1920, 1080], size: [1920, 1080], jpeg, captureTime: 80_880 },
    ],
  };
}

function raster() {
  return {
    resize: vi.fn((_: Buffer, width: number, height: number) => Buffer.alloc(width * height * 4, 240)),
    encode: vi.fn((_: Buffer, _width: number, _height: number) => jpeg),
  };
}

describe("SideDive desktop picture", () => {
  it("keeps the single-display video grid across a canvas capture restart without reusing its input generation", () => {
    const f = frame();
    const single = { ...f, displays: f.displays.slice(0, 1), topology: 1 };
    const before = desktopPicture(single, raster())!.layout;
    const after = desktopPicture({ ...single, generation: 2 }, raster())!.layout;
    expect(after.generation).not.toBe(before.generation);
    expect(sameVideoDesktop(before, after)).toBe(true);
    expect(sameVideoDesktop(before, { ...after, topology: 2 })).toBe(false);
  });

  it("distinguishes window activation from an editor on the current display", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const bounds = [-540, -100, 360, 600] as const;
    const focus = keyboardFocusPixels(layout, { kind: "other", bounds: [...bounds], windowOnly: true });
    expect(focus).toMatchObject({ kind: "other", windowOnly: true });
    expect(keyboardFocusPixels(layout, { kind: "editor", bounds: [...bounds] })).toEqual({ kind: "editor", rect: focus!.rect });
    expect(keyboardFocusPixels(layout, { kind: "other", bounds: [10, 10, 100, 50], windowOnly: true })).toBeUndefined();
  });

  it("anchors controls in the active image only, including a negative-origin Retina panel", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const main = layout.displays.find(tile => tile.role === "main")!;
    const [x, y, w, h] = main.imageRect;
    const hints = controlHintsInPixels(layout, [
      { kind: "editor", bounds: [-540, -100, 360, 600] },
      { kind: "button", bounds: [10, 10, 100, 50] },
      { kind: "button", bounds: [-720, 90, 0, 20] },
      { kind: "button", bounds: [NaN, 70, 20, 30] },
    ])!;
    expect(hints).toHaveLength(1);
    const [kind, cx, cy, width, height] = hints[0];
    expect(kind).toBe("editor");
    expect(Math.abs(cx - (x + w / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(cy - (y + h / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(width - w / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(height - h / 2)).toBeLessThanOrEqual(1);
    expect(controlHintsInPixels(layout, [])).toBeUndefined();
  });
  it("orders live handles by picture position even when the native tree keeps its old order", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const hints = controlHintsInPixels(layout, [
      { kind: "button", bounds: [-620, 120, 120, 40] },
      { kind: "button", bounds: [-380, 0, 120, 40] },
      { kind: "editor", bounds: [-620, 0, 120, 40] },
    ])!;
    expect(hints.map(row => row[0])).toEqual(["editor", "button", "button"]);
    expect(hints[0][1]).toBeLessThan(hints[1][1]);
    expect(hints[1][2]).toBeLessThan(hints[2][2]);
    expect(hints[2][1]).toBe(hints[0][1]);
  });
  it("projects exact title candidates onto the main tile, preserving duplicates and excluding thumbnails", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const [l, t, w, h] = layout.displays[0].imageRect;
    const points = titlePixels(layout, [[0, 0], [0.5, 0.5], [0.999999, 0.999999]])!;
    expect(points).toEqual([{ x: l, y: t }, { x: l + Math.floor(w / 2), y: t + Math.floor(h / 2) },
      { x: l + w - 1, y: t + h - 1 }]);
    for (const {x, y} of points) expect(desktopPictureTarget(layout, layout, [x, y])).toMatchObject({ kind: "point", displayID: 2 });
    expect(titlePixels(layout, [[1, 0]])).toBeUndefined();
    expect(titlePixels(layout, [[0, -0.001]])).toBeUndefined();
    expect(titlePixels(layout, [[Number.NaN, 0]])).toBeUndefined();
    expect(titlePixels(layout, [])).toEqual([]);
  });

  it("clips a scroll pane on a negative-origin portrait display and excludes every thumbnail", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const [left, top, w, h] = layout.displays[0].imageRect;
    expect(scrollPanePixels(layout, [-870, -430, 1000, 1590], [-330, -140])).toEqual([left, top, left + w - 1, top + h - 1]);
    const box = scrollPanePixels(layout, [-540, -100, 360, 600], [-460, -50])!;
    for (const x of [box[0], box[2]]) for (const y of [box[1], box[3]]) {
      const hit = desktopPictureTarget(layout, layout, [x, y]);
      expect(hit?.kind).toBe("point");
      if (hit?.kind !== "point") throw Error("Not a desktop point");
      expect(hit.point[0]).toBeGreaterThanOrEqual(-540);
      expect(hit.point[0]).toBeLessThan(-180);
      expect(hit.point[1]).toBeGreaterThanOrEqual(-100);
      expect(hit.point[1]).toBeLessThan(500);
    }
    expect(scrollPanePixels(layout, [-830, -400, 190, 600], [-410, -200])).toBeUndefined();
    expect(scrollPanePixels(layout, [0, 0, 100, 200], [15, 7])).toBeUndefined();
    expect(scrollPanePixels(layout, [-670, -300, Infinity, 100], [-650, -290])).toBeUndefined();
  });

  it("keeps the whole portrait display at the top left and maps its pixels to global logical points", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const [main] = layout.displays;
    const [x, y, w, h] = main.imageRect;
    expect([x, y]).toEqual([0, 0]);
    expect(w / h).toBeCloseTo(720 / 1200);
    expect(Math.max(...layout.size)).toBe(1280);
    expect(layout.displays[1].imageRect[1]).toBeGreaterThan(h);
    expect(desktopPictureTarget(layout, layout, [x + w / 2, y + h / 2])).toEqual({
      kind: "point", displayID: 2, point: [-360, 200],
    });
    expect(desktopPointInWindow([-360, 200], [-500, 150, 200, 100])).toEqual([140, 50]);
    expect(desktopPointInWindow([-300, 250], [-500, 150, 200, 100])).toBeUndefined();
  });

  it("keeps inspect on the full active display, with fresh geometry and no mixing of scales", () => {
    const input = frame();
    const { layout: old } = desktopPicture(input, raster())!;
    const { layout: detail } = desktopPicture({ ...input, inspection: true, revision: 4 }, raster())!;
    const [,,w,h] = detail.displays[0].imageRect;
    expect(h).toBeGreaterThan(old.displays[0].imageRect[3]);
    expect(detail.size[1]).toBe(2048);
    expect(desktopPictureTarget(detail, detail, [w / 2, h / 2])).toMatchObject({ kind:"point", point:[-360,200] });
    expect(desktopPictureTarget(old, detail, [100, 90])).toBeUndefined();
    expect(desktopPictureTarget(detail, old, [100, 90])).toBeUndefined();
    expect(detail.displays.filter(d => d.role === "thumbnail")).toHaveLength(2);
  });

  it("preserves the reported display order and treats thumbnails, gaps and letterboxes as separate targets", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    const [main, first, second] = layout.displays;
    expect([main.displayID, first.displayID, second.displayID]).toEqual([2, 2, 1]);
    expect([main.role, first.role, second.role]).toEqual(["main", "thumbnail", "thumbnail"]);
    const [x, y, w, h] = second.imageRect;
    expect(desktopPictureTarget(layout, layout, [x + w / 2, y + h / 2])).toEqual({
      kind: "peek", displayID: 1,
    });
    expect(desktopPictureTarget(layout, layout, [x, y - 1])).toBeUndefined();
    expect(desktopPictureTarget(layout, layout, [0, main.imageRect[3]])).toBeUndefined();
    expect(desktopPictureTarget(layout, layout, [layout.size[0], layout.size[1]])).toBeUndefined();
  });

  it("keeps an unavailable preview selectable while requiring valid main pixels", () => {
    const input = frame();
    const r = raster();
    const { layout: expected } = desktopPicture(input, r)!;
    r.resize.mockClear();
    const { layout } = desktopPicture({
      ...input,
      displays: [
        input.displays[0],
        { ...input.displays[1], captureTime: input.captureTime + 1 },
      ],
    }, r)!;
    expect(layout.displays.map(display => display.imageRect)).toEqual(expected.displays.map(display => display.imageRect));
    expect(layout.displays.map(display => display.available)).toEqual([true, true, false]);
    expect(r.resize).toHaveBeenCalledTimes(2);
    const [x, y] = layout.displays[2].imageRect;
    expect(desktopPictureTarget(layout, layout, [x, y])).toEqual({ kind: "peek", displayID: 1 });
    expect(desktopPicture({
      ...input, displays: [{ ...input.displays[0], jpeg: undefined }, input.displays[1]],
    }, r)).toBeUndefined();
    expect(desktopPicture({
      ...input, displays: input.displays.map(display => ({ ...display, jpeg: undefined })),
    }, r)).toBeUndefined();
  });

  it("renders a later thumbnail with a pointer outline while another display is large", () => {
    const input = frame();
    const r = raster();
    const { layout } = desktopPicture({
      ...input, cursorDisplayID: 1, cursorPosition: [80, 90], captureTime: 81_020,
      displays: [input.displays[0], { ...input.displays[1], captureTime: 81_010 }],
    }, r)!;
    expect(layout.cursorDisplayID).toBe(1);
    expect(layout.cursorPosition).toEqual([80, 90]);
    const thumb = layout.displays[2];
    expect(thumb.captureTime).toBe(81_010);
    const [x, y] = thumb.imageRect;
    const [pixels, width] = r.encode.mock.calls[0];
    const start = (y * width + x) * 4;
    expect([...pixels.subarray(start, start + 4)]).toEqual([45, 56, 244, 255]);
  });

  it("fences coordinates by display generation and geometry while allowing newer pixels with the same mapping", () => {
    const { layout } = desktopPicture(frame(), raster())!;
    expect(desktopPictureTarget(layout, { ...layout, revision: layout.revision + 1 }, [0, 0])).toBeDefined();
    expect(desktopPictureTarget(layout, { ...layout, revision: layout.revision - 1 }, [0, 0])).toBeUndefined();
    expect(desktopPictureTarget(layout, { ...layout, generation: layout.generation + 1 }, [0, 0])).toBeUndefined();
    expect(desktopPictureTarget(layout, { ...layout, captureTime: layout.captureTime - 1 }, [0, 0])).toBeUndefined();
    const [main, ...thumbnails] = layout.displays;
    const changed = { ...main, bounds: [-600, -400, 720, 1200] as const };
    expect(desktopPictureTarget(layout, { ...layout, displays: [changed, ...thumbnails] }, [0, 0])).toBeUndefined();
    expect(desktopPictureImagePoint(layout, [1000, 1000])).toEqual([layout.size[0] - 1, layout.size[1] - 1]);
    expect(desktopPictureImagePoint(layout, [1000.1, 0])).toBeUndefined();
  });

  it("gives a single wide display the entire bounded image and copies its pixels to the encoded canvas", () => {
    const input = frame();
    const r = raster();
    const { image, layout } = desktopPicture({
      ...input, activeDisplayID: 1, displays: [input.displays[1]],
    }, r)!;
    expect(layout.displays).toHaveLength(1);
    expect(layout.size).toEqual([1280, 720]);
    expect(layout.displays[0].imageRect).toEqual([0, 0, 1280, 720]);
    expect(image).toBe("data:image/jpeg;base64," + jpeg);
    const [pixels, width, height] = r.encode.mock.calls[0];
    expect([width, height, pixels.length]).toEqual([1280, 720, 1280 * 720 * 4]);
    expect(pixels[0]).toBe(240);
    expect(pixels.at(-1)).toBe(240);
  });

  it("puts the preview strip on the right of a wide primary display", () => {
    const input = frame();
    const { layout } = desktopPicture({ ...input, activeDisplayID: 1 }, raster())!;
    const [main, thumbnail] = layout.displays;
    expect(thumbnail.imageRect[0]).toBeGreaterThan(main.imageRect[2]);
  });
});

describe("SideDive desktop planner", () => {
  it("sends the main display and preview mapping, then distinguishes a peek from active display input", async () => {
    const picture = desktopPicture(frame(), raster())!;
    let current = picture.layout;
    const desktop = { ...picture, current: () => true, currentLayout: () => current,
      boundary: { inputRevision: 41, keysDown: false, buttonsDown: false } };
    const rect: View["rect"] = [-460, 100, 200, 200];
    const view: View = {
      app: "org.demo", pid: 91, window: 11, observation: "bound", rect,
      image: "data:image/jpeg;base64,d2luZG93", imageSize: [400, 400],
      elements: {}, text: "", frame: { pid: 91, window: 11, rect, time: 100 },
    };
    const request: Request = {
      preferences: defaults, en: true, guideOnly: false, instruction: "Click the center shown on the left screen.",
      conversation: [], pixels: true, desktop, view, displayHistory: [], submissionID: "mock",
    };
    async function collect(command: unknown) {
      const stream = vi.fn(async function* (_messages: unknown[]) { yield { text: JSON.stringify(command) + "\n" }; });
      const items = [];
      for await (const item of displayPlanner(async () => ({ stream }))(request, new AbortController().signal)) items.push(item);
      const [messages] = stream.mock.calls[0];
      expect(JSON.stringify(messages)).toContain(desktop.image);
      expect(JSON.stringify(messages)).not.toContain(view.image);
      expect(items).toHaveLength(1);
      const click = items[0].displayCommand;
      if (click?.op !== "click") throw Error("Expected a click proposal");
      return click;
    }
    const secondary = desktop.layout.displays[2];
    const [x, y] = secondary.imageRect;
    expect(mapDisplayInput(await collect({ op: "click", x, y }), desktop)).toEqual({ peek: 1 });
    const [, , w, h] = desktop.layout.displays[0].imageRect;
    const command = await collect({ op: "click", x: Math.floor(w / 2), y: Math.floor(h / 2) });
    const mapped = mapDisplayInput(command, desktop);
    if (!mapped || !("input" in mapped)) throw Error("Missing active display input");
    expect(mapped.input).toMatchObject({ action: "click", displayID: 2, inputRevision: 41 });
    expect(mapped.input.x).toBeCloseTo(-360, -1);
    expect(mapped.input.y).toBeCloseTo(200, -1);
    current = { ...current, generation: current.generation + 1 };
    expect(mapDisplayInput(command, desktop)).toBeUndefined();
  });
});

describe("single-frame colour geometry", () => {
  function block(bytes: Buffer, x: number, y: number, w: number, h: number, rgb: number[]) {
    const [r, g, b] = rgb;
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++)
      bytes.set([b, g, r, 255], 4 * (j * 160 + i));
  }

  it.each([true, false])("reports actual ink separately from the observed background, dark ink=%s", dark => {
    const pixels = Buffer.alloc(160 * 95 * 4);
    const bg = dark ? 255 : 0, fg = 255 - bg;
    block(pixels, 5, 5, 132, 78, [bg, bg, bg]);
    block(pixels, 47, 33, 9, 12, [fg, fg, fg]);
    const surface = [dark ? "#ffffff" : "#000000", 81, 64, 132, 78] as const;
    const ink = measureInk(pixels, [10, 20, 160, 95], [surface],
      [["content", 61, 59, 40, 20], ["outside", 0, 0, 10, 10], ["missing", 112, 62, 9, 10]]);
    expect(ink).toHaveLength(1);
    expect(ink![0]).toMatchObject({ background: surface[0], foreground: dark ? "#000000" : "#ffffff" });
    expect(measureInk(pixels, [0, 0, 95, 95], [surface], [])).toBeUndefined();
  });

  it("keeps measured swatch centres and black/white contrast independent of the chosen gesture", () => {
    const pixels = Buffer.alloc(160 * 95 * 4);
    const colours = [[0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 255, 0], [0, 0, 255]];
    colours.forEach((v, i) => block(pixels, 10 + 22 * i, 25, 12, 12, v));
    const samples = paletteSamples(pixels, [25, 7, 160, 95]);
    expect(samples?.slice(0, 2)).toEqual([["#000000", 41, 38, 1, 21], ["#ffffff", 63, 38, 21, 1]]);
    expect(samples?.at(-1)).toEqual(["#0000ff", 129, 38, 2.4, 8.6]);
    expect(samples?.length).toBe(5);
    expect(paletteSamples(pixels, [0, 0, 95, 95])).toBeUndefined();
    expect(paletteSamples(pixels, [0, 0, 160, NaN])).toBeUndefined();
  });

  it.each([true, false])("measures both ends of neighbouring gradient chips, vertical=%s", vertical => {
    const pixels = Buffer.alloc(160 * 95 * 4);
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 20; j++) {
        const v = 250 - Math.floor(j * 12);
        const c = [v, Math.round(v * (1 - i * .2)), Math.round(v * (1 - i * .1))];
        block(pixels, 9 + 26 * i + (vertical ? 0 : j), 12 + (vertical ? j : 0), vertical ? 20 : 1, vertical ? 1 : 20, c);
      }
    }
    const rows = paletteSamples(pixels, [30, 10, 160, 95]);
    const chip = sampledAt(rows, 49, 32);
    expect(chip).toBeDefined();
    expect(chip![3]).toBeLessThan(2);
    expect(chip![4]).toBeLessThan(2);
    expect(chip![5]?.[0]).not.toBe(chip![5]?.[1]);
    expect(sampledAt(rows, 62, 32)).toBeUndefined();
    expect(sampledAt(rows?.map(row => [...row] as const), 49, 32)).toBeUndefined();
    expect(sampledAt(rows, 19, 22)).toBeUndefined();
  });

  it("does not mistake repeated flat stripes, a lone gradient or a transparent area for a palette", () => {
    const pixels = Buffer.alloc(160 * 95 * 4);
    for (let j = 0; j < 20; j++) block(pixels, 10, 12 + j, 22, 1, [255 - 12 * j, j * 7, 9]);
    for (let j = 0; j < 8; j++) block(pixels, 40, 8 + j * 8, 100, 5, [j * 26, 51, 95]);
    expect(paletteSamples(pixels, [0, 0, 160, 95])).toBeUndefined();
    expect(paletteSamples(Buffer.alloc(160 * 95 * 4), [0, 0, 160, 95])).toBeUndefined();
  });

  it("does not invent a palette from a group of identical dots or an isolated rectangle", () => {
    const pixels = Buffer.alloc(160 * 95 * 4);
    for (let i = 0; i < 7; i++) block(pixels, 10 + 20 * i, 18, 10, 10, [0, 170, 190]);
    block(pixels, 11, 52, 18, 22, [210, 150, 100]);
    expect(paletteSamples(pixels, [0, 0, 160, 95])).toBeUndefined();
  });

  it("checks pale surfaces without proposing them as pointer landmarks", () => {
    const pixels = Buffer.alloc(160 * 95 * 4, 255);
    block(pixels, 40, 20, 80, 50, [216, 224, 232]);
    expect(colorAreas(pixels, [0, 0, 160, 95])).toBeUndefined();
    expect(colorAreas(pixels, [0, 0, 160, 95], "surface")).toContainEqual(["#d8e0e8", 80, 45, 80, 50]);
  });

  it("returns the fill centres on the active tile including its offset, with text holes", () => {
    const pixels = Buffer.alloc(160 * 95 * 4, 255);
    block(pixels, 9, 18, 50, 32, [201, 42, 81]);
    block(pixels, 20, 29, 18, 4, [255, 255, 255]);
    block(pixels, 80, 40, 61, 40, [72, 152, 238]);
    const before = Buffer.from(pixels);
    expect(colorAreas(pixels, [25, 7, 160, 95])).toEqual([
      ["#4898ee", 135, 67, 61, 40], ["#c92a51", 59, 41, 50, 32],
    ]);
    expect(pixels.equals(before)).toBe(true);
  });

  it("ignores a decorative border, greys, single glyphs, small fragments and incomplete rasters", () => {
    const pixels = Buffer.alloc(160 * 95 * 4);
    block(pixels, 8, 14, 124, 70, [123, 20, 204]);
    block(pixels, 10, 16, 120, 66, [91, 90, 94]);
    block(pixels, 82, 41, 2, 28, [236, 122, 66]);
    expect(colorAreas(pixels, [0, 0, 160, 95])).toBeUndefined();
    expect(colorAreas(pixels, [0, 0, 128, 95])).toBeUndefined();
  });
});

describe("read-only evidence near a proposed control", () => {
  it("clamps the detail area to this tile including the outermost valid pixel", () => {
    expect(detailArea([1200, 850], [1199, 849])).toEqual({ x: 902, y: 806, width: 298, height: 44 });
    expect(detailArea([1200, 850], [1199, 849], true)).toEqual({ x: 848, y: 702, width: 352, height: 148 });
    expect(detailArea([100, 80], [0, 0])).toEqual({ x: 0, y: 0, width: 100, height: 44 });
    for (const point of [[1200, 1], [-1, 5], [5, 850], [0, NaN], [42.4, 1]])
      expect(detailArea([1200, 850], point)).toBeUndefined();
  });
  it("marks the same pixel without changing the proposed target or writing across rows", () => {
    const photo = { width: 150, height: 100, bgra: Buffer.alloc(60000, 56) };
    const at = (x: number, y: number) => photo.bgra.readUInt32LE((y * 150 + x) * 4);
    const color = at(0, 0);
    expect(markDetail(photo, 0, 50)).toBe(photo.bgra);
    expect(at(0, 50)).toBe(color);
    expect(at(0, 40)).toBe(color);
    expect(at(130, 49)).toBe(color);
    expect(at(30, 50)).toBe(color);
    expect(at(44, 17)).not.toBe(color);
    expect(at(33, 94)).not.toBe(color);
    expect(markDetail(photo, 150, 0)).toBeUndefined();
    expect(markDetail({ ...photo, width: 149 }, 1, 1)).toBeUndefined();
  });
});
