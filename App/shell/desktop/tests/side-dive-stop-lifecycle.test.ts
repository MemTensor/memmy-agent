import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { SIDE_DIVE_IPC } from "@memmy/desktop-interface";
import type { PanelState } from "../src/main/side-dive/contract.js";
import type { SideDiveHost } from "../src/main/side-dive/host.js";

// Lifecycle fixtures simulate a panel that has already passed the frame test.
vi.mock("../src/main/side-dive/desktop-check.js", () => ({ checkDesktop: async () => "verified" }));

const area = { x: 0, y: 0, width: 1400, height: 900 };
// The host validates that the helper exists before calling the mocked watcher.
const binary = process.execPath;
class Panel extends EventEmitter {
  visible = false;
  minimized = false;
  destroyed = false;
  url = "";
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(), send: vi.fn(), mainFrame: {}, getURL: () => this.url,
    isCrashed: () => false,
  });
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setContentProtection = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  setBounds() {}
  getBounds() { return area; }
  getMediaSourceId() { return "window:7:0"; }
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
  isDestroyed() { return this.destroyed; }
  isFocused() { return this.visible; }
  focus() {}
  show() { this.visible = true; this.emit("show"); }
  showInactive = vi.fn(() => { this.visible = true; });
  hide() { this.visible = false; this.emit("hide"); }
  destroy() { this.destroyed = true; this.emit("closed"); }
  async loadFile(path: string, options?: { hash?: string }) {
    this.url = pathToFileURL(path).href + (options?.hash ? "#" + options.hash : "");
  }
  lastState() {
    return this.webContents.send.mock.calls.filter(([name]) => name === "side-dive:state").at(-1)?.[1];
  }
}

