// @vitest-environment happy-dom
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildSync } from "esbuild";
import { resolve } from "node:path";
import { marker, type Mark, type View } from "../src/main/side-dive/contract.js";
import { FinishedMarks } from "../src/main/side-dive/finished-marks.js";
import { liveDrag } from "../src/main/side-dive/motion.js";
import { desktopDrawing, DesktopInkTools } from "../src/main/side-dive/drawing.js";

const view: View = {
  observation: "picture",
  app: "Example",
  pid: 12,
  window: 13,
  rect: [-320, 40, 320, 240],
  imageSize: [320, 240],
  pictureSize: [640, 480],
  elements: {},
  text: "",
};
const draw = (command: object) => marker(desktopDrawing(view, command).steps[0], view, "fast")!;
const root = document.createElement("div");
let pointer!: (event: unknown, sample?: { x: number; y: number; phase: string }) => void;
let accept!: (
  event: unknown,
  payload: { marks: Mark[]; x: number; y: number; en: boolean; version: number },
) => void;
const display = (...marks: Mark[]) => accept({}, { marks, x: -320, y: 40, en: false, version: 7 });
const send = vi.fn();
const animate = vi.fn();
const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
beforeAll(() => {
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
  vi.stubGlobal("innerWidth", 320);
  vi.stubGlobal("innerHeight", 240);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, 70.5, 16.75),
  );
  const bundle = buildSync({
    entryPoints: [resolve("src/preload/side-dive-marks.cts")],
    bundle: true,
    write: false,
    target: "node22",
    platform: "node",
    format: "cjs",
    external: ["electron"],
  });
  const module = { exports: {} as { setupMarks(root: HTMLElement): void; setupPointer(): void } };
  new Function("require", "module", bundle.outputFiles[0].text)((id: string) => {
    if (id !== "electron") throw Error("Unexpected dependency");
    return {
      ipcRenderer: {
        send,
        on(key: string, handler: typeof accept | typeof pointer) {
          if (key === "side-dive:pointer") pointer = handler as typeof pointer;
          else {
            expect(key).toBe("side-dive:marks");
            accept = handler as typeof accept;
          }
        },
      },
    };
  }, module);
  document.body.append(root);
  module.exports.setupMarks(root);
  module.exports.setupPointer();
});
afterAll(() => {
  if (originalAnimate) Object.defineProperty(Element.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(Element.prototype, "animate");
  root.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("desktop drawing overlay", () => {
  it("reports only drawings or labels inside the display and the owner's visible regions", () => {
    const box: Mark = { kind: "box", rect: [-280, 80, 80, 60], label: "", speed: "fast", window: 13 };
    const visible = (expected: boolean, ...marks: Mark[]) => {
      send.mockClear();
      display(...marks);
      expect(send).toHaveBeenCalledWith("side-dive:overlay-rendered", "marks", 7, expected);
    };
    visible(false, { ...box, rect: [500, 700, 40, 20] });
    visible(false, { ...box, clip: [] });
    visible(false, { ...box, clip: [[-100, 60, 20, 50]] });
    visible(true, { ...box, clip: [[-281, 75, 35, 50]] });
    const reply: Mark = { ...box, kind: "note", window: 0, textStyle: "body", label: "收到" };
    send.mockClear();
    display(reply);
    expect(send).toHaveBeenCalledWith("side-dive:overlay-rendered", "desktop-reply", 7, true);
    visible(false, { ...reply, clip: [[-100, 60, 20, 50]] });
    visible(true, box, { ...reply, clip: [] });
    visible(true, box, { ...reply, label: "   " });
    const cursor: Mark = { ...box, kind: "cursor" };
    visible(true, box, cursor);
    send.mockClear();
    display(cursor);
    expect(send).not.toHaveBeenCalled();
    display();
  });
  it("renders actual pointer contact independently of annotations and never intercepts a click", () => {
    const sample = (phase: string, x = 100, y = 50) => pointer({}, { phase, x, y });
    sample("move");
    const element = document.body.querySelector<HTMLElement>(".hand")!;
    try {
      expect(element.style.pointerEvents).toBe("none");
      expect(element.querySelector("svg")?.getAttribute("viewBox")).toBe("-24 -24 48 48");
      expect(element.querySelector("path")?.getAttribute("fill")).toBe("#0b806f");
      expect(root.contains(element)).toBe(false);
      expect([element.style.left, element.style.top]).toEqual(["76px", "26px"]);
      sample("down");
      expect(element.querySelector("circle")?.getAttribute("opacity")).toBe("0.44");
      sample("drag", 123.5, 76.5);
      display(draw({ type: "computer.circle", center: [80, 80], radius: 20 }));
      expect(element.isConnected).toBe(true);
      expect([element.style.left, element.style.top]).toEqual(["99.5px", "52.5px"]);
      sample("up", 143, 93);
      expect(element.querySelector("circle")?.getAttribute("opacity")).toBe("0.18");
      pointer({});
      expect(element.isConnected).toBe(false);
      expect(root.childElementCount).toBeGreaterThan(0);
    } finally {
      pointer({});
      display();
    }
  });

  it("clips completed strokes, labels and pointer hits in monitor coordinates and erases the global slot", () => {
    animate.mockClear();
    const saved: Mark & { settled: true; slot: number } = {
      ...draw({ type: "computer.ink", tool: "pen", points: ["30,40", "330,40"] }),
      clip: [[-300, 45, 100, 200], [-160, 45, 20, 200]],
      label: "线条",
      settled: true,
      slot: 6,
    };
    display(saved);
    const close = root.querySelector("button")!;
    const mask = close.parentElement!;
    expect(mask).not.toBe(root);
    expect(mask.querySelector("svg.trace")).not.toBeNull();
    expect(mask.textContent).toContain("线条");
    expect(mask.style.clipPath).toContain("M20 5h100v200h-100Z M160 5h20v200h-20Z");
    expect(animate).not.toHaveBeenCalled();
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 40, clientY: 21 }));
    expect(close.classList.contains("visible")).toBe(true);
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 140, clientY: 21 }));
    expect(close.classList.contains("visible")).toBe(false);
    close.click();
    expect(send).toHaveBeenCalledWith("side-dive:erase", 7, 6);
    display({ ...saved, clip: [] } as Mark);
    expect(root.childElementCount).toBe(0);
  });
  it("does not restart a finished ordinary stroke on each moving-window projection", async () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "getTotalLength");
    Object.defineProperty(Element.prototype, "getTotalLength", { configurable: true, value: () => 160 });
    const stroke = marker({ op: "mark", kind: "stroke", points: [[125, 250], [625, 250]] }, view, "deliberate")!;
    let rect = view.rect;
    const history = new FinishedMarks({
      current: () => true, display: () => 1,
      inspect: async () => [{ pid: view.pid, window: view.window, launch: 1, rect, visible: [rect] }],
      draw: marks => display(...marks),
    });
    try {
      animate.mockClear();
      history.show([stroke]);
      expect(animate).toHaveBeenCalledTimes(1);
      history.remember([stroke], view);
      await Promise.resolve();
      await Promise.resolve();
      animate.mockClear();
      for (const x of [-315, -311, -310]) {
        rect = [x, 40, 320, 240];
        await history.refresh();
      }
      expect(root.querySelector("polyline")?.getAttribute("points")).toBe("50,60 210,60");
      expect(animate).not.toHaveBeenCalled();
      expect(stroke).not.toHaveProperty("settled");
    } finally {
      history.clear();
      if (original) Object.defineProperty(Element.prototype, "getTotalLength", original);
      else Reflect.deleteProperty(Element.prototype, "getTotalLength");
    }
  });
  it("sets the complete vector path immediately regardless of cursor speed", () => {
    animate.mockClear();
    display({
      ...draw({
        type: "computer.polyline",
        points: [
          [30, 40],
          [330, 40],
        ],
      }),
      speed: "deliberate",
    });
    expect(root.querySelector("polyline")?.getAttribute("points")).toBe("15,20 165,20");
    expect(animate).not.toHaveBeenCalled();
  });
  it("uses the requested ink speed, pressure and distance independently of the mouse", () => {
    animate.mockClear();
    const pen = { type: "computer.ink", tool: "pen", points: ["30,40", "330,40"] };
    display(draw({ ...pen, speed: 100 }), draw({ ...pen, speed: 500, color: "blue" }));
    expect(animate.mock.calls.map(([, o]) => o.duration)).toEqual([750, 150]);
    const paths = root.querySelectorAll("g > path");
    expect(paths[0].getAttribute("fill")).toBe("AccentColor");
    expect(paths[1].getAttribute("fill")).toBe("#0088ff");
    expect(paths[0].getAttribute("d")).not.toBe(paths[1].getAttribute("d"));
    expect(root.querySelectorAll("mask")).toHaveLength(2);
    display(draw({ ...pen, points: ["30,40"] }));
    expect(Number(root.querySelector("circle")?.getAttribute("r"))).toBeGreaterThan(0);
    expect(animate).toHaveBeenCalledTimes(2);
  });
  it("removes the temporary reveal mask when playback finishes", () => {
    const motion = new EventTarget();
    animate.mockReturnValueOnce(motion);
    display(draw({ type: "computer.ink", tool: "pen", points: ["30,40", "330,40"] }));
    const stroke = root.querySelector("g > path")!;
    expect(stroke.hasAttribute("mask")).toBe(true);
    motion.dispatchEvent(new Event("finish"));
    expect(stroke.hasAttribute("mask")).toBe(false);
    expect(root.querySelector("mask")).toBeNull();
  });
  it("continues an active pen at the played distance when the overlay is rebuilt", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      const tools = new DesktopInkTools();
      const apply = (props: object) =>
        marker(
          desktopDrawing(view, { type: "computer.ink", tool: "pen", ...props }, tools).steps[0],
          view,
          "fast",
        )!;
      const held = apply({ gesture: "hold", points: ["30,40", "330,40"], speed: 100 });
      animate.mockClear();
      display(held);
      clock.mockReturnValue(1375);
      display(held);
      expect(animate).toHaveBeenLastCalledWith([{ strokeDashoffset: "0.5" }, { strokeDashoffset: "0" }], {
        duration: 375,
      });
      clock.mockReturnValue(2000);
      display(held);
      expect(animate).toHaveBeenCalledTimes(2);
      display(apply({ gesture: "lift", points: ["430,40"] }));
      expect(animate).toHaveBeenLastCalledWith([{ strokeDashoffset: "0.25" }, { strokeDashoffset: "0" }], {
        duration: 250,
      });
    } finally {
      clock.mockRestore();
    }
  });
  it("places an independent label at its top left without a hint bubble or a platter", () => {
    display(draw({ type: "computer.label", at: [122, 104], text: "中文标注" }));
    const label = root.querySelector<HTMLElement>(".hint")!;
    expect(label.textContent).toBe("中文标注");
    expect(label.dataset.style).toBe("body");
    expect(parseFloat(label.style.left)).toBeCloseTo(61);
    expect(parseFloat(label.style.top)).toBeCloseTo(52);
    expect(label.style.background).toBe("transparent");
    expect(label.style.boxShadow).toBe("none");
    expect(root.querySelectorAll("rect")).toHaveLength(0);
  });
  it("keeps the same anchored reply for desktop text with or without its own platter", () => {
    const text = { ...draw({ type: "computer.label", at: [122, 104], text: "示例", style: { color: "white" } }), window: 0, replyId: 12 };
    const plate = { ...draw({ type: "computer.platter", from: [100, 100], to: [200, 150] }), window: 0 };
    display(text);
    const label = root.querySelector<HTMLElement>(".hint")!;
    expect(label.hasAttribute("data-desktop-text")).toBe(true);
    expect(label.querySelector(".reply-message")?.textContent).toBe("示例");
    expect(label.querySelector(".reply-portrait use")?.getAttribute("href")).toBe("#memmy-reader");
    expect(parseFloat(label.style.left)).toBeCloseTo(61);
    expect(parseFloat(label.style.top)).toBeCloseTo(52);
    display(plate, text);
    expect(root.querySelector(".memmy-reply")).toBe(label);
    expect(root.querySelector<SVGGElement>(".trace g")!.style.visibility).toBe("hidden");
    expect(root.querySelectorAll(".remove")).toHaveLength(0);
    root.querySelector<HTMLButtonElement>(".reply-close")!.click();
    expect(send).toHaveBeenLastCalledWith("side-dive:close-reply", 7, 1, 0);
    display({ ...plate, rect: [120, 340, 10, 10] }, text);
    expect(root.querySelector<SVGGElement>(".trace g")!.style.visibility).not.toBe("hidden");
    expect(root.querySelector(".hint[data-desktop-text]")?.textContent).toBe("示例");
    display({ ...plate, rect: [-270, 90, 240, 146] }, text);
    expect(root.querySelector<SVGGElement>(".trace g")!.style.visibility).not.toBe("hidden");
  });
  it("only folds a closely fitted, adjacent desktop fill into a reply", () => {
    const text = { ...draw({ type: "computer.label", at: [122, 104], text: "示例" }), window: 0 };
    const fill = { ...draw({ type: "computer.fill", from: [100, 100], to: [240, 150] }), window: 0 };
    const visible = () => root.querySelector<SVGGElement>(".trace g")!.style.visibility !== "hidden";
    display(fill, text);
    expect(visible()).toBe(false);
    display({ ...fill, rect: [-270, 90, 240, 146] }, text);
    expect(visible()).toBe(true);
    display({ ...fill, window: 13 }, text);
    expect(visible()).toBe(true);
    display(fill, draw({ type: "computer.circle", center: [80, 80], radius: 20 }), text);
    expect(visible()).toBe(true);
    expect(root.querySelectorAll(".remove")).toHaveLength(2);
    expect(root.querySelectorAll(".reply-close")).toHaveLength(1);
    display(fill, { ...text, window: 13 });
    expect(visible()).toBe(true);
    expect(root.querySelector(".memmy-reply")).toBeNull();
  });
  it("closes the full bordered card with its reply on timeout, retaining the nearby drawing", () => {
    display();
    vi.useFakeTimers();
    try {
      const plate = { ...draw({ type: "computer.rect", from: [80, 80], to: [400, 180],
        style: { fill: "white", stroke: "black" } }), window: 0 };
      const text = { ...draw({ type: "computer.label", at: [140, 102], text: "收到" }), window: 0, replyId: 18 };
      const ring = draw({ type: "computer.circle", center: [40, 40], radius: 20 });
      display(plate, text, ring);
      expect(root.querySelector<SVGGElement>(".trace g")!.style.visibility).toBe("hidden");
      expect(root.querySelectorAll(".remove")).toHaveLength(1);
      const close = root.querySelector<HTMLButtonElement>(".reply-close")!;
      expect(close.classList.contains("visible")).toBe(false);
      window.dispatchEvent(new MouseEvent("pointerdown", { clientX: 10, clientY: 10 }));
      expect(close.classList.contains("visible")).toBe(true);
      document.dispatchEvent(new MouseEvent("mouseleave"));
      expect(close.classList.contains("visible")).toBe(false);
      send.mockClear();
      vi.advanceTimersByTime(6000);
      expect(send).toHaveBeenCalledExactlyOnceWith("side-dive:close-reply", 7, 1, 0);
      display(ring);
      expect(root.querySelector(".memmy-reply, .trace rect")).toBeNull();
      expect(root.querySelector(".trace ellipse")).not.toBeNull();
    } finally {
      display();
      vi.useRealTimers();
    }
  });
  it("keeps each reading deadline across mark repaints and closes only the latest displayed slot", () => {
    display();
    vi.useFakeTimers();
    try {
      const text = { ...draw({ type: "computer.label", at: [122, 104], text: "收到" }), window: 0, replyId: 42 };
      const ring = draw({ type: "computer.circle", center: [80, 80], radius: 20 });
      send.mockClear();
      display(text);
      vi.advanceTimersByTime(4000);
      accept({}, { marks: [ring, text], x: -320, y: 40, en: false, version: 8 });
      expect(send).toHaveBeenLastCalledWith("side-dive:overlay-rendered", "desktop-reply", 8, true);
      send.mockClear();
      vi.advanceTimersByTime(1999);
      expect(send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(send).toHaveBeenCalledExactlyOnceWith("side-dive:close-reply", 8, 1);
      display(ring);
      vi.advanceTimersByTime(120_000);
      expect(send.mock.calls.filter(([channel]) => channel === "side-dive:close-reply")).toHaveLength(1);
    } finally {
      display();
      vi.useRealTimers();
    }
  });
  it("projects ink text with its own system font size and line spacing", () => {
    const ink = draw({ type: "computer.ink", tool: "text1", size: 36, points: ["100,100"], text: "手写文字" });
    display(ink);
    const label = root.querySelector<HTMLElement>(".hint")!;
    expect(label.style.fontSize).toBe("18px");
    expect(label.style.fontWeight).toBe("400");
    expect(label.style.lineHeight).toBe("1.08");
    expect(label.style.background).toBe("transparent");
    expect(parseFloat(label.style.left)).toBeCloseTo(50);
    expect(parseFloat(label.style.top)).toBeCloseTo(50);
    display({ ...ink, window: 0 });
    expect(root.querySelector(".memmy-reply")).toBeNull();
    expect(root.querySelector(".hint")?.textContent).toBe("手写文字");
  });
  it("uses fractional label dimensions for the screen edge and sends only the displayed erase handle", () => {
    display(
      draw({
        type: "computer.label",
        at: [639, 479],
        text: "边界",
        style: { color: "blue", text_style: "title1" },
      }),
    );
    const label = root.querySelector<HTMLElement>(".hint")!;
    expect(label.dataset.style).toBe("title1");
    expect(parseFloat(label.style.left)).toBe(249.5);
    expect(parseFloat(label.style.top)).toBe(223.25);
    root.querySelector<HTMLButtonElement>(".remove")!.click();
    expect(send).toHaveBeenLastCalledWith("side-dive:erase", 7, 0);
  });
  it("keeps a control's ordinary guidance in a separate hint", () => {
    display({ kind: "box", rect: [-240, 100, 50, 16], label: "点击这里", speed: "fast", window: 13 });
    const label = root.querySelector<HTMLElement>(".hint")!;
    expect(label.dataset.style).toBeUndefined();
    expect(label.style.background).toBe("");
    expect(parseFloat(label.style.left)).toBe(69.75);
    expect(parseFloat(label.style.top)).toBe(91);
  });
  it("insets stroked desktop rectangles and constrains the stroke to half the short side", () => {
    display(draw({ type: "computer.rect", from: [40, 60], to: [120, 80], style: { width: 40 } }));
    const rect = root.querySelector("rect")!;
    expect(["x", "y", "width", "height", "stroke-width"].map((k) => Number(rect.getAttribute(k)))).toEqual([
      22.5, 32.5, 35, 5, 5,
    ]);
  });
  it("uses a two-point default outline for a circle, keeping the requested outer radius", () => {
    display(draw({ type: "computer.circle", center: [160, 100], radius: 32 }));
    const oval = root.querySelector("ellipse")!;
    expect(["cx", "cy", "rx", "ry", "stroke-width"].map((k) => Number(oval.getAttribute(k)))).toEqual([
      80, 50, 15, 15, 2,
    ]);
  });
  it("clips a round path to its own window without flattening it or hiding the erase button", () => {
    const smaller: View = { ...view, rect: [-270, 100, 200, 150], pictureSize: [400, 300] };
    const step = desktopDrawing(smaller, { type: "computer.circle", center: [22, 14], radius: 46 }).steps[0];
    display(marker(step, smaller, "fast")!);
    const oval = root.querySelector("ellipse")!;
    expect(["cx", "cy", "rx", "ry"].map(k => Number(oval.getAttribute(k)))).toEqual([61, 67, 22, 22]);
    const mask = root.firstElementChild as HTMLElement;
    expect(mask.style.clipPath).toContain("M50 60h200v150h-200Z");
    const erase = mask.querySelector<HTMLButtonElement>(".remove")!;
    expect(parseFloat(erase.style.left)).toBeGreaterThanOrEqual(50);
    expect(parseFloat(erase.style.top)).toBeGreaterThanOrEqual(60);
    erase.click();
    expect(send).toHaveBeenCalledWith("side-dive:erase", 7, 0);
  });
  it("renders an explicit ring radius with the same inset as a vector circle and preserves custom paint", () => {
    const ring = marker(
      { op: "mark", kind: "ring", x: 250, y: 500, radius: 72, color: "#AAEEFF", thickness: 6 },
      view,
      "fast",
    )!;
    display(ring);
    const oval = root.querySelector("ellipse")!;
    expect(["cx", "cy", "rx", "ry", "stroke-width"].map((k) => Number(oval.getAttribute(k)))).toEqual([
      80, 120, 33, 33, 6,
    ]);
    expect(oval.parentElement?.getAttribute("stroke")).toBe("#AAEEFF");
  });
  it("keeps filled regions solid and leaves their border unstroked unless specified", () => {
    display(draw({ type: "computer.fill", from: [40, 60], to: [120, 80], style: { color: "#acbdce" } }));
    const fill = root.querySelector("rect")!;
    expect(fill.getAttribute("fill")).toBe("#acbdce");
    expect(fill.getAttribute("fill-opacity")).toBe("1");
    expect(fill.getAttribute("stroke-width")).toBe("0");
  });
});
describe("live drag overlay", () => {
  const held = () => {
    const cursor = marker({
      op: "drag", from: [100, 100], via: [[500, 100]], to: [500, 500],
    }, view, "fast")!;
    return { ...cursor, motion: liveDrag(cursor)!.motion, contact: { start: performance.timeOrigin + 1000 } };
  };
  it("uses the same hold, sampled waypoints and phase on secondary-display redraw", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1004);
    try {
      animate.mockClear();
      const cursor = held();
      display(cursor);
      expect(animate).toHaveBeenCalledTimes(1);
      const track = [
        { offset: 0, transform: "translate(-128px,-96px)" },
        { offset: 1/6, transform: "translate(-128px,-96px)" },
        { offset: 2/6, transform: "translate(-127px,-96px)" },
        { offset: 3/6, transform: "translate(-63.5px,-96px)" },
        { offset: 4/6, transform: "translate(0px,-96px)" },
        { offset: 5/6, transform: "translate(0px,-48px)" },
        { offset: 1, transform: "translate(0px,0px)" },
      ];
      expect(animate).toHaveBeenLastCalledWith(track, { duration: 48, delay: -4, easing: "linear" });
      clock.mockReturnValue(1021);
      display(cursor);
      expect(animate).toHaveBeenLastCalledWith(track, { duration: 48, delay: -21, easing: "linear" });
      clock.mockReturnValue(1060);
      display({ ...cursor, motion: undefined, contact: { ...cursor.contact, release: performance.timeOrigin + 1050 } });
      expect(animate).toHaveBeenCalledTimes(2);
    } finally {
      display();
      clock.mockRestore();
    }
  });
  it("leaves the pointer at the destination when motion is reduced", () => {
    const reduced = vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    try {
      animate.mockClear();
      display(held());
      expect(animate).not.toHaveBeenCalled();
      expect(root.querySelector(".hand svg")?.getAttribute("viewBox")).toBe("-8 -8 28 28");
      expect(root.querySelector(".hand path")?.getAttribute("fill")).toBe("#173d38");
      expect(root.querySelector<HTMLElement>(".hand")?.style.left).toBe("152px");
      expect(root.querySelector<HTMLElement>(".hand")?.style.top).toBe("112px");
    } finally {
      display();
      reduced.mockRestore();
    }
  });
});
