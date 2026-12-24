import { employeeChat } from "./managed-model-fixture.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { CanvasBook, drawCommand, canvasEnvelope, type CanvasAction } from "../src/main/side-dive/canvas.js";
import { drawPlan, renderDrawing } from "../src/main/side-dive/canvas-plan.js";
import { defaults } from "../src/main/side-dive/contract.js";
import { LiveAppBinding } from "../src/main/side-dive/binding.js";
import { nativeExecutableTarget } from "../src/main/native-controls/native-app-resolution.js";

const line: CanvasAction = {
  op: "ink",
  kind: "arrow",
  points: [
    [100, 150],
    [600, 150],
  ],
  color: "#006699",
};
const text: CanvasAction = { op: "ink", kind: "text", points: [[100, 440]], text: "起点" };
afterEach(() => vi.useRealTimers());
describe("separate drawing surfaces", () => {
  it("has no desktop, shell or system clipboard commands in the drawing protocol", () => {
    for (const action of [
      { op: "click", x: 1, y: 2 },
      { op: "paste" },
      { op: "clipboard" },
      { op: "observe", app: "test" },
      { op: "clear" },
      { ...line, app: "com.example" },
      {
        ...line,
        points: [
          [1001, 42],
          [0, 0],
        ],
      },
      {
        ...line,
        points: [
          [1, 720],
          [0, 0],
        ],
      },
      { ...line, color: "url(http://invalid)" },
      { ...line, width: -1 },
      { ...text, text: "" },
    ]) {
      expect(drawCommand.safeParse(action).success).toBe(false);
    }
    expect(canvasEnvelope.safeParse({ version: 0, action: { op: "paste" } }).success).toBe(true);
    expect(canvasEnvelope.safeParse({ version: -1, action: { op: "paste" } }).success).toBe(false);
  });
  it("keeps canvases, undo history, and the clipboard scoped to this book", () => {
    const a = new CanvasBook(false),
      b = new CanvasBook(false),
      one = a.create()!,
      two = a.create()!;
    expect(one.apply(line)).toBe(true);
    expect(a.edit(one, { op: "cut", id: 1 })).toBe(true);
    expect(a.edit(two, { op: "paste" })).toBe(true);
    expect(two.strokes[0].points[0]).toEqual([114, 164]);
    expect(one.strokes).toEqual([]);
    expect(one.apply({ op: "undo" })).toBe(true);
    expect(one.strokes[0].points[0]).toEqual([100, 150]);
    expect(b.edit(b.create()!, { op: "paste" })).toBe(false);
    expect(b.edit(one, { op: "clear" })).toBe(false);
    expect(a.select(19)).toBeUndefined();
    expect(a.selected).toBe(two);
    a.clear();
    expect(a.count).toBe(0);
    expect(a.edit(a.create()!, { op: "paste" })).toBe(false);
  });
  it("moves a complete vector as one object and replaces only a known layer", () => {
    const board = new CanvasBook(false).create()!;
    board.apply(line);
    expect(board.apply({ op: "move", id: 1, from: [0, 0], to: [800, 625] })).toBe(true);
    expect(board.strokes[0].points).toEqual([
      [500, 625],
      [1000, 625],
    ]);
    expect(board.apply({ ...text, replace: 3 })).toBe(false);
    expect(board.apply({ ...text, replace: 1 })).toBe(true);
    expect(board.strokes).toEqual([{ ...text, id: 1 }]);
    board.apply({ op: "paper", color: "#445566" });
    board.apply({ op: "clear" });
    expect(board.strokes).toEqual([]);
    expect(board.apply({ op: "undo" })).toBe(true);
    expect(board.view().color).toBe("#445566");
    board.apply({ op: "erase", id: 1 });
    expect(board.apply({ op: "redo" })).toBe(false);
  });
  it("streams more than ten objects into one undo group and keeps user additions intact", async () => {
    const page = new CanvasBook(false).create()!;
    page.apply(line);
    const signal = new AbortController().signal;
    const response =
      Array.from({ length: 20 }, (_, i) => JSON.stringify({ ...text, text: "label " + i })).join("\n") +
      "\n" +
      JSON.stringify({ op: "done", text: "Done" });
    const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.messages[1].content).not.toContain("image_url");
      expect(body.messages[1].content).not.toContain("observationID");
      expect(body.messages[1].content).not.toContain("test-ticket");
      expect(body.stream).toBe(true);
      return Response.json({ choices: [{ message: { content: response } }], usage: { total_tokens: 87 } });
    });
    const stream = drawPlan({
      page,
      signal,
      instruction: "在画布上加二十条标签",
      preferences: defaults,
      en: false,
      connect: employeeChat(send),
    });
    const change = vi.fn(),
      usage = vi.fn();
    await expect(renderDrawing(page, stream, signal, () => true, change, usage)).resolves.toBe("Done");
    expect(send).toHaveBeenCalledOnce();
    expect(change).toHaveBeenCalledTimes(20);
    expect(usage).toHaveBeenCalledWith(87);
    expect(page.strokes).toHaveLength(21);
    page.apply({ op: "undo" });
    expect(page.strokes).toHaveLength(1);
    page.apply({ op: "redo" });
    expect(page.strokes).toHaveLength(21);
  });
  it.each(["stop", "manual", "identity"])("never draws a late continuation after %s", async (reason) => {
    const page = new CanvasBook(false).create()!;
    const abort = new AbortController();
    let active = true;
    async function* stream() {
      yield { plan: drawCommand.parse(line) };
      if (reason === "stop") abort.abort();
      if (reason === "manual") page.apply(text);
      if (reason === "identity") active = false;
      yield { plan: drawCommand.parse(line) };
    }
    await expect(
      renderDrawing(
        page,
        stream(),
        abort.signal,
        () => active,
        () => {},
        () => {},
      ),
    ).rejects.toThrow();
    expect(page.strokes.map((s) => s.kind)).toEqual(reason === "manual" ? ["arrow", "text"] : ["arrow"]);
  });
});
describe("short-lived worker and metadata preparation", () => {
  it("only overlaps installation lookup and still probes identity on every use", async () => {
    const file = nativeExecutableTarget(process.execPath);
    const scan = vi.fn(async (name: string) => ({
      ...file,
      app: { appId: "org.example." + name, displayName: name, platform: "darwin" as const },
    }));
    let launch = 4;
    const probe = vi.fn(async () => ({
      pid: 11,
      launch,
      executable: process.execPath,
      accessibility: true,
      capture: true,
    }));
    const live = new LiveAppBinding(probe, () => false);
    for (const name of ["Source", "Source", "Destination", "Third"]) live.expect(name);
    expect(scan).not.toHaveBeenCalled();
    live.prefetch(scan);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(probe).not.toHaveBeenCalled();
    await live.resolve("Source", scan);
    await live.resolve("Destination", scan);
    expect(scan).toHaveBeenCalledTimes(2);
    launch = 7;
    await expect(live.resolve("Destination", scan)).rejects.toThrow("replaced");
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it("does not accept an expired or failed speculative lookup", async () => {
    vi.useFakeTimers();
    const file = nativeExecutableTarget(process.execPath);
    const scan = vi.fn(async (name: string) => ({
      ...file,
      app: { appId: name, displayName: name, platform: "darwin" as const },
    }));
    const live = new LiveAppBinding(
      async () => ({ pid: 15, launch: 12, executable: process.execPath, accessibility: true, capture: true }),
      () => false,
    );
    live.expect("A");
    live.prefetch(scan);
    vi.advanceTimersByTime(2501);
    await live.resolve("A", scan);
    expect(scan).toHaveBeenCalledTimes(2);
    live.expect("B");
    live.prefetch(async () => {
      throw Error("temporary");
    });
    await live.resolve("B", scan);
    expect(scan).toHaveBeenCalledTimes(3);
  });
});