it.runIf(process.platform === "darwin")("owns the stop chord only during work in the live account and visible window", async () => {
  const userData = mkdtempSync(join(tmpdir(), "side-dive-stop-"));
  const bindings = new Map<string, () => void>();
  const actions = new Map<string, (event: object) => Promise<void>>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (name: string, fn: (event: object) => Promise<void>) => actions.set(name, fn),
    removeHandler: (name: string) => actions.delete(name),
  });
  const powerMonitor = new EventEmitter();
  const key = "Command+Shift+.";
  const display = { id: 1, bounds: area, workArea: area };
  const trusted = {};
  const globalShortcut = {
    isRegistered: (name: string) => bindings.has(name),
    register: (name: string, action: () => void) => {
      if (bindings.has(name)) return false;
      bindings.set(name, action);
      return true;
    },
    unregister: (name: string) => bindings.delete(name),
  };
  vi.doMock("electron", () => ({
    ipcMain, powerMonitor, globalShortcut, BrowserWindow: Panel,
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display,
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class { start() {} async active() {} clear() {} dispose() {} },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ dispose() {} }) }));
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    let employeeId = "a", revision = 0;
    const options = {
      userData, binary,
      owner: () => ({ employeeId, enterpriseId: "test", serverUrl: "https://example.test" }),
      config: () => ({
        agents: [{ id: "assistant" }],
        modelProxy: { baseUrl: "https://example.test/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
      }),
      speech: { getTicket: () => null, refreshTicket: async () => false },
      trusted: (e: object) => e === trusted, language: () => "en", revision: () => revision,
      controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
    } as unknown as ConstructorParameters<typeof SideDiveHost>[0];
    host = new SideDiveHost(options);
    const current = host as unknown as {
      windows: { panel: Panel; update(s: PanelState): void };
      runner: { state: PanelState; stop(): void };
    };
    const start = async () => {
      await actions.get(SIDE_DIVE_IPC.open)!(trusted);
      const { windows, runner } = current;
      const panel = windows.panel;
      const step = (patch: Partial<PanelState>) => windows.update({ ...runner.state, ...patch });
      expect(bindings.has(key)).toBe(false);
      step({ listening: true });
      expect(bindings.has(key)).toBe(false);
      step({ phase: "acting", busy: true });
      expect(panel.lastState().stopShortcut).toBe(true);
      expect(bindings.has(key)).toBe(true);
      return { panel, step, callback: bindings.get(key)!, stop: vi.spyOn(runner, "stop") };
    };

    const first = await start();
    first.panel.hide();
    expect(bindings.has(key)).toBe(false);
    first.panel.show();
    expect(bindings.has(key)).toBe(true);
    first.panel.minimized = true;
    first.panel.emit("minimize");
    expect(bindings.has(key)).toBe(false);
    first.panel.minimized = false;
    first.panel.emit("restore");
    const restored = bindings.get(key)!;
    first.callback();
    expect(first.stop).not.toHaveBeenCalled();
    restored();
    expect(first.stop).toHaveBeenCalledOnce();
    expect(bindings.has(key)).toBe(false);
    expect(first.panel.lastState().stopShortcut).toBeUndefined();
    first.step({ phase: "thinking", busy: true });
    ipcMain.emit("side-dive:panel", {
      sender: first.panel.webContents, senderFrame: first.panel.webContents.mainFrame,
    }, "hide");
    expect(first.panel.destroyed).toBe(true);
    expect(bindings.has(key)).toBe(false);

    const second = await start();
    powerMonitor.emit("lock-screen");
    expect(second.panel.destroyed).toBe(true);
    expect(bindings.has(key)).toBe(false);
    const third = await start();
    second.callback();
    expect(third.stop).not.toHaveBeenCalled();
    employeeId = "b";
    host.sync();
    expect(bindings.has(key)).toBe(false);
    const fourth = await start();
    revision++;
    fourth.callback();
    expect(fourth.stop).not.toHaveBeenCalled();
    expect(bindings.has(key)).toBe(false);
    powerMonitor.emit("suspend");
    revision++;
    await start();
    host.dispose();
    expect(bindings.size).toBe(0);
  } finally {
    host?.dispose();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    rmSync(userData, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("keeps the thinking setting for the live conversation and applies a saved change after Stop", async () => {
  // Use the normal settings, panel, voice and completion handlers. Only the OS,
  // native surfaces and remote transports are replaced with local stand-ins.
  vi.resetModules();
  const userData = mkdtempSync(join(tmpdir(), "side-dive-conversation-"));
  const bindings = new Map<string, () => void>();
  const actions = new Map<string, (event: object, value?: unknown) => unknown>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (name: string, fn: (event: object, value?: unknown) => unknown) => actions.set(name, fn),
    removeHandler: (name: string) => actions.delete(name),
  });
  const powerMonitor = new EventEmitter();
  const display = { id: 1, bounds: area, workArea: area };
  const trusted = {};
  const panels: Panel[] = [];
  const invoke = vi.fn(() => { throw new Error("No desktop actions"); });
  const picture = Buffer.from("desktop fixture");
  const planned: { fromVoice?: boolean; submissionID?: string }[] = [];
  const reviews: { fromVoice?: boolean; submissionID?: string }[] = [];
  let capture = 0;
  vi.doMock("electron", () => ({
    ipcMain, powerMonitor,
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    nativeImage: {
      createFromBuffer: () => ({
        isEmpty: () => false,
        resize: ({ width, height }: { width: number; height: number }) => ({
          toBitmap: () => Buffer.alloc(width * height * 4),
        }),
      }),
      createFromBitmap: () => ({ isEmpty: () => false, toJPEG: () => picture }),
    },
    globalShortcut: {
      isRegistered: (name: string) => bindings.has(name),
      register: (name: string, action: () => void) => !!bindings.set(name, action),
      unregister: (name: string) => bindings.delete(name),
    },
    BrowserWindow: class extends Panel { constructor() { super(); panels.push(this); } },
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display,
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class {
      start() {}
      async active() {}
      async desktopFrame() {
        const revision = ++capture;
        return {
          activeDisplayID: display.id, generation: 1, revision, captureTime: revision,
          displays: [{ displayID: display.id, bounds: [area.x, area.y, area.width, area.height],
            size: [280, 180], jpeg: picture.toString("base64"), captureTime: revision }],
        };
      }
      clear() {}
      dispose() {}
    },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ invoke, dispose() {} }) }));
  vi.doMock("../src/main/side-dive/display-planner.js", async importOriginal => {
    const model = await importOriginal<typeof import("../src/main/side-dive/display-planner.js")>();
    return {
      ...model,
      displayPlanner(...args: Parameters<typeof model.displayPlanner>): ReturnType<typeof model.displayPlanner> {
        const plan = model.displayPlanner(...args);
        return (request, signal, withdraw) => {
          (request.displayReview ? reviews : planned).push({
            fromVoice: request.fromVoice, submissionID: request.submissionID,
          });
          return plan(request, signal, withdraw);
        };
      },
    };
  });
  class Socket extends EventEmitter {
    send = vi.fn();
    close() { this.emit("close"); }
    receive(type: string, text?: string) { this.emit("message", JSON.stringify({ type, text }), false); }
  }
  const sockets: Socket[] = [];
  let delayed: Promise<void> | undefined;
  const { chatConnection } = await import("../src/main/side-dive-memmy/models.js");
  const requests: { thinking: boolean; input: Record<string, unknown>; image: string }[] = [];
  vi.stubGlobal("fetch", async (_url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    const [prompt, tile] = body.messages.at(-1).content;
    const input = JSON.parse(prompt.text);
    expect(input).not.toHaveProperty("proposal");
    if (input.proposedAction == null) requests.push({ thinking: body.enable_thinking, input, image: tile.image_url.url });
    else {
      expect(input.proposedAction).toBe("done");
      const last = requests.at(-1)!;
      expect(input.request).toBe(last.input.request);
      expect(tile.image_url.url).toBe(last.image);
      expect(body.enable_thinking).toBe(last.thinking);
    }
    await delayed;
    // The verifier receives the same user request and evidence, never a
    // draft to echo. Simulate a second independent answer.
    const done = { op: "done", basis: ["view"], text: "Answer " + requests.length };
    const frame = { choices: [{ delta: { content: JSON.stringify(done) } }] };
    return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    const options = {
      userData, binary,
      owner: () => ({ employeeId: "a", enterpriseId: "test", serverUrl: "https://example.invalid" }),
      config: () => ({
        configVersion: 9, workstationMode: "MODE_2", runtimeEngine: "openclaw",
        agents: [{ id: "assistant", name: "Desk" }],
        modelProxy: { baseUrl: "https://example.invalid/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
        systemModels: { asr_model_id: { id: "speech", name: "voice", speechMode: "live", formats: ["pcm"] } },
        transport: {
          chat: (current: () => boolean) => chatConnection(current, () => ({
            accountId: "fixture", credential: "dummy", region: "cn",
            apiBase: "https://example.invalid/v1", asrUrl: "wss://example.invalid/asr",
          })),
          realtime: () => { throw Error("Unexpected realtime transport"); },
        },
      }),
      speech: {
        getTicket: () => "fixture", refreshTicket: async () => true,
        sockets: { connect() { const socket = new Socket(); sockets.push(socket); return socket; } },
      },
      trusted: (event: object) => event === trusted, language: () => "en", revision: () => 0,
      controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
    } as unknown as ConstructorParameters<typeof SideDiveHost>[0];
    host = new SideDiveHost(options);
    const settings = (name: keyof typeof SIDE_DIVE_IPC, value?: unknown) => actions.get(SIDE_DIVE_IPC[name])!(trusted, value);
    expect(() => actions.get(SIDE_DIVE_IPC.open)!({})).toThrow("unavailable");
    expect(settings("status")).toMatchObject({ preferences: { thinkingEnabled: false, connection: "chat" } });
    await settings("open");
    const panel = panels[0]!;
    const sender = { sender: panel.webContents, senderFrame: panel.webContents.mainFrame };
    const action = (name: string, value?: unknown) => ipcMain.emit("side-dive:panel", sender, name, value);
    const submit = (text: string) => { action("draft", text); action("submit", text); };
    const displayedReply = () => panels.find(p => p.url.endsWith("#marks"))?.webContents.send.mock.calls
      .filter(([channel]) => channel === "side-dive:reply").at(-1)?.[1];
    const answered = (i: number) => vi.waitFor(() => {
      expect(displayedReply()?.text).toBe("Answer " + i);
      expect(panel.lastState()).toMatchObject({ phase: "done", caption: "", busy: false });
      expect(panel.lastState()).not.toHaveProperty("reply");
    });
    ipcMain.emit("side-dive:panel", { ...sender, senderFrame: {} }, "submit", "untrusted");
    submit("Explain the first choice");
    await answered(1);
    const overlay = panels.find(p => p.url.endsWith("#marks"))!;
    expect(displayedReply()).toMatchObject({ text: "Answer 1", en: true, bounds: {
      x: expect.any(Number), y: expect.any(Number), width: 520, height: 312,
    } });
    expect(overlay.showInactive).toHaveBeenCalledTimes(1);
    expect(panel.webContents.send.mock.calls.every(([channel]) => channel !== "side-dive:reply")).toBe(true);
    const replySender = { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame };
    const firstReply = displayedReply().id;
    expect(panel.lastState().hasMarks).toBe(false);
    ipcMain.emit("side-dive:overlay-rendered", sender, "reply", firstReply, true);
    ipcMain.emit("side-dive:overlay-rendered", { ...replySender, senderFrame: {} }, "reply", firstReply, true);
    expect(panel.lastState().hasMarks).toBe(false);
    ipcMain.emit("side-dive:overlay-rendered", replySender, "reply", firstReply, true);
    expect(panel.lastState().hasMarks).toBe(true);
    ipcMain.emit("side-dive:close-reply", sender, firstReply);
    ipcMain.emit("side-dive:close-reply", { ...replySender, senderFrame: {} }, firstReply);
    expect(overlay.isVisible()).toBe(true);
    ipcMain.emit("side-dive:close-reply", replySender, firstReply);
    expect(displayedReply()).toBeNull();
    expect(overlay.isVisible()).toBe(false);
    ipcMain.emit("side-dive:overlay-rendered", replySender, "reply", firstReply, true);
    expect(panel.lastState().hasMarks).toBe(false);
    expect(panel.lastState().caption).toBe("");
    expect(requests[0]).toMatchObject({ thinking: false, input: {
      request: "Explain the first choice", dialogue: [], desktop: { activeDisplayID: display.id },
    }, image: `data:image/jpeg;base64,${picture.toString("base64")}` });
    expect(planned[0]).toMatchObject({ fromVoice: false, submissionID: expect.any(String) });
    expect(settings("configure", { thinkingEnabled: true, instructions: "Be brief" }))
      .toMatchObject({ preferences: { thinkingEnabled: true }, open: true });
    action("listen");
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0]!;
    socket.emit("open");
    socket.receive("started");
    await vi.waitFor(() => expect(panel.lastState().listening).toBe(true));
    // Withdrawing tentative speech after closing a card must not bring
    // the previous answer back in the composer.
    socket.receive("partial", "One moment");
    expect(panel.lastState().partial).toBe("One moment");
    socket.receive("partial", "");
    expect(panel.lastState()).toMatchObject({ partial: "", caption: "", listening: true });
    expect(displayedReply()).toBeNull();
    ipcMain.emit("side-dive:pcm", sender, new Uint8Array(1280).fill(10));
    socket.receive("partial", "Explain the next");
    expect(requests).toHaveLength(1);
    socket.receive("final", "Explain the next choice");
    await answered(2);
    ipcMain.emit("side-dive:close-reply", replySender, firstReply);
    expect(displayedReply()).toMatchObject({ text: "Answer 2" });
    expect(requests[1].input).toMatchObject({
      request: "Explain the next choice", preferences: "Be brief",
      dialogue: expect.arrayContaining([expect.objectContaining({ speaker: "assistant", message: "Answer 1" })]),
    });
    expect(planned[1]).toMatchObject({ fromVoice: true, submissionID: expect.any(String) });
    expect(requests[1].input).not.toHaveProperty("source");
    expect(requests[1].thinking).toBe(false);
    socket.receive("partial", "Wait");
    socket.receive("final", "");
    expect(panel.lastState()).toMatchObject({ partial: "", caption: "", listening: true });
    expect(displayedReply()).toBeNull();
    for (const [channel, state] of panel.webContents.send.mock.calls) {
      if (channel === "side-dive:state") expect(JSON.stringify(state)).not.toContain("Answer ");
    }
    action("stop");
    socket.receive("final", "Already closed");
    submit("Give me a new example");
    await answered(3);
    expect(requests[2]).toMatchObject({ thinking: true, input: {
      dialogue: [
        { speaker: "user", message: "Explain the first choice" },
        { speaker: "assistant", message: "Answer 1" },
        { speaker: "user", message: "Explain the next choice" },
        { speaker: "assistant", message: "Answer 2" },
      ],
      request: "Give me a new example",
    } });
    expect(planned[2]).toMatchObject({ fromVoice: false, submissionID: expect.any(String) });
    expect(planned[2].submissionID).not.toBe(planned[0].submissionID);
    expect(requests).toHaveLength(3);
    expect(reviews).toEqual(planned);

    // Pressing the launcher key on a focused, busy editor briefly reveals
    // the close control. The dedicated Stop shortcut still stops immediately.
    let release!: () => void;
    delayed = new Promise<void>(resolve => { release = resolve; });
    const launch = bindings.get("Alt+Space")!;
    const hints = () => panel.webContents.send.mock.calls.filter(([key]) => key === "side-dive:close-hint");
    action("editor-visible", true);
    submit("Describe the options");
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(displayedReply()).toBeNull();
    expect(overlay.isVisible()).toBe(false);
    launch();
    expect(hints()).toHaveLength(1);
    expect(panel.destroyed).toBe(false);
    expect(panel.lastState()).toMatchObject({ busy: true, stopShortcut: true });
    bindings.get("Command+Shift+.")!();
    release();
    expect(panel.lastState()).toMatchObject({ busy: false, phase: "ready", caption: "Stopped" });
    expect(bindings.has("Command+Shift+.")).toBe(false);

    // A hidden editor cannot intercept the close operation or leave an
    // invisible conversation running.
    delayed = new Promise<void>(resolve => { release = resolve; });
    action("editor-visible", false);
    submit("Explain another concept");
    await vi.waitFor(() => expect(requests).toHaveLength(5));
    launch();
    release();
    expect(hints()).toHaveLength(1);
    expect(panel.destroyed).toBe(true);
    expect(bindings.has("Command+D")).toBe(false);
    expect(bindings.has("Command+Shift+.")).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    host?.dispose();
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    vi.doUnmock("../src/main/side-dive/display-planner.js");
    vi.resetModules();
    rmSync(userData, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin").each([
  "done", "waiting", "blur-failed", "focused-again", "click", "active", "draft", "composition",
  "sheet", "canvas", "modal", "menu", "review", "voice", "busy", "disabled", "missing-module",
  "different-window", "different-app", "missing-window", "probe-failed", "late-click", "late-key",
  "late-modal", "late-draft", "late-canvas", "late-stop", "late-lock", "late-revision", "late-owner",
])("returns to the same text editor only on a launcher request after a verified handoff (%s)", async (scenario) => {
  vi.resetModules();
  const userData = mkdtempSync(join(tmpdir(), "side-dive-focus-"));
  const bindings = new Map<string, () => void>();
  const actions = new Map<string, (event: object) => Promise<void>>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (key: string, fn: (e: object) => Promise<void>) => actions.set(key, fn),
    removeHandler: (key: string) => actions.delete(key),
  });
  const powerMonitor = new EventEmitter();
  const display = { id: 1, bounds: area, workArea: area };
  let key = false, safe = true, revision = 0, employeeId = "a";
  const focus = vi.fn(() => { key = true; });
  const front = { pid: 11, app: "example.desk", window: 42, launch: 123 };
  let finish!: () => void;
  const probe = vi.fn(async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    if (scenario === "probe-failed") throw Error("offline");
    if (scenario === "missing-window") return;
    if (scenario === "different-window") return { ...front, window: 43 };
    if (scenario === "different-app") return { ...front, app: "example.other" };
    return front;
  });
  vi.doMock("electron", () => ({
    ipcMain, powerMonitor, globalShortcut: {
      isRegistered: (name: string) => bindings.has(name),
      register: (name: string, fn: () => void) => !!bindings.set(name, fn),
      unregister: (name: string) => bindings.delete(name),
    },
    BrowserWindow: class extends Panel {
      getNativeWindowHandle() { return Buffer.alloc(8); }
      isFocused() { return key; }
      isEnabled() { return scenario !== "disabled"; }
      blur() { if (scenario !== "blur-failed") key = false; }
      focus() { focus(); this.emit("focus"); }
    },
    screen: { getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class { target = front; referenceWindow = probe; start() {} async active() {} clear() {} dispose() {} },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ dispose() {} }) }));
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    const trusted = {};
    host = new SideDiveHost({
      userData, binary,
      owner: () => ({ employeeId, enterpriseId: "test", serverUrl: "https://example.invalid" }),
      config: () => ({ agents: [{ id: "assistant" }],
        modelProxy: { baseUrl: "https://example.invalid/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" } }),
      speech: { getTicket: () => null, refreshTicket: async () => false },
      trusted: (e: object) => e === trusted, language: () => "en", revision: () => revision,
      controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
    } as unknown as ConstructorParameters<typeof SideDiveHost>[0]);
    await actions.get(SIDE_DIVE_IPC.open)!(trusted);
    const current = host as unknown as {
      windows: { panel: Panel; surface: unknown; update(s: PanelState): void };
      runner: { state: PanelState; o: { yieldDragFocus(pid: number, window: number): boolean } };
      canvases: { hasOpenCanvas(): boolean };
      blockEditor(kind: string, value: boolean): void;
      event(name: string): void;
    };
    const { windows, runner } = current, panel = windows.panel;
    windows.surface = scenario === "missing-module" ? null : { canRecallAfterDrag: () => safe };
    const sender = { sender: panel.webContents, senderFrame: panel.webContents.mainFrame };
    const action = (name: string, value?: unknown) => ipcMain.emit("side-dive:panel", sender, name, value);
    action("editor-visible", true);
    focus.mockClear();
    windows.update({ ...runner.state, phase: "acting", busy: true });
    expect(runner.o.yieldDragFocus(front.pid, front.window)).toBe(true);
    windows.update({ ...runner.state, phase: scenario === "waiting" || scenario === "review" ? "waiting" : "done",
      reviewId: scenario === "review" ? 4 : undefined, busy: scenario === "busy", listening: scenario === "voice" });
    if (scenario === "focused-again") panel.emit("focus");
    if (scenario === "click") current.event("input");
    if (scenario === "active") current.event("active");
    if (scenario === "sheet") panel.emit("sheet-begin");
    if (scenario === "draft") { action("draft", "Draft"); action("draft", ""); }
    if (scenario === "composition") { action("composition", true); action("composition", ""); }
    if (scenario === "menu") { current.blockEditor("menuOpen", true); current.blockEditor("menuOpen", false); }
    if (scenario === "modal") safe = false;
    if (scenario === "canvas") vi.spyOn(current.canvases, "hasOpenCanvas").mockReturnValue(true);
    expect(focus).not.toHaveBeenCalled();
    const launch = bindings.get("Alt+Space")!;
    launch();
    const pending = ["done", "waiting", "different-window", "different-app", "missing-window", "probe-failed"].includes(scenario) ||
      scenario.startsWith("late-");
    if (!pending) {
      expect(probe).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      expect(panel.destroyed).toBe(true);
      return;
    }
    expect(probe).toHaveBeenCalledWith(front.pid);
    launch();
    expect(probe).toHaveBeenCalledOnce();
    expect(focus).not.toHaveBeenCalled();
    if (scenario === "late-click") current.event("input");
    if (scenario === "late-key") panel.emit("focus");
    if (scenario === "late-modal") safe = false;
    if (scenario === "late-draft") action("draft", "Draft");
    if (scenario === "late-canvas") vi.spyOn(current.canvases, "hasOpenCanvas").mockReturnValue(true);
    if (scenario === "late-stop") action("stop");
    if (scenario === "late-lock") powerMonitor.emit("lock-screen");
    if (scenario === "late-revision") revision++;
    if (scenario === "late-owner") employeeId = "b";
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (scenario === "done" || scenario === "waiting") {
      expect(focus).toHaveBeenCalledOnce();
      expect(panel.webContents.send).toHaveBeenLastCalledWith("side-dive:focus");
      expect(current.runner).toBe(runner);
      expect(panel.destroyed).toBe(false);
      launch();
      expect(panel.destroyed).toBe(true);
    } else {
      expect(focus).not.toHaveBeenCalled();
    }
  } finally {
    host?.dispose();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    vi.resetModules();
    rmSync(userData, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin").each([
  "orb", "editor", "shortcut", "text", "mute", "stop", "failed", "connecting", "partial", "draft",
  "lock-screen", "suspend", "owner", "revision", "service", "restart", "no-ticket", "slow-ticket",
  "expired", "denied", "not-determined", "unknown-permission", "blur", "first-hide",
  "late-owner", "late-revision", "late-permission", "late-service", "late-stop", "late-draft", "late-blur",
  "key-orb", "key-partial", "key-done", "key-waiting", "key-unknown", "key-pending", "key-editor",
  "key-stop", "key-busy", "key-review", "key-resume", "key-blur", "key-hidden", "key-denied",
  "key-owner", "key-revision", "key-composition", "key-disabled", "key-minimized", "key-crash",
])("distinguishes an active voice orb from reopening a chosen microphone on explicit launch (%s)", async (scenario) => {
  vi.resetModules();
  const userData = mkdtempSync(join(tmpdir(), "side-dive-reopen-"));
  const bindings = new Map<string, () => void>();
  const actions = new Map<string, (event: object) => Promise<void>>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (key: string, fn: (e: object) => Promise<void>) => actions.set(key, fn),
    removeHandler: (key: string) => actions.delete(key),
  });
  const powerMonitor = new EventEmitter();
  const trusted = {}, display = { id: 1, bounds: area, workArea: area };
  let owner = "a", asr = "speech", revision = 0, permission = "granted", focused = true;
  const media = vi.fn((kind: string) => {
    if (permission === "unknown") throw Error("unavailable");
    return kind === "microphone" ? permission : "denied";
  });
  vi.doMock("electron", () => ({
    ipcMain, powerMonitor, systemPreferences: { getMediaAccessStatus: media },
    globalShortcut: {
      isRegistered: (name: string) => bindings.has(name),
      register: (name: string, fn: () => void) => !!bindings.set(name, fn),
      unregister: (name: string) => bindings.delete(name),
    },
    BrowserWindow: class extends Panel {
      isFocused() { return this.visible && focused; }
      isEnabled() { return true; }
    },
    screen: { getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class { start() {} async active() {} clear() {} dispose() {} },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ dispose() {} }) }));
  class Socket extends EventEmitter {
    send = vi.fn();
    close = vi.fn(() => { this.emit("close"); });
    receive(type: string, text?: string) { this.emit("message", JSON.stringify({ type, text }), false); }
  }
  const sockets: Socket[] = [];
  let ticket = true, refresh = true, wait: Promise<boolean> | undefined, finish!: () => void;
  const options = {
    userData, binary,
    owner: () => ({ employeeId: owner, enterpriseId: "test", serverUrl: "https://example.invalid" }),
    config: () => ({
      configVersion: 9, workstationMode: "MODE_2", runtimeEngine: "openclaw",
      agents: [{ id: "assistant", name: "Desk" }],
      modelProxy: { baseUrl: "https://example.invalid/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
      systemModels: { asr_model_id: { id: asr, name: "voice", speechMode: "live", formats: ["pcm"] } },
    }),
    speech: {
      getTicket: () => ticket ? "fixture" : null, refreshTicket: () => wait ?? Promise.resolve(refresh),
      sockets: { connect() { const s = new Socket(); sockets.push(s); return s; } },
    },
    trusted: (event: object) => event === trusted, language: () => "zh", revision: () => revision,
    controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
  } as unknown as ConstructorParameters<typeof SideDiveHost>[0];
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    host = new SideDiveHost(options);
    const open = () => actions.get(SIDE_DIVE_IPC.open)!(trusted);
    const panel = () => (host as unknown as { windows: { panel: Panel } }).windows.panel;
    const send = (name: string, value?: unknown) => {
      const sender = panel().webContents;
      ipcMain.emit("side-dive:panel", { sender, senderFrame: sender.mainFrame }, name, value);
    };
    const offers = () => panel().webContents.send.mock.calls.filter(([tag]) => tag === "side-dive:reopen-voice");
    await open();
    expect(offers()).toEqual([]);
    expect(media).not.toHaveBeenCalled();
    const first = panel();
    if (scenario !== "text") {
      send("listen");
      await vi.waitFor(() => expect(sockets).toHaveLength(1), { interval: 1 });
      const s = sockets[0];
      s.emit("open");
      if (scenario !== "connecting" && scenario !== "key-pending") {
        s.receive("started");
        await vi.waitFor(() => expect(first.lastState().listening).toBe(true), { interval: 1 });
      }
      send("editor-visible", scenario === "editor");
      if (scenario.startsWith("key-")) {
        const expand = () => first.webContents.send.mock.calls.filter(([key]) => key === "side-dive:expand-voice");
        if (scenario !== "key-unknown") send("voice-orb", true);
        if (scenario === "key-editor") send("editor-visible", true);
        if (scenario === "key-partial") s.receive("partial", "wait");
        if (scenario === "key-stop") send("stop");
        if (scenario === "key-blur") focused = false;
        if (scenario === "key-hidden") first.visible = false;
        if (scenario === "key-denied") permission = "denied";
        if (scenario === "key-owner") owner = "new-owner";
        if (scenario === "key-revision") revision += 2;
        if (scenario === "key-composition") send("composition", true);
        if (scenario === "key-disabled") Object.assign(first, { isEnabled: () => false });
        if (scenario === "key-minimized") first.minimized = true;
        if (scenario === "key-crash") Object.assign(first.webContents, { isCrashed: () => true });
        const windows = (host as unknown as { windows: { update(state: PanelState): void } }).windows;
        if (scenario === "key-busy") windows.update({ ...first.lastState(), busy: true, phase: "thinking" });
        if (scenario === "key-resume") windows.update({ ...first.lastState(), canResume: true });
        if (scenario === "key-review") windows.update({ ...first.lastState(), reviewId: 7 });
        if (scenario === "key-done" || scenario === "key-waiting")
          windows.update({ ...first.lastState(), phase: scenario === "key-done" ? "done" : "waiting" });
        const before = first.lastState();
        bindings.get("Alt+Space")!();
        if (["key-orb", "key-partial", "key-done", "key-waiting"].includes(scenario)) {
          expect(expand()).toHaveLength(1);
          expect(first.destroyed).toBe(false);
          expect(first.lastState()).toEqual(before);
          expect(s.close).not.toHaveBeenCalled();
          expect(sockets).toHaveLength(1);
          expect(offers()).toEqual([]);
          send("editor-visible", true);
          send("voice-orb", false);
          send("stop");
          expect(first.lastState().listening).toBe(false);
          send("hide");
        } else expect(expand()).toEqual([]);
        expect(first.destroyed).toBe(true);
        expect(s.close).toHaveBeenCalled();
        return;
      }
      if (scenario === "mute" || scenario === "stop") send(scenario);
      if (scenario === "failed") s.receive("error");
      if (scenario === "partial") s.receive("partial", "wait");
      if (scenario === "draft") send("draft", "Unsent");
    }
    if (scenario === "first-hide") host.hide();
    else send("hide");
    expect(first.destroyed).toBe(true);
    if (scenario !== "text") expect(sockets[0].close).toHaveBeenCalled();
    if (scenario === "lock-screen" || scenario === "suspend") powerMonitor.emit(scenario);
    if (scenario === "restart") { host.dispose(); host = new SideDiveHost(options); }
    if (scenario === "owner") { owner = "b"; host.sync(); }
    if (scenario === "service") { asr = "changed"; host.sync(); }
    if (scenario === "revision") revision += 2;
    if (scenario === "no-ticket") ticket = false;
    if (scenario === "expired") refresh = false;
    if (scenario === "slow-ticket") wait = new Promise((resolve) => { finish = () => resolve(true); });
    if (scenario === "denied" || scenario === "not-determined") permission = scenario;
    if (scenario === "unknown-permission") permission = "unknown";
    if (scenario === "blur") focused = false;
    if (scenario === "shortcut") {
      bindings.get("Alt+Space")!();
      await vi.waitFor(() => expect(panel().visible).toBe(true), { interval: 1 });
    } else await open();
    if (scenario === "slow-ticket") { finish(); await wait; await Promise.resolve(); }
    if (scenario === "draft") expect(panel().webContents.send).toHaveBeenCalledWith("side-dive:restore", "Unsent");
    const join = scenario === "editor" || scenario === "orb" || scenario === "shortcut";
    if (join || scenario.startsWith("late-")) {
      expect(offers()).toEqual([["side-dive:reopen-voice", scenario === "editor" ? "voiceWithEditor" : "voice"]]);
      expect(media).toHaveBeenCalledWith("microphone");
      await open();
      expect(offers()).toHaveLength(1);
      if (scenario === "late-blur") focused = false;
      if (scenario === "late-owner") owner = "b";
      if (scenario === "late-revision") revision += 2;
      if (scenario === "late-permission") permission = "denied";
      if (scenario === "late-draft") send("draft", "Keep this");
      if (scenario === "late-stop") send("stop");
      if (scenario === "late-service") { asr = "changed"; host.sync(); }
      send("listen", "reopen");
      if (join) await vi.waitFor(() => expect(sockets).toHaveLength(2), { interval: 1 });
      else { await Promise.resolve(); expect(sockets).toHaveLength(1); }
    } else {
      expect(offers()).toEqual([]);
      send("listen", "reopen");
      await Promise.resolve();
      expect(sockets).toHaveLength(scenario === "text" ? 0 : 1);
    }
  } finally {
    host?.dispose();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    vi.resetModules();
    rmSync(userData, { recursive: true, force: true });
  }
});

