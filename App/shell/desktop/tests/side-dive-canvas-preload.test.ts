// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { CanvasBook, canvasEnvelope, type CanvasView } from "../src/main/side-dive/canvas.js";
import { CanvasInkPlayback } from "../src/main/side-dive/canvas-stream.js";

describe("sandboxed canvas preload", () => {
  it("uses the visible tools, pointer gestures and keyboard shortcuts through the strict IPC envelope", () => {
    const book = new CanvasBook(false),
      page = book.create()!;
    const html = readFileSync(resolve("src/main/side-dive-canvas.html"), "utf8");
    document.body.innerHTML = html.split("<body>")[1].split("</body>")[0];
    const surface = document.getElementById("screen")!;
    const content = document.getElementById("content")!;
    const temp = document.getElementById("working")!;
    const pick = (id: string) => document.getElementById(id)!.click();
    const pointer = (name: string, x: number, y: number) =>
      surface.dispatchEvent(
        new PointerEvent("pointer" + name, {
          clientX: x,
          clientY: y,
          isPrimary: true,
          button: 0,
          pointerId: 1,
        }),
      );
    const key = (key: string, shiftKey = false) =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, shiftKey }));
    surface.setPointerCapture = () => {};
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 625);
    const animations = vi.fn();
    Object.defineProperty(Element.prototype, "animate", { value: animations, configurable: true });
    vi.stubGlobal("Option", function (text: string, value: string, _: boolean, selected: boolean) {
      return Object.assign(document.createElement("option"), { text, value, selected });
    });
    const bundle = buildSync({
      entryPoints: [resolve("src/preload/side-dive-canvas.cts")],
      write: false,
      bundle: true,
      target: "node22",
      platform: "node",
      format: "cjs",
      external: ["electron"],
    });
    let receive!: (event: unknown, view: CanvasView) => void;
    const display = () => receive({}, book.view(page));
    const ipcRenderer = {
      on(channel: string, fn: typeof receive) {
        expect(channel).toBe("side-dive:canvas");
        receive = fn;
      },
      send(channel: string, payload: unknown) {
        expect(channel).toBe("side-dive:canvas");
        const { action, version } = canvasEnvelope.parse(payload);
        expect(version).toBe(page.version);
        if (action.op !== "interrupt") {
          expect(book.edit(page, action)).toBe(true);
          display();
        }
      },
    };
    new Function("require", bundle.outputFiles[0].text)((name: string) => {
      if (name !== "electron") throw Error("Unexpected preload import " + name);
      return { ipcRenderer };
    });
    window.dispatchEvent(new Event("DOMContentLoaded"));
    display();
    expect(surface.dataset.tool).toBe("path");
    pointer("down", 25, 25);
    pointer("move", 32, 28);
    pointer("move", 60, 33);
    expect(temp.querySelector("path")).toBeTruthy();
    pointer("up", 80, 50);
    expect(page.strokes).toHaveLength(1);
    expect(page.strokes[0].times).toHaveLength(4);
    expect(page.snapshot().strokes[0]).not.toHaveProperty("times");
    expect(content.querySelector("path[fill]")).toBeTruthy();

    pick("select");
    pointer("down", 5, 5);
    pointer("move", 100, 5);
    pointer("move", 100, 100);
    pointer("move", 5, 100);
    pointer("up", 5, 5);
    expect(document.querySelectorAll("#selected rect")).toHaveLength(8);
    key("c");
    key("v");
    expect(page.strokes).toHaveLength(2);
    pointer("down", 50, 50);
    pointer("move", 90, 90);
    pointer("up", 150, 150);
    expect(page.strokes.at(-1)?.points[0]).toEqual([125, 125]);
    key("Escape");
    expect(page.view().selection).toBeUndefined();

    pick("erase");
    pointer("down", 35, 10);
    pointer("move", 35, 90);
    expect(content.getAttribute("mask")).toBe("url(#scrubbing)");
    pointer("up", 35, 105);
    expect(content.hasAttribute("mask")).toBe(false);
    expect(content.querySelector("mask path[fill=black]")).toBeTruthy();
    key("z");
    expect(content.querySelector("mask path[fill=black]")).toBeNull();
    key("z", true);
    expect(content.querySelector("mask path[fill=black]")).toBeTruthy();
    pointer("down", 110, 20);
    pointer("move", 110, 50);
    pointer("cancel", 110, 80);
    expect(content.hasAttribute("mask")).toBe(false);
    expect(temp.childElementCount).toBe(0);
    const playback = new CanvasInkPlayback(page, Symbol());
    playback.apply({ tool: "text1", points: ["300,250"], text: "对比" });
    display();
    expect(content.querySelector("text")?.getAttribute("fill")).toBe("#000000");
    expect(content.querySelector("text")?.getAttribute("font-weight")).toBe("400");
    page.apply({ op: "paper", color: "#101010" });
    display();
    expect(content.querySelector("text")?.getAttribute("fill")).toBe("#ffffff");
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      animations.mockClear();
      playback.apply({ tool: "pen", gesture: "hold", points: ["40,100", "440,100"], speed: 100 });
      display();
      expect(animations.mock.calls.at(-1)?.[1].duration).toBe(1000);
      clock.mockReturnValue(1250);
      playback.apply({ tool: "pen2", points: ["40,120", "440,120"], speed: 250 });
      display();
      expect(animations.mock.calls.slice(-2).map(([, opts]) => opts.duration)).toEqual([750, 400]);
      clock.mockReturnValue(1750);
      playback.apply({ tool: "pen", gesture: "lift", points: ["640,100"] });
      display();
      expect(animations).toHaveBeenLastCalledWith([{ strokeDashoffset: "0.5" }, { strokeDashoffset: "0" }], {
        duration: 750,
      });
      expect(content.querySelectorAll("mask[id^=reveal-]")).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
    playback.dispose();
  });
});
