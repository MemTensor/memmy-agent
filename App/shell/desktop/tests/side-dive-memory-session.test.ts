import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemorySession } from "../src/main/side-dive/memory-session.js";
import { MemoryDebug } from "../src/main/side-dive/memory-debug.js";
import { traceChannel } from "../src/main/side-dive/memory-trace.js";
import { RealtimeMemory } from "../src/main/side-dive/realtime-memory.js";

const key = "Control+Alt+Command+M";
const windows: Viewer[] = [];
const keys = {
  register: vi.fn((_name: string, _toggle: () => void) => true),
  isRegistered: vi.fn(() => false),
  unregister: vi.fn(),
};
const copy = vi.fn();
const folder = vi.fn(async (_path: string) => "");
const create = vi.fn();
class Viewer extends EventEmitter {
  destroyed = false;
  url = "";
  constructor() {
    super();
    create();
    windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit("closed"); }
  setContentProtection = vi.fn();
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  showInactive = vi.fn();
  async loadFile(path: string) { this.url = pathToFileURL(path).href; }
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: {}, setWindowOpenHandler: vi.fn(), getURL: () => this.url,
    isLoading: () => false, send: vi.fn(), ipc: new EventEmitter(),
  });
}
vi.mock("electron", () => ({
  get globalShortcut() { return keys; },
  get BrowserWindow() { return Viewer; },
  get clipboard() { return { writeText: copy }; },
  get shell() { return { openPath: folder }; },
  screen: { getCursorScreenPoint: () => ({}),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 900 } }) },
}));