it("records only after a working panel opens, resumes on display changes and stops on closure", async () => {
  vi.resetModules();
  const userData = mkdtempSync(join(tmpdir(), "side-dive-recording-"));
  const handlers = new Map<string, (event: object) => Promise<void>>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (name: string, fn: (event: object) => Promise<void>) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  });
  const display = { id: 1, bounds: area, workArea: area };
  const start = vi.fn(async (_id: string) => ({ ok: true, displayCount: 1 }));
  let finish!: () => void;
  const stop = vi.fn(async (_id: string) => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { ok: true, displayCount: 1, clipCount: 1 };
  });
  let notify!: (name: string) => void;
  let failedPanel: Panel | undefined;
  vi.doMock("electron", () => ({
    app: { getAppPath: () => userData }, nativeImage: {}, ipcMain, powerMonitor: new EventEmitter(),
    globalShortcut: { register: () => true, unregister: vi.fn(), isRegistered: () => false },
    BrowserWindow: class extends Panel {
      override async loadFile(path: string, options?: { hash?: string }) {
        if (!options?.hash && !failedPanel) {
          failedPanel = this;
          // A sandbox preload can fail even though the document finishes loading.
          this.webContents.emit("preload-error", {}, "preload.cjs", new Error("module not found"));
        }
        await super.loadFile(path, options);
      }
    },
    screen: { getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class {
      constructor(_binary: string, event: typeof notify) { notify = event; }
      devRecordingEnabled = true;
      startDevRecording = start;
      stopDevRecording = stop;
      start() {} async active() {} clear() {} dispose() {}
    },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ dispose() {} }) }));
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    host = new SideDiveHost({
      userData, binary, language: () => "en", revision: () => 0, trusted: () => true,
      owner: () => ({ employeeId: "test", enterpriseId: "test", serverUrl: "https://example.test" }),
      config: () => ({ agents: [{ id: "assistant" }],
        modelProxy: { baseUrl: "https://example.test/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" } }),
      speech: { getTicket: () => null, refreshTicket: async () => false },
      controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
    } as unknown as ConstructorParameters<typeof SideDiveHost>[0]);
    const open = handlers.get(SIDE_DIVE_IPC.open)!;
    await expect(open({})).rejects.toThrow("SideDive could not start");
    expect(failedPanel?.visible).toBe(false);
    expect(failedPanel?.destroyed).toBe(true);
    expect(start).not.toHaveBeenCalled();
    await open({});
    expect(start).toHaveBeenCalledOnce();
    notify("recording-interrupted");
    notify("displays");
    notify("displays");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce(), { interval: 1 });
    expect(start).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2), { interval: 1 });
    expect(start.mock.calls[1][0]).not.toBe(start.mock.calls[0][0]);
    notify("displays");
    const drain = host.dispose();
    expect(drain).toBeDefined();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2), { interval: 1 });
    finish();
    await drain;
    expect(stop.mock.calls).toEqual(start.mock.calls);
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    host?.dispose();
    finish?.();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    vi.resetModules();
    rmSync(userData, { recursive: true, force: true });
  }
});

