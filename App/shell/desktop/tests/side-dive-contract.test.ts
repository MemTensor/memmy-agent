import { employeeChat, employeeAccess } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaults,
  isShortcut,
  marker,
  nativeArgs,
  sameFrame,
  type Frame,
  type View,
} from "../src/main/side-dive/contract.js";
import { SideDivePreferencesStore, panelLocation, snap } from "../src/main/side-dive/preferences.js";
import { actionId } from "../src/main/side-dive/action-id.js";
import { colorRegions } from "../src/main/side-dive/regions.js";
import { scrollGeometry } from "../src/main/side-dive/quick.js";
import { desktopDrawing } from "../src/main/side-dive/drawing.js";
import { commandStream, parsePlan, type Connect } from "../src/main/side-dive/model-protocol.js";
import { chunks } from "../src/main/model-platform/chat-stream.js";
import { CommandDecoder } from "../src/main/side-dive/stream.js";
import { LiveAppBinding, panelWindowId } from "../src/main/side-dive/binding.js";
import { nativeExecutableTarget } from "../src/main/native-controls/native-app-resolution.js";

const view: View = {
  app: "example.app",
  window: 210,
  pid: 17,
  rect: [-990, 100, 800, 600],
  observation: "bound",
  imageSize: [1600, 1200],
  image: "data:image/png;base64,AAAA",
  text: "1 text AX532",
  elements: { "1": [14, 30, 80, 20], "2": [302, 270, 200, 60], "3": [560, 270, 120, 60] },
  controls: {
    "1": { role: "AXButton", title: "开始计时", disabled: false, press: true },
    "2": { role: "AXButton", title: "发送", disabled: false, press: true },
    "3": { role: "AXTextField", title: "收件人", disabled: false, press: false },
  },
};
const frame: Frame = {
  pid: 17,
  window: 210,
  rect: view.rect,
  generation: 4,
  time: 50,
  capturedAt: 49,
  revision: 5,
};
const first = (raw: unknown) => parsePlan(JSON.stringify(raw)).steps[0]!;

function commands(connect: Connect) {
  return commandStream({
    connect,
    signal: new AbortController().signal,
    fast: false,
    messages: () => [{ role: "user", content: "hello" }],
    parse: (line) => {
      const plan = parsePlan(line);
      return { plan, end: plan.steps[0].op === "done" };
    },
  });
}

