import { afterEach, describe, expect, it, vi } from "vitest";
import { dragAnchor, dragSample, inputOffsets, panelLayout, panelShift } from "../src/main/side-dive/panel-layout.js";
import { panelLocation, type Area } from "../src/main/side-dive/preferences.js";

const primary = { x: -1440, y: 25, width: 1440, height: 875 };
const smaller = { x: 0, y: -30, width: 420, height: 185 };

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("electron");
  vi.restoreAllMocks();
});

describe("SideDive panel on simulated displays", () => {
  it.runIf(process.platform === "darwin")("includes the side action and standalone network pill when aligning glass surfaces", async () => {
    vi.doMock("electron", () => ({}));
    const { LiveWindows } = await import("../src/main/side-dive/windows.js");
    const update = vi.fn(() => true);
    const panel = {
      isDestroyed: () => false, getNativeWindowHandle: () => "panel", webContents: { send: vi.fn() },
    };
    const windows = Object.assign(Object.create(LiveWindows.prototype), { panel, surface: { update }, ready: true });
    const bar = [20, 9, 240, 36], clear = [268, 9, 154, 36], empty = [0, 0, 0, 0];
    const rects = [...bar, ...empty, ...clear, ...empty];
    windows.glass(rects);
    expect(update).toHaveBeenCalledWith("panel", rects);
    expect(windows.content).toBe(402);
    windows.glass([...bar, ...empty, ...empty, ...empty]);
    expect(windows.content).toBe(240);
    windows.glass([...empty, 20, 55, 110, 36, 138, 55, 154, 36, ...empty]);
    expect(windows.content).toBe(272);
    expect(windows.contentCenter).toBe(156);
    windows.glass([...bar, 20, 51, 448, 28, ...clear, ...empty]);
    expect(windows.content).toBe(448);
    windows.presentation = {};
    windows.glass([...empty, 170, 55, 110, 28, ...empty, 160, 89, 130, 28]);
    expect(windows.content).toBe(130);
    expect(windows.contentCenter).toBe(225);
    expect(windows.surfaceBottom).toBe(117);
    windows.glass([...bar, ...empty, 10, 10, -1, 36, ...empty]);
    windows.glass(rects.slice(0, 11));
    expect(update).toHaveBeenCalledTimes(5);
  });
  it("keeps the input and its icon centred as the action appears, even with the longest transcript", () => {
    for (const panel of [primary, smaller, { ...primary, width: 533 }]) {
      for (const position of ["left", "center", "right"] as const) {
        const win = panelLocation(position, panel, 140, true);
        const idle = panelLocation(position, panel, 140);
        for (const action of [129, 162, 185]) {
          for (const input of [110, 240, 429, 448]) {
            const actual = Math.min(input, win.width - 40 - action);
            const caption = Math.min(448, win.width - 40);
            const offset = inputOffsets(position, win.width, actual, caption, action);
            const middle = win.width / 2 + offset.input;
            expect(middle - actual / 2).toBeGreaterThanOrEqual(20);
            expect(middle + actual / 2 + action).toBeLessThanOrEqual(win.width - 20);
            expect(middle + offset.caption - caption / 2).toBeGreaterThanOrEqual(20);
            expect(middle + offset.caption + caption / 2).toBeLessThanOrEqual(win.width - 20);
            if (position === "center" && panel === primary) {
              expect(win.x + middle).toBe(idle.x + idle.width / 2);
              expect(offset.caption).toBe(0);
            }
            if (position === "left") expect(middle - actual / 2).toBe(20);
            if (position === "right") expect(middle + actual / 2 + action).toBe(win.width - 20);
          }
        }
      }
    }
  });
  it.each([primary, smaller, { x: 1200, y: -980, width: 533, height: 400 }])(
    "positions the visible content, including the orb, relative to work area $x,$y",
    (area) => {
      for (const position of ["left", "center", "right"] as const) {
        const win = panelLocation(position, area, 600);
        expect(win.width).toBe(Math.min(509, area.width - 24));
        expect(win.x).toBeGreaterThanOrEqual(area.x);
        expect(win.x + win.width).toBeLessThanOrEqual(area.x + area.width);
        expect(win.y).toBe(area.y + 1);
        expect(win.y + win.height).toBeLessThanOrEqual(area.y + area.height);
        for (const w of [55, 240, 429, 448]) {
          const visible = Math.min(w, win.width - 40);
          const mid = win.x + win.width / 2 + panelShift(position, win.width, visible);
          const edge = visible / 2 + 20;
          if (position === "left") expect(mid - area.x).toBe(edge);
          if (position === "right") expect(area.x + area.width - mid).toBe(edge);
          if (position === "center") expect(Math.abs(mid - area.x - area.width / 2)).toBeLessThanOrEqual(0.5);
        }
      }
    },
  );

  it("keeps small screens scrollable while allowing eight text lines on larger ones", () => {
    expect(panelLayout("right", 875)).toEqual({ position: "right", maxHeight: 360, editorHeight: 160 });
    expect(panelLayout("left", 300)).toEqual({ position: "left", maxHeight: 299, editorHeight: 120 });
    expect(panelLayout("center", 98)).toEqual({ position: "center", maxHeight: 97, editorHeight: 39 });
    expect(panelLocation("center", { ...smaller, height: 40 }, 1).height).toBe(39);
  });

  it("distinguishes a short slow drag, a flick, and release after waiting", () => {
    const start = { at: 10, distance: 0, velocity: 0 };
    const fast = dragSample(start, 22, 20);
    const slow = dragSample(start, 22, 810);
    const paused = dragSample(fast, 0, 810);
    expect(fast.velocity).toBeCloseTo(2200 * (1 - Math.exp(-0.2)), 6);
    expect(dragAnchor("center", 1440, 240, 742, fast)).toBe("right");
    expect(dragAnchor("center", 1440, 240, 742, slow)).toBe("center");
    expect(dragAnchor("center", 1440, 240, 742, paused)).toBe("center");
    expect(dragAnchor("center", 1440, 240, 672, { ...start, distance: -48 })).toBe("left");
    expect(dragAnchor("right", 1440, 240, 1260, { ...start, distance: -40 })).toBe("right");
    expect(dragAnchor("right", 1440, 240, 1240, { ...start, distance: -60 })).toBe("center");
    expect(dragAnchor("left", 1440, 240, 780, { ...start, distance: 640 })).toBe("right");
    expect(dragAnchor("right", 1440, 240, 610, { ...start, distance: -690 })).toBe("left");
    expect(dragAnchor("center", 420, 240, 175, { ...start, distance: -35 })).toBe("left");
    expect(dragAnchor("center", 420, 240, 112, fast)).toBe("left");
    expect(dragAnchor("center", 420, 240, 302, slow)).toBe("right");
  });

  it("places a reply inside the desktop work area without obscuring the composer or an existing annotation", async () => {
    vi.doMock("electron", () => ({}));
    const { replyBounds } = await import("../src/main/side-dive/windows.js");
    const composer = panelLocation("left", primary, 130);
    const mark = { x: -565, y: 44, width: 520, height: 280 };
    const cursor = { x: -1000, y: 70 };
    const reply = replyBounds(primary, composer, cursor, [mark]);
    expect(reply.x).toBeGreaterThanOrEqual(primary.x);
    expect(reply.x + reply.width).toBeLessThanOrEqual(primary.x + primary.width);
    expect(reply.y).toBeGreaterThanOrEqual(Math.max(composer.y + composer.height, mark.y + mark.height));
    expect(reply.y + reply.height).toBeLessThanOrEqual(primary.y + primary.height);
    const narrowReply = replyBounds(smaller, panelLocation("center", smaller, 60), { x: 60, y: 15 }, []);
    expect(narrowReply.y).toBeGreaterThanOrEqual(smaller.y + 65);
    expect(narrowReply.width).toBeLessThan(smaller.width);
    expect(narrowReply.y + narrowReply.height).toBeLessThanOrEqual(smaller.y + smaller.height);
  });

  it("moves between displays using the visible centre, then reclamps on a work area change", async () => {
    const displays = [{ id: 1, workArea: primary }, { id: 2, workArea: { ...smaller } }];
    const screen = {
      getDisplayMatching: (b: Area) => displays[Number(b.x + b.width / 2 >= 0)],
      getDisplayNearestPoint: ({ x }: { x: number }) => displays[Number(x >= 0)],
    };
    vi.doMock("electron", () => ({ screen }));
    const { LiveWindows } = await import("../src/main/side-dive/windows.js");
    let frame = panelLocation("right", primary, 325);
    const send = vi.fn();
    const panel = {
      getBounds: () => ({ ...frame }),
      setBounds: (b: Area) => (frame = b),
      setPosition: (x: number, y: number) => (frame = { ...frame, x, y }),
      webContents: { send },
      isDestroyed: () => false,
    };
    // No native windows, cursor access or visual layer.
    const windows: InstanceType<typeof LiveWindows> = Object.assign(Object.create(LiveWindows.prototype), {
      panel, position: "right", content: 240, ready: true, closed: false,
    });
    windows.move(195, 0, 500);
    expect(frame.x + frame.width / 2).toBeLessThan(0);
    expect(windows.snap()).toBe("left");
    expect(frame).toEqual({ x: 0, y: -29, width: 396, height: 184 });
    expect(send).toHaveBeenLastCalledWith("side-dive:layout", panelLayout("left", 185));
    displays[1].workArea.height = 150;
    windows.snap("right");
    windows.adjust(600);
    expect(frame).toEqual({ x: 24, y: -29, width: 396, height: 149 });
    expect(send).toHaveBeenLastCalledWith("side-dive:layout", panelLayout("right", 150));
    windows.move(-380, 55, 500);
    expect(windows.snap()).toBe("right");
    expect(frame.x).toBe(-509);
    expect(send).toHaveBeenLastCalledWith("side-dive:layout", panelLayout("right", 875));
    windows.adjust(325);
    expect(frame.height).toBe(325);
  });
});
it("never carries a history preview through minimize or a draft through account changes and lock", async () => {
  const { EventEmitter } = await import("node:events");
  const { tmpdir } = await import("node:os");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const userData = mkdtempSync(join(tmpdir(), "side-dive-panel-history-"));
  const ipcMain = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const powerMonitor = new EventEmitter();
  const globalShortcut = { isRegistered: () => false, register: () => true, unregister: vi.fn() };
  vi.doMock("electron", () => ({ ipcMain, powerMonitor, globalShortcut }));
  const { SideDiveHost } = await import("../src/main/side-dive/host.js");
  let employeeId = "a";
  const host = new SideDiveHost({
    userData,
    owner: () => ({ enterpriseId: "test", serverUrl: "https://example.test", employeeId }),
    config: () => ({
      agents: [{ id: "assistant" }],
      modelProxy: { baseUrl: "https://example.test/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
    }),
    speech: { getTicket: () => null, refreshTicket: async () => false },
    revision: () => 0,
  } as unknown as ConstructorParameters<typeof SideDiveHost>[0]);
  const sender = {};
  const post = (command: string, value?: unknown) => ipcMain.emit("side-dive:panel", sender, command, value);
  const draft = () => (host as unknown as { draftText: string }).draftText;
  const open = () => {
    const runner = {
      draft: vi.fn(), close: vi.fn(), menu: vi.fn(), resume: vi.fn(), state: { phase: "error", busy: false },
    };
    const voice = { draft: vi.fn(), dispose: vi.fn(), typed: vi.fn() };
    const windows = { sender: (event: object) => event === sender, forgetDragFocus: vi.fn(), returnFocus: vi.fn(), destroy: vi.fn(), canRetry: vi.fn(() => true) };
    Object.assign(host, { runner, voice, windows });
    return { windows, runner, voice };
  };
  try {
    host.sync();
    const { runner, voice, windows } = open();
    post("draft", "尚未提交");
    post("recall", "open example");
    expect(runner.draft).toHaveBeenLastCalledWith(true, "");
    expect(voice.draft).toHaveBeenLastCalledWith("open example");
    ipcMain.emit("side-dive:panel", {}, "recall", "untrusted");
    expect(voice.draft).toHaveBeenCalledTimes(2);
    post("hide");
    expect(windows.returnFocus).toHaveBeenCalledOnce();
    expect(windows.destroy).toHaveBeenCalledOnce();
    expect(draft()).toBe("尚未提交");
    const reopened = open();
    post("recall", "old");
    employeeId = "b";
    host.sync();
    expect(reopened.windows.returnFocus).not.toHaveBeenCalled();
    expect(reopened.windows.destroy).toHaveBeenCalledOnce();
    expect(draft()).toBe("");
    const second = open();
    const gate = host as unknown as { blockEditor(kind: "menuOpen", value: boolean): void };
    post("composition", true);
    post("draft", "xin");
    expect(second.voice.draft).toHaveBeenLastCalledWith("xin");
    expect(second.runner.draft).not.toHaveBeenCalled();
    expect(draft()).toBe("");
    gate.blockEditor("menuOpen", true);
    post("resume");
    post("submit", "xin");
    expect(second.runner.resume).not.toHaveBeenCalled();
    expect(second.voice.typed).not.toHaveBeenCalled();
    gate.blockEditor("menuOpen", false);
    expect(second.runner.menu.mock.calls).toEqual([[true]]);
    post("composition", "新草稿");
    expect(second.runner.draft).toHaveBeenLastCalledWith(true, "新草稿");
    expect(second.voice.draft).toHaveBeenLastCalledWith("新草稿");
    expect(second.runner.menu.mock.calls).toEqual([[true], [false]]);
    expect(second.runner.draft.mock.invocationCallOrder[0]).toBeLessThan(second.runner.menu.mock.invocationCallOrder[1]);
    expect(draft()).toBe("新草稿");
    gate.blockEditor("menuOpen", true);
    post("composition", true);
    post("composition", "新草稿");
    expect(second.runner.menu.mock.calls).toEqual([[true], [false], [true]]);
    gate.blockEditor("menuOpen", false);
    expect(second.runner.menu.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(second.runner.resume).not.toHaveBeenCalled();

    const { unsent } = host as unknown as { unsent: import("../src/main/side-dive/unsent.js").UnsentInstruction };
    post("submit", "first");
    const ticket = unsent.fail("first", "retry")!;
    post("retry", "first");
    post("retry", ticket.id + 1);
    expect(second.voice.typed.mock.calls).toEqual([["first"]]);
    post("retry", ticket.id);
    post("retry", ticket.id);
    expect(second.voice.typed.mock.calls).toEqual([["first"], ["first"]]);
    const changed = unsent.fail("first", "retry")!;
    post("draft", "changed");
    post("draft", "");
    post("retry", changed.id);
    expect(second.voice.typed).toHaveBeenCalledTimes(2);
    post("submit", "second");
    const stale = unsent.fail("second", "retry")!;
    second.windows.canRetry.mockReturnValueOnce(false);
    post("retry", stale.id);
    post("retry", stale.id);
    expect(second.voice.typed).toHaveBeenCalledTimes(3);
    post("submit", "third");
    const busy = unsent.fail("third", "retry")!;
    second.runner.state.busy = true;
    post("retry", busy.id);
    second.runner.state.busy = false;
    post("retry", busy.id);
    expect(second.voice.typed).toHaveBeenCalledTimes(4);
    const complete = "分别发了什么消息，按原文整理。".repeat(690);
    post("draft", complete);
    expect(draft()).toBe(complete);
    post("submit", complete);
    expect(second.voice.typed).toHaveBeenCalledTimes(5);
    expect(second.voice.typed).toHaveBeenLastCalledWith(complete);
    post("draft", "本地草稿");
    powerMonitor.emit("lock-screen");
    expect(second.windows.returnFocus).not.toHaveBeenCalled();
    expect(second.windows.destroy).toHaveBeenCalledOnce();
    expect(draft()).toBe("");
  } finally {
    host.dispose();
    rmSync(userData, { recursive: true, force: true });
  }
});