it("starts the same Codex memory session from IPC and the launcher, with a panel-scoped optional inspector", async () => {
  vi.resetModules();
  const userData = mkdtempSync(join(tmpdir(), "side-dive-launch-"));
  const bindings = new Map<string, () => void>();
  const handlers = new Map<string, (sender: object, input?: unknown) => unknown>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (key: string, fn: (sender: object, input?: unknown) => unknown) => handlers.set(key, fn),
    removeHandler: (key: string) => handlers.delete(key),
  });
  const display = { id: 1, bounds: area, workArea: area };
  const debugKey = "Control+Alt+Command+M";
  const panels: Panel[] = [], viewers: Panel[] = [];
  vi.doMock("electron", () => ({
    ipcMain, powerMonitor: new EventEmitter(),
    globalShortcut: {
      isRegistered: (name: string) => bindings.has(name),
      register: (name: string, action: () => void) => !!bindings.set(name, action),
      unregister: (name: string) => bindings.delete(name),
    },
    BrowserWindow: class extends Panel {
      constructor({ title }: { title: string }) {
        super();
        Object.assign(this.webContents, { ipc: new EventEmitter(), isLoading: () => false });
        if (title === "SideDive") panels.push(this);
        if (title === "SideDive 记忆调试") viewers.push(this);
      }
    },
    screen: { getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class { start() {} async active() {} clear() {} dispose() {} },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ dispose() {} }) }));
  const prepare = vi.fn(async (_signal: AbortSignal) => undefined);
  const source = { lifetime: new AbortController().signal, prepare, recall: vi.fn() };
  const memory = vi.fn();
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    const options = {
      userData, binary, language: () => "en", revision: () => 0, trusted: () => true,
      owner: () => ({ profile: "test" }), memory, realtimeMemory: () => source,
      config: () => ({ agents: [{ id: "assistant" }],
        modelProxy: { baseUrl: "memmy:side-dive/codex", chatPathTemplate: "" },
        systemModels: { sky_dive_model_id: { id: "codex", name: "Codex", apiModelId: "sd-fast", realtimeProtocol: "skydive-native" } },
        transport: { realtime: (current: () => boolean) => ({ current, protocol: "skydive-native", negotiate: vi.fn() }) },
      }),
      speech: { getTicket: () => null, refreshTicket: async () => false },
      controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
    } as unknown as ConstructorParameters<typeof SideDiveHost>[0];
    host = new SideDiveHost(options);
    host.sync();
    expect([...bindings.keys()]).toEqual(["Alt+Space"]);
    await handlers.get(SIDE_DIVE_IPC.open)!({}, "first-use");
    await vi.dynamicImportSettled();
    const toggle = bindings.get(debugKey)!;
    expect(toggle).toBeTypeOf("function");
    expect(prepare).toHaveBeenCalledOnce();
    expect(viewers).toHaveLength(0);
    expect(panels[0]!.setContentProtection).not.toHaveBeenCalled();
    toggle();
    expect(viewers).toHaveLength(1);
    expect(bindings.has("Command+D")).toBe(true);
    const sender = panels[0]!.webContents;
    ipcMain.emit("side-dive:panel", { sender, senderFrame: sender.mainFrame }, "hide");
    expect(viewers[0]!.destroyed).toBe(true);
    expect(prepare.mock.calls[0]![0].aborted).toBe(true);
    expect([...bindings.keys()]).toEqual(["Alt+Space"]);
    bindings.get("Alt+Space")!();
    await vi.waitFor(() => expect(bindings.has(debugKey)).toBe(true));
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(panels).toHaveLength(2);
    toggle();
    await handlers.get(SIDE_DIVE_IPC.open)!({});
    expect(viewers).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(2);
    // The launcher may claim the inspector chord and release it again while the panel is live.
    const configure = handlers.get(SIDE_DIVE_IPC.configure)!;
    configure({}, { shortcut: debugKey });
    expect(bindings.has("Alt+Space")).toBe(false);
    bindings.get(debugKey)!();
    expect(panels[1]!.destroyed).toBe(true);
    expect(viewers).toHaveLength(1);
    bindings.get(debugKey)!();
    await vi.waitFor(() => expect(panels).toHaveLength(3));
    await vi.dynamicImportSettled();
    configure({}, { shortcut: "Alt+Space" });
    bindings.get(debugKey)!();
    expect(viewers).toHaveLength(2);
    expect(memory).not.toHaveBeenCalled();
    host.dispose();
    expect(viewers[1]!.destroyed).toBe(true);
    expect(bindings.size).toBe(0);
    expect(prepare.mock.calls.every(([signal]) => signal.aborted)).toBe(true);
  } finally {
    host?.dispose();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    vi.resetModules();
    rmSync(userData, { recursive: true, force: true });
  }
});