const ready = { state: "ready", total: 12, indexed: 12, skipped: 0, warmMs: 5 };
describe("SideDive Codex memory session", () => {
  const recall = vi.fn(async (_query: string, _signal: AbortSignal) => ["private evidence"]);
  const prepare = vi.fn(async (_signal: AbortSignal) => ready);
  const feedback = vi.fn();
  let root: string, owner: AbortController, session: MemorySession, debug: MemoryDebug, model: RealtimeMemory;
  const log = () => readFileSync(join(root, "logs/side-dive-memory.jsonl"), "utf8");
  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), "side-dive-session-"));
    owner = new AbortController();
    session = new MemorySession({ get lifetime() { return owner.signal; }, recall, prepare }, root, "panel");
    session.port.feedback = feedback;
    model = new RealtimeMemory(session.port, new AbortController().signal);
    debug = new MemoryDebug(session, () => true);
  });
  afterEach(() => {
    debug.close();
    session.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    windows.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps retrieval, progress, the lease and private diagnostics live without a viewer", async () => {
    model.typed();
    await model.lookup("project", async result => {
      expect(result.historicalReference).toMatchObject([{ content: "private evidence" }]);
    }, "a", { query: "project", progress: "检查资料" });
    expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ progress: "检查资料" }));
    expect(session.view.events.some(e => e.stage === "sent")).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(session.view.index).toEqual(ready);
    expect(windows).toHaveLength(0);
    const old = owner;
    owner = new AbortController();
    old.abort();
    expect(session.view.events.map(row => row.stage)).toEqual(["invalidated"]);
    expect(feedback).toHaveBeenCalledWith({ stage: "invalidated" });
    expect(session.port.lifetime).toBe(owner.signal);
    session.close();
    session.close();
    expect(prepare.mock.calls[0]![0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(prepare).toHaveBeenCalledTimes(3);
    const data = log();
    for (const name of ["open", "lookup", "progress_received", "retrieved", "sent", "index", "invalidated", "close"])
      expect(data).toContain('"stage":"' + name + '"');
    expect(data).not.toContain("private evidence");
    expect(data).not.toContain("检查资料");
  });

  it("replays the current view, allows capture and closes without interrupting an in-flight lookup", async () => {
    debug.bind();
    debug.bind();
    expect(keys.register).toHaveBeenCalledExactlyOnceWith(key, expect.any(Function));
    const toggle = keys.register.mock.calls[0]![1];
    expect(windows).toHaveLength(0);
    await model.lookup("first", async () => {});
    toggle();
    await vi.advanceTimersByTimeAsync(0);
    const first = windows[0]!;
    expect(first.webContents.send).toHaveBeenCalledWith(traceChannel, expect.objectContaining({
      index: ready, events: expect.arrayContaining([expect.objectContaining({ query: "first" })]),
    }));
    const frame = { senderFrame: first.webContents.mainFrame };
    first.webContents.ipc.emit(traceChannel, { senderFrame: {} }, "copy");
    expect(copy).not.toHaveBeenCalled();
    first.webContents.ipc.emit(traceChannel, frame, "copy");
    first.webContents.ipc.emit(traceChannel, frame, "folder");
    expect(copy).toHaveBeenCalledOnce();
    expect(copy.mock.calls[0]![0]).not.toContain("private evidence");
    expect(folder).toHaveBeenCalledWith(session.directory);
    const pending = Promise.withResolvers<string[]>();
    recall.mockReturnValueOnce(pending.promise);
    const send = vi.fn(async () => {});
    const delivery = model.lookup("second", send);
    toggle();
    expect(first.destroyed).toBe(true);
    expect(first.webContents.ipc.listenerCount(traceChannel)).toBe(0);
    const count = first.webContents.send.mock.calls.length;
    pending.resolve(["second evidence"]);
    await delivery;
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ historicalReference: [{ content: "second evidence" }] }));
    expect(first.webContents.send).toHaveBeenCalledTimes(count);
    toggle();
    await vi.advanceTimersByTimeAsync(0);
    const second = windows[1]!;
    expect(second.webContents.send).toHaveBeenCalledWith(traceChannel, expect.objectContaining({
      events: expect.arrayContaining([expect.objectContaining({ query: "second" })]),
    }));
    second.destroy();
    expect(second.webContents.ipc.listenerCount(traceChannel)).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(prepare).toHaveBeenCalledTimes(2);
    toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(windows).toHaveLength(3);
    for (const win of windows) expect(win.setContentProtection.mock.calls).toEqual([[false]]);
    debug.close();
    toggle();
    expect(keys.unregister).toHaveBeenCalledExactlyOnceWith(key);
    expect(windows.every(w => w.destroyed)).toBe(true);
    expect(windows).toHaveLength(3);
  });

  it.each(["conflict", "refused", "exception"])("does not release a shortcut it never acquired (%s)", async mode => {
    if (mode === "conflict") keys.isRegistered.mockReturnValueOnce(true);
    if (mode === "refused") keys.register.mockReturnValueOnce(false);
    if (mode === "exception") keys.register.mockImplementationOnce(() => { throw Error("unavailable"); });
    debug.bind();
    await model.lookup("test", async () => {});
    debug.close();
    expect(recall).toHaveBeenCalledOnce();
    expect(keys.unregister).not.toHaveBeenCalled();
    expect(windows).toHaveLength(0);
  });

  it("isolates construction, load and send failures and ignores late loads after a rapid toggle", async () => {
    debug.bind();
    const toggle = keys.register.mock.calls[0]![1];
    create.mockImplementationOnce(() => { throw Error("unavailable"); });
    toggle();
    vi.spyOn(Viewer.prototype, "loadFile").mockRejectedValueOnce(Error("load"));
    toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(windows[0]!.destroyed).toBe(true);
    toggle();
    toggle();
    toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(windows[1]!.showInactive).not.toHaveBeenCalled();
    expect(windows[2]!.showInactive).toHaveBeenCalledOnce();
    windows[2]!.webContents.send.mockImplementationOnce(() => { throw Error("renderer stopped"); });
    const before = windows[2]!.webContents.send.mock.calls.length;
    await model.lookup("still active", async () => {});
    expect(windows[2]!.webContents.send).toHaveBeenCalledTimes(before);
    expect(recall).toHaveBeenCalledOnce();
    expect(session.view.events.at(-1)?.stage).toBe("sent");
    await vi.advanceTimersByTimeAsync(2000);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(log()).toContain("debug_window_failed");
    expect(log()).toContain("debug_publish_failed");
  });
});