describe("window-relative visual evidence", () => {
  it("uses picture pixels for visual guidance independently of AX, monitor and bitmap scales", () => {
    const visual: View = {
      ...view,
      pictureSize: [1200, 900],
      elements: { ...view.elements, "4": [790, 0, 10, 600] },
      scrollBars: { "4": { vertical: true, value: 0, thumb: [790, 0, 10, 40] } },
    };
    expect(scrollGeometry(visual, visual.pictureSize)?.[0]?.thumbCenter).toEqual([1193, 30]);
    const plan = desktopDrawing(visual, {
      type: "computer.circle", center: [420, 450], radius: 60, style: { color: "#0088FF", width: 6 },
    });
    expect(plan.steps[0].op).toBe("mark");
    expect(marker(plan.steps[0], visual, "fast")).toMatchObject({
      rect: [-750, 360, 80, 80], color: "#0088ff", thickness: 4,
    });
  });
  it("locates solid areas on non-square images without merging different rows or outlines", () => {
    const bitmap = Buffer.alloc(100 * 50 * 4);
    for (let y = 0; y < 50; y++)
      for (let x = 0; x < 100; x++) {
        if (y < 15 && x < 20) bitmap.set([0, 107, 255, 255], 4 * (y * 100 + x));
        if (y >= 30 && x >= 90) bitmap.set([225, 102, 20, 255], 4 * (y * 100 + x));
        if (y === 25) bitmap.set([0, 255, 0, 255], 4 * (y * 100 + x));
      }
    expect(colorRegions(bitmap, 100, 50)).toEqual([
      { color: "orange", center: [100, 150], size: [200, 300] },
      { color: "blue", center: [950, 800], size: [100, 400] },
    ]);
    expect(colorRegions(bitmap, 50, 99)).toEqual([]);
  });
  it("identifies open menu commands by their native path rather than volatile indices", () => {
    const id = (role: string, index: string, title: string, menu?: string, marked = false) =>
      actionId(first({ op: "click", index }), {
        ...view,
        elements: {},
        controls: { [index]: { role, title, menu, press: true, disabled: false, marked } },
      });
    const firstItem = id("AXMenuItem", "53", "Move", "File");
    expect(id("AXMenuItem", "58", "Move", "File", true)).toBe(firstItem);
    expect(id("AXMenuItem", "53", "Move", "Edit")).not.toBe(firstItem);
    expect(id("AXMenuItem", "53", "Save", "File")).not.toBe(firstItem);
    expect(id("AXMenuBarItem", "53", "File")).not.toBe(firstItem);
    expect(id("AXMenuBarItem", "53", "File")).toBe(id("AXMenuBarItem", "38", "File"));
    expect(id("AXMenuItem", "53", "Move")).toBe(id("AXMenuItem", "53", "Save"));
    expect(id("AXMenuItem", "53", "")).toBe(id("AXMenuItem", "53", "", "Unknown"));
  });

  it("binds repeated operations to the same native control or field", () => {
    const key = (s: unknown) => actionId(first(s), view);
    expect(key({ op: "click", index: 2 })).toBe(key({ op: "click", x: 500, y: 500, button: "left", count: 1 }));
    expect(key({ op: "click", index: 2 })).not.toBe(key({ op: "click", index: 1 }));
    expect(key({ op: "click", index: 2 })).not.toBe(key({ op: "click", index: 2, button: "right" }));
    expect(key({ op: "type", index: 3, text: "sample" })).toBe(key({ op: "set", index: 3, value: "sample" }));
    expect(key({ op: "key", key: "cmd+return" })).toBe(key({ op: "key", key: "Command+Enter" }));
  });
});