it("exposes only the memory display with a painted reply and restores protection while drawings remain", async () => {
  vi.resetModules();
  const displays = [1, 2].map(id => ({ id, bounds: { ...area, x: (id - 1) * area.width }, workArea: area }));
  const surfaces: Panel[] = [];
  vi.doMock("electron", () => ({
    BrowserWindow: class extends Panel { constructor() { super(); surfaces.push(this); } },
    screen: {
      getAllDisplays: () => displays, getDisplayMatching: () => displays[0],
      getCursorScreenPoint: () => ({ x: 10, y: 20 }), getDisplayNearestPoint: () => displays[0],
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  const { LiveWindows } = await import("../src/main/side-dive/windows.js");
  const windows = new LiveWindows("center", false, vi.fn(), () => true, vi.fn(), undefined, undefined, false, true);
  try {
    const state: PanelState = { phase: "done", caption: "", listening: false, partial: "", busy: false,
      hasMarks: true, usage: 0, en: false, canResume: false };
    await windows.open(state);
    const mark = { display: 1, kind: "box", window: 1, speed: "fast", label: "", rect: [5, 5, 80, 50] } as const;
    const box = (display: number) => ({ ...mark, display, rect: [5, 5, 80, 50] as [number, number, number, number] });
    const card = { ...box(1), kind: "note" as const, window: 0, textStyle: "body" as const, label: "Answer" };
    windows.draw([box(1), card, box(2)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    const [one, two] = surfaces.filter(p => p.url.endsWith("#marks")) as [Panel, Panel];
    const latest = (channel: string) => one.webContents.send.mock.calls.filter(([k]) => k === channel).at(-1)?.[1];
    const report = (win: Panel, source: string, id: number, visible = true) => {
      const sender = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      windows.overlayRendered(sender as unknown as import("electron").IpcMainEvent, source, id, visible);
    };
    const version = latest("side-dive:marks").version;
    report(one, "desktop-reply", version - 1);
    report(two, "desktop-reply", version);
    report(one, "marks", version);
    expect(one.setContentProtection.mock.calls).toEqual([[true]]);
    expect(two.setContentProtection.mock.calls).toEqual([[true]]);
    report(one, "desktop-reply", version);
    report(one, "desktop-reply", version);
    expect(one.setContentProtection.mock.calls).toEqual([[true], [false]]);
    windows.update({ ...state, reply: { text: "Another answer" } });
    const id = latest("side-dive:reply").id;
    report(one, "reply", id);
    windows.draw([box(1), box(2)]);
    expect(one.setContentProtection).toHaveBeenLastCalledWith(false);
    report(one, "reply", id, false);
    expect(one.isVisible()).toBe(true);
    expect(one.setContentProtection).toHaveBeenLastCalledWith(true);
    report(one, "reply", id);
    windows.hideReply();
    report(one, "reply", id);
    report(one, "desktop-reply", version);
    expect(one.setContentProtection).toHaveBeenLastCalledWith(true);
    windows.draw([box(1), card]);
    report(one, "desktop-reply", latest("side-dive:marks").version);
    expect(one.setContentProtection).toHaveBeenLastCalledWith(false);
    windows.draw([box(1)]);
    expect(one.isVisible()).toBe(true);
    expect(one.setContentProtection).toHaveBeenLastCalledWith(true);
    expect(two.setContentProtection.mock.calls).toEqual([[true]]);
  } finally {
    windows.destroy();
    vi.doUnmock("electron");
    vi.resetModules();
  }
});

it("keeps a scaled second display across producer changes, operation avoidance and task switches until close", async () => {
  vi.resetModules();
  const surfaces: Panel[] = [];
  const main = { id: 1, bounds: area, workArea: area };
  const side = { id: 2, bounds: { ...area, x: -1400, y: -900 }, workArea: { x: -1370, y: -875, width: 1370, height: 800 } };
  const displays = [main, side];
  vi.doMock("electron", () => ({
    BrowserWindow: class extends Panel {
      box = area;
      constructor() { super(); surfaces.push(this); }
      setBounds(b = area) { this.box = b; }
      getBounds() { return this.box; }
    },
    screen: {
      getAllDisplays: () => displays, getCursorScreenPoint: () => ({ x: 1, y: 1 }),
      getDisplayMatching: () => main, getDisplayNearestPoint: () => main,
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  const { LiveWindows } = await import("../src/main/side-dive/windows.js");
  const windows = new LiveWindows("center", false, vi.fn(), () => true, vi.fn(), undefined, undefined, false, true);
  const state: PanelState = { phase: "thinking", caption: "", listening: true, partial: "", busy: true,
    hasMarks: false, usage: 0, en: false, canResume: false };
  const wait = () => new Promise<void>(resolve => setImmediate(resolve));
  const latest = (overlay: Panel) => overlay.webContents.send.mock.calls.filter(([k]) => k === "side-dive:reply").at(-1);
  try {
    await windows.open(state);
    windows.feedback({ stage: "typing", turn: 1 });
    windows.feedback({ stage: "task_active", task: 1 });
    windows.feedback({ stage: "lookup", turn: 1, task: 1, call: "a", progress: "检索中", anchor: [-576, -836], display: 2 });
    await wait();
    const overlay = surfaces.find(v => v.url.endsWith("#marks") && v.getBounds().x < 0)!;
    const zone = { anchor: { x: 824, y: 64 }, area: { x: 30, y: 25, width: 1370, height: 800 } };
    expect(latest(overlay)![1].zone).toMatchObject(zone);
    expect(latest(overlay)![1].zone.panel.x).toBeGreaterThan(side.bounds.width);
    const firstID = latest(overlay)![1].id;
    side.workArea = { ...side.workArea, height: 801 };
    windows.workAreaChanged();
    expect(latest(overlay)![1]).toMatchObject({ id: firstID, zone: { ...zone, area: { ...zone.area, height: 801 } } });
    side.workArea = { ...side.workArea, height: 800 };
    windows.workAreaChanged();
    expect(overlay.isDestroyed()).toBe(false);
    windows.draw([{ display: 1, kind: "note", textStyle: "body", window: 0,
      speed: "fast", rect: [34, 162, 24, 24], label: "正式回答", replyId: 1 }]);
    expect(latest(overlay)![1]).toMatchObject({ zone, text: "正式回答" });
    const id = latest(overlay)![1].id;
    const sender = { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame } as unknown as import("electron").IpcMainEvent;
    windows.overlayRendered(sender, "reply", id, true, undefined, [824, 64, 180, 88]);
    windows.avoidEditor([50, 90, 940, 220]);
    expect(latest(overlay)![1].zone.editor).toBeUndefined();
    windows.avoidEditor([-615, -850, 350, 130]);
    expect(latest(overlay)![1]).toMatchObject({ id, zone: { editor: { x: 785, y: 50, width: 350, height: 130 } } });
    await windows.pointerScope({ displayID: 2, x: -555, y: -810, action: "move", generation: 1, revision: 1,
      inputRevision: 1 }, async () => {
      expect(latest(overlay)).toEqual(["side-dive:reply", null, true]);
    });
    await vi.waitFor(() => expect(latest(overlay)![1]).toMatchObject({ zone, id }));
    windows.feedback({ stage: "task_done", task: 1 });
    windows.feedback({ stage: "voice", turn: 2 });
    windows.feedback({ stage: "task_active", task: 2 });
    windows.update({ ...state, reply: { text: "下一项", anchor: [660, 520] } });
    expect(latest(overlay)![1]).toMatchObject({ zone, text: "下一项" });
    windows.closeReply(latest(overlay)![1].id, overlay as unknown as import("electron").BrowserWindow, true);
    windows.update({ ...state, reply: { text: "另一张", anchor: [660, 520] } });
    await wait();
    const other = surfaces.find(v => v.url.endsWith("#marks") && v.getBounds().x === 0)!;
    expect(latest(other)![1].zone.anchor).toEqual({ x: 660, y: 520 });
    expect(latest(overlay)![1]).toBeNull();
    displays.pop();
    windows.reconfigureDisplays();
    await wait();
    expect(surfaces.filter(v => v.url.endsWith("#marks") && !v.isDestroyed())).toHaveLength(1);
  } finally { windows.destroy(); vi.doUnmock("electron"); vi.resetModules(); }
});

it("places memory progress in the usable area and never revives dismissed drawings", async () => {
  vi.resetModules();
  const surfaces: Panel[] = [], log = vi.fn();
  const display = { id: 1, bounds: area, workArea: { x: 60, y: 25, width: 1340, height: 800 } };
  vi.doMock("electron", () => ({
    BrowserWindow: class extends Panel {
      constructor() { super(); surfaces.push(this); }
      getBounds() { return this === surfaces[0] ? { x: 470, y: 26, width: 509, height: 190 } : area; }
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 80, y: 70 }), getDisplayMatching: () => display,
      getDisplayNearestPoint: () => display, getAllDisplays: () => [display],
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  const { LiveWindows } = await import("../src/main/side-dive/windows.js");
  const windows = new LiveWindows("right", false, vi.fn(), () => true, vi.fn(), undefined, undefined, false, true, log);
  try {
    const state: PanelState = { phase: "thinking", caption: "", listening: true, partial: "", busy: true,
      hasMarks: false, usage: 0, en: false, canResume: false };
    await windows.open(state);
    windows.feedback({ stage: "typing", turn: 1 });
    windows.feedback({ stage: "lookup", turn: 1, call: "a", progress: "private-progress-text", anchor: [824, 64], display: 1 });
    await new Promise<void>(resolve => setImmediate(resolve));
    const overlay = surfaces.find(v => v.url.endsWith("#marks"))!;
    const latest = (channel = "side-dive:reply") => overlay.webContents.send.mock.calls.filter(([k]) => k === channel).at(-1)?.[1];
    const progress = latest();
    expect(progress).toMatchObject({ text: "private-progress-text", pending: true,
      zone: { area: display.workArea, anchor: { x: 824, y: 64 } } });
    expect(surfaces[0]!.lastState()).toMatchObject({ caption: "正在思考" });
    const sender = { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame } as unknown as import("electron").IpcMainEvent;
    windows.overlayRendered(sender, "reply", progress.id, true, undefined, [824, 64, 250, 88]);
    windows.overlayRendered(sender, "reply-painted", progress.id, true, undefined, [824, 64, 250, 64]);
    windows.overlayRendered(sender, "reply-expanded", progress.id, true, undefined, [824, 64, 250, 88, 0]);
    expect(log).toHaveBeenCalledWith("reply_visible", "progress", expect.objectContaining({
      visibleCount: 1, width: 250, layoutToVisibleMs: expect.any(Number),
    }));
    expect(log).toHaveBeenCalledWith("reply_first_visible", "progress", expect.objectContaining({ receiveToVisibleMs: expect.any(Number) }));
    expect(log).toHaveBeenCalledWith("reply_expanded", "progress", expect.objectContaining({ receiveToExpandedMs: expect.any(Number) }));
    windows.overlayRendered(sender, "reply-painted", progress.id, true, undefined, [824, 64, 250, 88]);
    windows.overlayRendered(sender, "reply-expanded", progress.id, true, undefined, [824, 64, 250, 88, 0]);
    expect(log.mock.calls.filter(([stage]) => stage === "reply_visible")).toHaveLength(1);
    expect(log.mock.calls.filter(([stage]) => stage === "reply_expanded")).toHaveLength(1);
    windows.closeReply(progress.id, overlay as unknown as import("electron").BrowserWindow);
    windows.feedback({ stage: "lookup", turn: 1, call: "b", progress: "more" });
    expect(latest()).toBeNull();
    const note = { display: 1, kind: "note" as const, textStyle: "body", window: 0,
      speed: "fast" as const, rect: [95, 750, 3, 4] as [number, number, number, number], label: "final" };
    const arrow = { ...note, kind: "arrow" as const, label: "" };
    windows.draw([{ ...note, replyId: 1 }, arrow, { ...note, replyId: 2 }]);
    const final = latest();
    expect(final.text).toBe("final");
    expect(final.zone.anchor).toEqual({ x: 97, y: 752 });
    expect(latest("side-dive:marks").marks.map((v: { slot: number }) => v.slot)).toEqual([1]);
    windows.closeReply(progress.id, overlay as unknown as import("electron").BrowserWindow);
    expect(latest()).toEqual(final);
    windows.closeReply(final.id, overlay as unknown as import("electron").BrowserWindow);
    expect(log).toHaveBeenCalledWith("reply_closed", "dismissed", expect.objectContaining({ beforeVisible: 1 }));
    windows.draw([{ ...note, replyId: 1 }, arrow]);
    expect(latest()).toBeNull();
    windows.update({ ...state, phase: "waiting", reply: { text: "which?" } });
    expect(latest()).toMatchObject({ text: "which?", keepOpen: false, zone: { area: display.workArea } });
    expect(log).toHaveBeenCalledWith("progress_ready", "received", { retained: 1 });
    expect(log).toHaveBeenCalledWith("reply_closed", "dismissed", expect.objectContaining({ durationMs: expect.any(Number) }));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-progress-text|which\?/);
    windows.closeReply(latest().id, overlay as unknown as import("electron").BrowserWindow);
    expect(windows.desktopReply("private-unplaced-answer")).toBe(true);
    expect(latest()).toMatchObject({ text: "private-unplaced-answer", zone: { area: display.workArea } });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-unplaced-answer");
  } finally { windows.destroy(); vi.doUnmock("electron"); vi.resetModules(); }
});

it("tracks only rendered annotations across displays, even when the session still retains marks", async () => {
  vi.resetModules();
  const displays = [1, 2].map((id) => ({ id, bounds: { ...area, x: (id - 1) * area.width }, workArea: area }));
  const surfaces: Panel[] = [];
  vi.doMock("electron", () => ({
    BrowserWindow: class extends Panel { constructor() { super(); surfaces.push(this); } },
    screen: {
      getAllDisplays: () => displays, getDisplayMatching: () => displays[0],
      getCursorScreenPoint: () => ({ x: 10, y: 20 }), getDisplayNearestPoint: () => displays[0],
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  const { LiveWindows } = await import("../src/main/side-dive/windows.js");
  const windows = new LiveWindows("center", false, vi.fn(), () => true, vi.fn());
  try {
    const state: PanelState = { phase: "done", caption: "", listening: false, partial: "", busy: false,
      hasMarks: true, usage: 0, en: false, canResume: false };
    await windows.open(state);
    const button = () => surfaces[0]!.lastState().hasMarks;
    expect(button()).toBe(false);
    const box = (display: number) => ({ display, kind: "box" as const, window: 1, speed: "fast" as const,
      label: "", rect: [(display - 1) * area.width + 50, 20, 100, 60] as [number, number, number, number] });
    windows.draw([box(1), box(2)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    const [first, second] = surfaces.filter(p => p.url.endsWith("#marks"));
    const report = (layer: Panel, visible: boolean, version?: number) => {
      const sender = { sender: layer.webContents, senderFrame: layer.webContents.mainFrame };
      const latest = layer.webContents.send.mock.calls.filter(([channel]) => channel === "side-dive:marks").at(-1)?.[1];
      windows.overlayRendered(sender as unknown as import("electron").IpcMainEvent, "marks", version ?? latest.version, visible);
      return latest.version as number;
    };
    expect(button()).toBe(false);
    const old = report(first!, true);
    expect(button()).toBe(true);
    report(second!, true);
    first!.hide();
    expect(button()).toBe(true);
    second!.hide();
    expect(button()).toBe(false);
    first!.show();
    expect(button()).toBe(true);
    windows.draw([box(1)]);
    report(first!, false);
    report(first!, true, old);
    windows.update(state);
    expect(button()).toBe(false);
    report(first!, true);
    expect(button()).toBe(true);
    windows.draw([{ ...box(1), kind: "cursor" }]);
    expect(button()).toBe(false);
    windows.draw([]);
    windows.update(state);
    expect(button()).toBe(false);
    windows.draw([box(1)]);
    report(first!, true);
    expect(button()).toBe(true);
    first!.destroy();
    expect(button()).toBe(false);
  } finally {
    windows.destroy();
    vi.doUnmock("electron");
    vi.resetModules();
  }
});

it.each([[true, false], [false, false], [false, true]])(
  "separates pointer recording (%s) from Codex reply capture (%s)", async (record, memory) => {
  vi.resetModules();
  const display = { id: 1, bounds: area, workArea: area };
  const surfaces: Panel[] = [];
  vi.doMock("electron", () => ({
    BrowserWindow: class extends Panel {
      constructor() { super(); surfaces.push(this); }
      getMediaSourceId() { return "window:" + (surfaces.indexOf(this) + 1) + ":0"; }
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display,
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  const { LiveWindows } = await import("../src/main/side-dive/windows.js");
  const windows = new LiveWindows("center", false, vi.fn(), () => true, vi.fn(), undefined, undefined, record, memory);
  try {
    const state = { phase: "thinking", caption: "", listening: false, partial: "", busy: true,
      hasMarks: false, usage: 0, en: true, canResume: false } as const;
    await windows.open(state);
    const pointer = surfaces.find(p => p.url.endsWith("#pointer"))!;
    const event = { displayID: 1, x: 70, y: 80, phase: "move" } as const;
    windows.modelPointer(event);
    expect(pointer.isVisible()).toBe(false);
    windows.update({ ...state, reply: { text: "private reply" } });
    await windows.pointerScope({ ...event, action: "move", generation: 1, revision: 1, inputRevision: 0 }, async () => {
      windows.modelPointer(event);
      expect(pointer.isVisible()).toBe(true);
    });
    const overlay = surfaces.find(p => p.url.endsWith("#marks"))!;
    expect(surfaces[0]!.setContentProtection.mock.calls).toEqual(memory ? [] : [[true]]);
    expect(overlay.setContentProtection).toHaveBeenCalledWith(true);
    expect(pointer.setContentProtection.mock.calls).toEqual(record ? [] : [[true]]);
    expect(pointer.setIgnoreMouseEvents.mock.calls).toEqual([[true]]);
    expect(pointer.webContents.send.mock.calls).toEqual([["side-dive:pointer", { phase: "move", x: 70, y: 80 }]]);
    expect(overlay.webContents.send).toHaveBeenCalledWith("side-dive:reply", expect.objectContaining({ text: "private reply" }));
    expect(windows.overlayIds().sort()).toEqual([2, 3]);
    windows.clearModelPointer();
    expect(pointer.isVisible()).toBe(false);
    expect(overlay.isVisible()).toBe(true);
    const lastReply = () => overlay.webContents.send.mock.calls
      .filter(([channel]) => channel === "side-dive:reply").at(-1)?.[1];
    const live = { ...state, reply: { text: "still working", voiceTurn: 4 } };
    windows.update(live);
    const sender = { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame } as unknown as import("electron").IpcMainEvent;
    const observed = vi.fn();
    windows.overlayRendered(sender, "reply", lastReply().id - 1, true, observed);
    expect(observed).not.toHaveBeenCalled();
    expect(surfaces[0]!.lastState().hasMarks).toBe(false);
    windows.overlayRendered(sender, "reply", lastReply().id, true, observed);
    expect(observed).toHaveBeenCalledWith("reply");
    expect(overlay.setContentProtection.mock.calls).toEqual(memory ? [[true], [false]] : [[true]]);
    expect(surfaces[0]!.lastState()).toMatchObject({ hasMarks: true, busy: true });
    windows.closeReply(lastReply().id, overlay as unknown as import("electron").BrowserWindow);
    expect(overlay.isVisible()).toBe(false);
    windows.update({ ...live, usage: 20 });
    expect(overlay.isVisible()).toBe(false);
    expect(surfaces[0]!.lastState()).toMatchObject({ busy: true, phase: "thinking", hasMarks: false });
    windows.update({ ...state, phase: "waiting", busy: false, reply: { text: "Which one?" } });
    expect(lastReply()).toMatchObject({ text: "Which one?", keepOpen: !memory });
    expect(overlay.isVisible()).toBe(true);
    windows.overlayRendered(sender, "reply", lastReply().id, true, observed);
    expect(observed).toHaveBeenCalledWith("clarification");
    expect(overlay.setContentProtection).toHaveBeenLastCalledWith(!memory);
    expect(surfaces[0]!.lastState().hasMarks).toBe(true);
    windows.hideReply();
    expect(surfaces[0]!.lastState()).toMatchObject({ hasMarks: false, phase: "waiting" });
    expect(overlay.isVisible()).toBe(false);
    expect(overlay.setContentProtection.mock.calls).toEqual(memory
      ? [[true], [false], [true], [false], [true]] : [[true]]);
    windows.reconfigureDisplays();
    expect(pointer.destroyed && overlay.destroyed).toBe(true);
  } finally {
    windows.destroy();
    vi.doUnmock("electron");
    vi.resetModules();
  }
  expect(surfaces.every(s => s.destroyed)).toBe(true);
});

it.runIf(process.platform === "darwin").each([
  "clear click", "clear move", "clear drag", "covered start", "covered end", "approach crosses", "drag crosses",
  "panel edge", "display edge", "other display", "unknown display", "invalid point", "missing end",
  "marks", "reply", "resize", "moving", "settling", "nested", "exception",
] as const)("checks the full pointer path before skipping the WindowServer wait (%s)", async mode => {
  vi.resetModules();
  const surfaces: Panel[] = [];
  const display = { id: 1, bounds: area, workArea: area };
  const bounds = { x: 550, y: 100, width: 300, height: 110 };
  const cursor = { x: 150, y: mode === "approach crosses" ? 150 : 350 };
  const wait = vi.fn(async (_ms: number) => {});
  vi.doMock("node:timers/promises", () => ({ setTimeout: wait }));
  vi.doMock("electron", () => ({
    BrowserWindow: class extends Panel {
      constructor() { super(); surfaces.push(this); }
      getBounds() { return { ...bounds }; }
      setPosition() {}
    },
    screen: {
      getCursorScreenPoint: () => cursor, getDisplayMatching: () => display, getDisplayNearestPoint: () => display,
      getAllDisplays: () => mode === "unknown display" ? [] : [display, { id: 2, bounds: { ...area, x: -1400 } }],
    },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  const { LiveWindows } = await import("../src/main/side-dive/windows.js");
  const windows = new LiveWindows("center", false, vi.fn(), () => true, vi.fn());
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const state = { phase: "acting", caption: "", listening: true, partial: "", busy: true,
      hasMarks: false, usage: 0, en: true, canResume: false } as const;
    await windows.open(state);
    const panel = surfaces[0];
    const input: import("../src/main/side-dive/display-input.js").DesktopInput = {
      action: "drag", displayID: 1, generation: 1, revision: 1, inputRevision: 0, x: 260, y: 460, toX: 1000, toY: 370,
    };
    vi.advanceTimersByTime(100);
    switch (mode) {
      case "clear click": case "clear move":
        input.action = mode === "clear click" ? "click" : "move";
        delete input.toX;
        delete input.toY;
        break;
      case "covered start": input.x = 650; input.y = 140; break;
      case "covered end": input.toX = 650; input.toY = 140; break;
      case "approach crosses": input.x = 1000; input.y = 150; break;
      case "drag crosses": input.y = input.toY = 150; break;
      case "panel edge": input.x = 650; input.y = 212; break;
      case "display edge": input.x = 0; break;
      case "other display": cursor.x = -100; break;
      case "invalid point": input.toX = NaN; break;
      case "missing end": delete input.toY; break;
      case "marks": windows.draw([{ kind: "box", rect: [80, 60, 100, 50], label: "", speed: "fast", window: 12 }]); break;
      case "reply": windows.update({ ...state, reply: { text: "Message" } }); break;
      case "resize": bounds.height++; break;
      case "moving": windows.move(5, 5); vi.advanceTimersByTime(100); break;
      case "settling": panel.emit("resize"); vi.advanceTimersByTime(41); break;
    }
    const send = vi.fn(async () => {
      const clear = mode.startsWith("clear ") || mode === "exception" || mode === "nested";
      expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(!clear);
      if (mode === "exception") throw new Error("interrupted");
      if (mode === "nested") {
        expect(wait).not.toHaveBeenCalled();
        await windows.pointerScope(input, async () => {
          expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(true);
          windows.releasePanelForUser();
          expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(false);
        });
        expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(false);
      } else if (!clear) {
        windows.releasePanelForUser();
        expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(false);
        windows.hit(false);
        expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(true);
        windows.hit(true);
      }
    });
    const result = windows.pointerScope(input, send);
    if (mode === "exception") await expect(result).rejects.toThrow("interrupted");
    else await result;
    expect(send).toHaveBeenCalledOnce();
    expect(wait.mock.calls).toEqual(mode.startsWith("clear ") || mode === "exception" ? [] : [[42]]);
    expect(panel.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(false);
  } finally {
    windows.destroy();
    vi.useRealTimers();
    vi.doUnmock("node:timers/promises");
    vi.doUnmock("electron");
    vi.resetModules();
  }
});

it.runIf(process.platform === "darwin")("retains the native video generation while the first voice connection is negotiating", async () => {
  vi.resetModules();
  const userData = mkdtempSync(join(tmpdir(), "side-dive-negotiation-"));
  const handlers = new Map<string, (event: object) => Promise<void>>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (name: string, fn: (event: object) => Promise<void>) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  });
  const display = { id: 1, bounds: area, workArea: area };
  let release!: (answer: string) => void;
  const answer = new Promise<string>(resolve => { release = resolve; });
  let history: unknown;
  const negotiate = vi.fn(async (_offer, _signal, bootstrap) => {
    history = bootstrap.history;
    return { sdp: await answer, sessionID: "test" };
  });
  const retain = vi.fn();
  const audio = vi.fn(async (_packet: Buffer) => {});
  const frames = vi.fn(async () => ({
    activeDisplayID: 1, generation: 4, revision: 1, captureTime: 10,
    displays: [{ displayID: 1, bounds: [0, 0, 1000, 800], size: [250, 200],
      captureTime: 10, jpeg: "YQ==" }],
  }));
  vi.doMock("electron", () => ({
    ipcMain, powerMonitor: new EventEmitter(), systemPreferences: { getMediaAccessStatus: () => "granted" },
    globalShortcut: { register: () => true, unregister: vi.fn(), isRegistered: () => false },
    BrowserWindow: Panel, nativeImage: {
      createFromBuffer: () => ({ isEmpty: () => false, resize: ({width, height}: {width: number; height: number}) =>
        ({ toBitmap: () => Buffer.alloc(width * height * 4, 40) }) }),
      createFromBitmap: () => ({ isEmpty: () => false, toJPEG: () => Buffer.from("JPEG") }),
    },
    screen: { getCursorScreenPoint: () => ({ x: 10, y: 20 }),
      getDisplayMatching: () => display, getDisplayNearestPoint: () => display },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
  }));
  vi.doMock("../src/main/side-dive/watch.js", () => ({
    WindowWatch: class {
      desktopFrame = frames;
      desktopRetain = retain;
      start() {} async active() {} clear() {} dispose() {}
    },
  }));
  vi.doMock("../src/main/side-dive/native.js", () => ({ nativeTask: () => ({ dispose() {} }) }));
  vi.doMock("../src/main/side-dive/native-peer.js", () => ({
    NativePeer: class {
      audio = audio;
      events: string[] = [];
      async offer() { return "offer"; }
      async answer() {
        this.events.push(JSON.stringify({ type: "session.created", session: { id: "test", history, state_revision: 0 } }));
      }
      async poll() { return { messages: this.events.splice(0), failed: false }; }
      async image() {} close() {}
    },
  }));
  let host: SideDiveHost | undefined;
  try {
    const { SideDiveHost } = await import("../src/main/side-dive/host.js");
    vi.useFakeTimers();
    host = new SideDiveHost({
      userData, binary, language: () => "en", revision: () => 0, trusted: () => true,
      owner: () => ({ employeeId: "test", enterpriseId: "test", serverUrl: "https://example.test" }),
      config: () => ({ agents: [{ id: "assistant" }],
        modelProxy: { baseUrl: "memmy:side-dive/codex", chatPathTemplate: "" },
        systemModels: { sky_dive_model_id: { id: "codex", name: "Test", apiModelId: "sd-fast", realtimeProtocol: "skydive-native" } },
        transport: { realtime: (current: () => boolean) => ({ current, protocol: "skydive-native", negotiate }) },
      }),
      speech: { getTicket: () => "test", refreshTicket: async () => true },
      realtimeMemory: () => ({ lifetime: new AbortController().signal, recall: vi.fn(), prepare: vi.fn() }),
      controls: { getComputerUseSetting: async () => ({ enabled: true, available: true }) },
    } as unknown as ConstructorParameters<typeof SideDiveHost>[0]);
    await handlers.get(SIDE_DIVE_IPC.open)!({});
    const sender = (host as unknown as {windows: {panel: Panel}}).windows.panel.webContents;
    const event = { sender, senderFrame: sender.mainFrame };
    ipcMain.emit("side-dive:panel", event, "listen");
    await vi.advanceTimersByTimeAsync(0);
    expect(negotiate).toHaveBeenCalledOnce();
    expect(history).toMatchObject({ resume: false, remaining_items: 0 });
    const packets = Array.from({length: 247}, (_, i) => Buffer.alloc(1280, i));
    for (const packet of packets) {
      ipcMain.emit("side-dive:pcm", event, packet);
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(retain.mock.calls).toEqual([[4], [4], [4], [4]]);
    expect(frames).toHaveBeenCalledOnce();
    expect(audio).not.toHaveBeenCalled();
    release("answer");
    await vi.advanceTimersByTimeAsync(1);
    expect(Buffer.concat(audio.mock.calls.map(([packet]) => packet)).equals(Buffer.concat(packets))).toBe(true);
    ipcMain.emit("side-dive:panel", event, "mute");
    await vi.advanceTimersByTimeAsync(8000);
    expect(retain).toHaveBeenCalledTimes(4);
    expect(negotiate).toHaveBeenCalledOnce();
  } finally {
    release("answer");
    host?.dispose();
    vi.useRealTimers();
    vi.doUnmock("electron");
    vi.doUnmock("../src/main/side-dive/watch.js");
    vi.doUnmock("../src/main/side-dive/native.js");
    vi.doUnmock("../src/main/side-dive/native-peer.js");
    vi.resetModules();
    rmSync(userData, { recursive: true, force: true });
  }
});