describe("SideDive protocol", () => {
  it.each([
    { op: "click", index: 1, app: "other" },
    { op: "click", index: 1, x: 2, y: 3 },
    { op: "key", key: "x", window_id: 77 },
    { op: "mark", kind: "stroke" },
    { op: "set", value: "x" },
    { op: "click", x: 0, y: 1001 },
    { op: "key", key: "shift", hold: 2001 },
    { op: "click", index: 1, hold: 2500 },
    { op: "click", count: 2, index: 1, hold: 500 },
    { op: "mark", kind: "line", index: 1 },
    { op: "mark", kind: "note", index: 3 },
    { op: "mark", kind: "fill", color: "url(remote)", index: 2 },
    { op: "shell", args: ["open"] },
    { op: "confirm" },
    { op: "click", index: -1 },
    { op: "type", text: "a", observation_id: "stale" },
    {
      steps: [
        { op: "click", index: 1 },
        { op: "click", index: 2 },
      ],
    },
    {
      steps: [
        { op: "done", text: "ok" },
        { op: "click", index: 1 },
      ],
    },
  ])("rejects unbound or ambiguous model output %#", (input) => expect(() => first(input)).toThrow());
  it("uses only the native target when a click is captioned", () => {
    const target = first({ op: "click", index: 2, label: "下一页" });
    expect(target).toEqual({ op: "click", index: "2" });
    expect(() => first({ op: "click", label: "下一页" })).toThrow();
    expect(() => first({ op: "click", index: 2, label: { approved: true } })).toThrow();
    expect(() => first({ op: "click", index: 2, label: "发送", approved: true })).toThrow();
  });
  it("converts display points and native pixels independently, even left of the main screen", () => {
    expect(marker(first({ op: "point", index: 1 }), view, "fast")?.rect).toEqual([-976, 130, 80, 20]);
    expect(
      marker(first({ op: "mark", kind: "arrow", x: 0, y: 0, to: [500, 1000] }), view, "fast")?.points,
    ).toEqual([
      [-990, 100],
      [-590, 700],
    ]);
    const click = first({ op: "click", x: 1000, y: 500, count: 1, modifiers: ["option"], hold: 150 });
    expect(nativeArgs(click, view)).toEqual({
      name: "click",
      args: {
        app: view.app,
        window_id: 210,
        observation_id: "bound",
        x: 1599,
        y: 600,
        click_count: 1,
        mouse_button: "left",
        modifiers: ["option"],
        duration_ms: 150,
      },
    });
    expect(() => nativeArgs(click, { ...view, image: undefined })).toThrow("no-pixels");
    expect(nativeArgs(first({ op: "key", key: "shift", hold: 130 }), view).args).toMatchObject({
      key: "shift",
      duration_ms: 130,
    });
  });
  it("sends plain text to the focused control and rejects unsupported edits", () => {
    const type = { op: "type", index: 3, text: "<b>你好</b>" };
    expect(() => first({ ...type, selection: { text: "old" } })).toThrow();
    expect(() => first({ ...type, format: "html" })).toThrow();
    const args = nativeArgs(first({ ...type, method: "paste" }), view).args;
    expect(args).toMatchObject({ element_index: "3", text: type.text, paste: true });
    expect(args).not.toHaveProperty("method");
    expect(nativeArgs(first(type), view).args).not.toHaveProperty("paste");
  });
  it("converts drag coordinates and scroll pages", () => {
    expect(nativeArgs(first({ op: "drag", from: [0, 100], to: [500, 1000] }), view).args).toMatchObject({
      from_x: 0,
      from_y: 120,
      to_x: 800,
      to_y: 1199,
    });
    expect(nativeArgs(first({ op: "scroll", direction: "right", pages: 0.5 }), view).args).toMatchObject({
      pages: 0.5,
      direction: "right",
    });
  });
  it("rejects lost, older, moved and restarted streams", () => {
    expect(sameFrame(frame, { ...frame, time: 100, capturedAt: 99 })).toBe(true);
    for (const patch of [
      { pid: 3 },
      { window: 99 },
      { revision: 6 },
      { generation: 8 },
      { time: 48 },
      { capturedAt: 48 },
      { rect: [0, 0, 800, 600] as Frame["rect"] },
      { revision: undefined },
    ])
      expect(sameFrame(frame, { ...frame, ...patch })).toBe(false);
    expect(sameFrame({ ...frame, revision: undefined }, frame)).toBe(false);
    expect(sameFrame(undefined, frame)).toBe(false);
  });
  it("uses complete objects across multibyte chunks, comments, escaped quotes and adjacent messages", async () => {
    const action = JSON.stringify({ op: "done", text: '确认 🧭 { } "hello" \\结束' });
    const packet = (part: string) =>
      "data: " + JSON.stringify({ choices: [{ delta: { content: part } }] }) + "\r\n\r\n";
    const bytes = new TextEncoder().encode(
      ": ping\r\n" + packet(action.slice(0, 7)) + packet(action.slice(7)) + "data: [DONE]\r\n\r\n",
    );
    const reader = new ReadableStream({
      start(c) {
        for (const b of bytes) c.enqueue(new Uint8Array([b]));
        c.close();
      },
    });
    const decoder = new CommandDecoder();
    const output: string[] = [];
    for await (const { text } of chunks(
      new Response(reader, { headers: { "content-type": "text/event-stream" } }),
      new AbortController().signal,
    ))
      output.push(...decoder.push(text));
    expect(output).toEqual([action]);
    expect([...decoder.push(action + action)]).toEqual([action, action]);
    expect([...decoder.push('{"op":"click",')]).toHaveLength(0);
    expect(decoder.complete).toBe(false);
  });
  it("streams a complete command before the response closes and cancels the reader on stop", async () => {
    const closed = vi.fn();
    const stream = new ReadableStream({
      start(c) {
        const data = { choices: [{ delta: { content: '{"op":"point","index":1}' } }] };
        c.enqueue(new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n"));
      },
      cancel: closed,
    });
    const send = vi.fn(async () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
    const it = commands(employeeChat(send));
    expect((await it.next()).value?.plan?.steps[0]).toEqual({ op: "point", index: "1" });
    await it.return?.(undefined);
    expect(closed).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });
  it.each([
    [413, "arbitrary", "size"],
    [422, "input_too_long", "size"],
    [400, "context_length_exceeded", "size"],
    [400, "unrecognized_error", "connection"],
    [503, "context_length_exceeded", "connection"],
    [400, "x".repeat(16400), "connection"],
  ] as const)("classifies bounded size errors on %s without exposing echoed text", async (status, code, reason) => {
    const send = vi.fn(async () => Response.json({ error: { code, message: "context_length_exceeded" } }, { status }));
    const it = commands(employeeChat(send));
    await expect(it.next()).rejects.toMatchObject({ reason, message: reason });
    expect(send).toHaveBeenCalledOnce();
  });
  it("refreshes an expired ticket once, never follows redirects or sends credentials over remote HTTP", async () => {
    const access = employeeAccess();
    let ticket = "1";
    const auth = vi.fn(async (rejected: boolean) => { if (rejected) ticket = "2"; return true; });
    access.tickets = { getTicket: () => ticket, refreshTicket: auth };
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"op":"done","text":"OK"}' } }] }));
    const results = [];
    for await (const step of commands(employeeChat(send, access))) results.push(step);
    expect(results).toHaveLength(1);
    expect(auth.mock.calls).toEqual([[false], [true]]);
    expect(send.mock.calls[0][1].redirect).toBe("error");
    expect(send.mock.calls.map(([, init]) => init.headers.authorization)).toEqual(["Bearer 1", "Bearer 2"]);
    const bad = commands(employeeChat(send, employeeAccess("http://unsafe.invalid")));
    await expect(bad[Symbol.asyncIterator]().next()).rejects.toMatchObject({ reason: "connection" });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("SideDive preferences and process permissions", () => {
  it("uses Option-Space for a new launcher and preserves saved or disabled shortcuts", () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-keys-"));
    try {
      const settings = new SideDivePreferencesStore(root, "account");
      expect(settings.read().shortcut).toBe("Alt+Space");
      expect(isShortcut("Alt+Space")).toBe(true);
      for (const shortcut of ["Control+Space", "Alt+F8", ""]) {
        settings.save({ ...defaults, shortcut });
        expect(new SideDivePreferencesStore(root, "account").read().shortcut).toBe(shortcut);
      }
      expect(new SideDivePreferencesStore(root, "another").read().shortcut).toBe("Alt+Space");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(["default", "fast"])("starts with thinking off and preserves preferences from %s speed", modelSpeed => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-thinking-"));
    try {
      const store = new SideDivePreferencesStore(root, "owner");
      expect(store.read().thinkingEnabled).toBe(false);
      store.save(defaults);
      const settings = { shortcut: "Alt+F8", speed: "balanced", instructions: "Short answers", position: "right" };
      writeFileSync(join(store.directory, "preferences.json"), JSON.stringify({ ...settings, modelSpeed }));
      expect(store.read()).toEqual({ ...defaults, ...settings, thinkingEnabled: false });
      store.save({ ...store.read(), thinkingEnabled: true });
      expect(new SideDivePreferencesStore(root, "owner").read()).toEqual({ ...defaults, ...settings, thinkingEnabled: true });
      expect(new SideDivePreferencesStore(root, "other").read().thinkingEnabled).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([false, true])("drops retired systemShortcuts=%s without resetting other settings", systemShortcuts => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-preferences-"));
    try {
      const store = new SideDivePreferencesStore(root, "owner");
      const settings = { ...defaults, shortcut: "Alt+F8", instructions: "Keep formatting", thinkingEnabled: true };
      store.save(settings);
      const file = join(store.directory, "preferences.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), systemShortcuts }));
      expect(store.read()).toEqual(settings);
      expect(store.read()).not.toHaveProperty("systemShortcuts");
      store.save(store.read());
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("systemShortcuts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("isolates employee preferences, invalid settings, display origins and shortcut conflicts", () => {
    const root = mkdtempSync(join(tmpdir(), "live-settings-"));
    try {
      const a = new SideDivePreferencesStore(root, "alice");
      const b = new SideDivePreferencesStore(root, "bob");
      a.save({ ...defaults, instructions: "Short answers" });
      expect(a.read().instructions).toBe("Short answers");
      expect(b.read()).toEqual(defaults);
      writeFileSync(join(a.directory, "preferences.json"), '{"shortcut":"Command+Q"}');
      expect(a.read()).toEqual(defaults);
      for (const key of ["Command+D", "Shift+A", "Space", "Control+Control+T", "Control+]"])
        expect(isShortcut(key)).toBe(false);
      expect(isShortcut("Control+Alt+Space")).toBe(true);
      const area = { x: -1440, y: 25, width: 1440, height: 875 };
      expect(panelLocation("center", area, 76)).toEqual({ x: -974, y: 26, width: 509, height: 76 });
      expect(snap(-1300, area)).toBe("left");
      expect(snap(-550, area)).toBe("center");
      expect(snap(-90, area)).toBe("right");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("pins process launch time and executable identity, refuses background launches", async () => {
    const file = nativeExecutableTarget(process.execPath);
    const resolved = { ...file, app: { appId: "a.app", platform: "darwin" as const, displayName: "A" } };
    let probe = { pid: 8, launch: 1, executable: process.execPath, accessibility: true, capture: true };
    const scanner = vi.fn(async () => resolved);
    const b = new LiveAppBinding(
      async () => probe,
      () => true,
    );
    const start = vi.fn();
    b.onObservation = start;
    b.expect("A");
    b.prefetch(scanner);
    b.expect("A");
    b.prefetch(scanner);
    b.observing("a.app");
    expect(start).not.toHaveBeenCalled();
    await b.resolve("A", scanner);
    b.observing("A");
    b.observing("b.app");
    expect(start).not.toHaveBeenCalled();
    b.observing("a.app");
    expect(start).toHaveBeenCalledExactlyOnceWith("a.app", 8);
    expect(b.matches("A", 8)).toBe(true);
    expect(b.matches("a.app", 7)).toBe(false);
    await b.resolve("a.app", scanner);
    expect(scanner).toHaveBeenCalledOnce();
    probe = { ...probe, launch: 2 };
    await expect(b.resolve("A", scanner)).rejects.toThrow("replaced");
    await expect(
      new LiveAppBinding(
        async () => undefined,
        () => true,
      ).resolve("A", scanner),
    ).rejects.toThrow();
  });
});

describe("live launcher identity", () => {
  it("consumes a private host request once and never transfers it to another binding", () => {
    const origin = new LiveAppBinding(async () => undefined, () => false);
    const other = new LiveAppBinding(async () => undefined, () => false);
    const owner = {}, request = { operation: "computer-use-call" };
    origin.markCall(request, owner);
    expect(LiveAppBinding.consumeCall(structuredClone(request), owner, origin)).toBe(false);
    expect(LiveAppBinding.consumeCall(request, owner, other)).toBe(false);
    expect(LiveAppBinding.consumeCall(request, owner, origin)).toBe(false);
    origin.markCall(request, owner);
    expect(LiveAppBinding.consumeCall(request, owner, origin)).toBe(true);
    expect(LiveAppBinding.consumeCall(request, owner, origin)).toBe(false);
  });
  it("selects only a valid CGWindowID, never a renderer or a screen", () => {
    expect(panelWindowId("window:8325:91")).toBe(8325);
    expect(panelWindowId("window:4294967295:0")).toBe(4294967295);
    for (const source of ["", "8325", "screen:12:0", "window:0:0", "window:-3:0", "window:4294967296:0", "window:1:0:2", "window:1:0\n"])
      expect(panelWindowId(source)).toBeUndefined();
  });
});
