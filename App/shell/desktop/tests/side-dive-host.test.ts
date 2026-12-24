import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIDE_DIVE_IPC } from "@memmy/desktop-interface";
import { describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import type { SideDiveHost as Host } from "../src/main/side-dive/host.js";

describe("SideDive settings bridge", () => {
  it("requires a stopped panel before changing mode and discards the previous session", async () => {
    vi.doMock("electron", () => ({}));
    try {
      const { SideDiveHost } = await import("../src/main/side-dive/host.js");
      const host = Object.assign(Object.create(SideDiveHost.prototype), {
        version: 0, memoryMode: false, windows: { focus: vi.fn() }, runner: { state: { busy: true } },
        start: vi.fn(async () => {}), hide: vi.fn(() => { host.windows = undefined; host.memoryMode = false; }),
      });
      await expect(host.open(true)).rejects.toThrow("side_dive_switch_busy");
      expect(host.hide).not.toHaveBeenCalled();
      expect(host.start).not.toHaveBeenCalled();
      host.runner.state = {};
      await host.open(true);
      expect(host.hide).toHaveBeenCalledOnce();
      expect(host.memoryMode).toBe(true);
      host.windows = { focus: vi.fn() };
      await host.open();
      expect(host.hide).toHaveBeenCalledTimes(2);
      expect(host.memoryMode).toBe(false);
      expect(host.start).toHaveBeenCalledTimes(2);
    } finally { vi.doUnmock("electron"); vi.resetModules(); }
  });
  it("rechecks an interrupted live reader without replacing the panel or interrupting active work", async () => {
    vi.doMock("electron", () => ({}));
    try {
      const { SideDiveHost } = await import("../src/main/side-dive/host.js");
      const captureChanged = vi.fn();
      const windows = { focus: vi.fn() };
      const watch = { permissions: vi.fn().mockResolvedValue({ screenRecording: true, accessibility: true }) };
      const desktop = {
        captureStatus: "unavailable",
        next: vi.fn().mockResolvedValue(undefined),
        markUnavailable: vi.fn(),
        reset: vi.fn(),
      };
      const runner = { state: {} as Partial<import("../src/main/side-dive/contract.js").PanelState> };
      const host = Object.assign(Object.create(SideDiveHost.prototype), {
        o: { captureChanged }, windows, watch, desktop, runner, draftText: "draft",
      });
      host.publishCapture();
      host.publishCapture();
      expect(captureChanged.mock.calls).toEqual([["unavailable"]]);
      for (const state of [{ busy: true }, { listening: true }, { reviewId: 2 }, { canResume: true }]) {
        runner.state = state;
        await expect(host.open()).rejects.toThrow("unavailable");
      }
      expect(watch.permissions).not.toHaveBeenCalled();
      runner.state = {};
      await expect(host.open()).rejects.toThrow("recheck");
      expect(desktop.markUnavailable).toHaveBeenCalledOnce();
      expect(desktop.reset).not.toHaveBeenCalled();
      desktop.next.mockImplementationOnce(async () => {
        runner.state.listening = true;
        return { current: () => true };
      });
      await expect(host.open()).rejects.toThrow("recheck");
      expect(desktop.reset).not.toHaveBeenCalled();
      runner.state = {};
      desktop.next.mockImplementationOnce(async () => {
        desktop.captureStatus = "verified";
        return { current: () => true };
      });
      await Promise.all([host.open(), host.open()]);
      expect(desktop.reset).toHaveBeenCalledOnce();
      expect(watch.permissions).toHaveBeenCalledTimes(3);
      expect(captureChanged.mock.calls).toEqual([["unavailable"], ["verified"]]);
      expect(host.windows).toBe(windows);
      expect(host.draftText).toBe("draft");
    } finally { vi.doUnmock("electron"); vi.resetModules(); }
  });

  it("retires the current model before opening the next listener on task-only stop", async () => {
    vi.doMock("electron", () => ({}));
    try {
      const { SideDiveHost } = await import("../src/main/side-dive/host.js");
      const history: string[] = [];
      const host = Object.assign(Object.create(SideDiveHost.prototype), {
        runner: { state: { listening: true }, stop: (scope: string) => history.push(scope) },
        voice: { end: () => history.push("mute"), cancelTurn: () => history.push("listen") },
        voiceAllowed: () => true,
      });
      host.stop(true);
      expect(history).toEqual(["task", "listen"]);
      host.stop(false);
      expect(history).toEqual(["task", "listen", "mute", "session"]);
    } finally { vi.doUnmock("electron"); vi.resetModules(); }
  });

  it("checks the sender before loading an account, isolates preferences and removes all bindings on disposal", async () => {
    const userData = mkdtempSync(join(tmpdir(), "side-dive-ipc-"));
    const handlers = new Map<string, (event: object, patch?: unknown) => unknown>();
    const shortcuts = new Set<string>();
    const ipcMain = Object.assign(new EventEmitter(), {
      handle: (name: string, fn: (event: object, patch?: unknown) => unknown) => {
        if (handlers.has(name)) throw Error("Duplicate handler");
        handlers.set(name, fn);
      },
      removeHandler: (name: string) => handlers.delete(name),
    });
    const powerMonitor = new EventEmitter();
    const globalShortcut = {
      isRegistered: (key: string) => shortcuts.has(key) || key === "Control+F7",
      register: (key: string) => !!shortcuts.add(key),
      unregister: (key: string) => shortcuts.delete(key),
    };
    vi.doMock("electron", () => ({ ipcMain, powerMonitor, globalShortcut }));
    let host: Host | undefined;
    try {
      const { SideDiveHost } = await import("../src/main/side-dive/host.js");
      const trusted = {};
      let employeeId: string | null = "a";
      const owner = vi.fn(
        () => employeeId && { employeeId, enterpriseId: "test", serverUrl: "https://example.test" },
      );
      let configured = true;
      const getComputerUseSetting = vi.fn(async () => ({ enabled: false, available: true }));
      const options = {
        userData,
        owner,
        config: () => !configured ? null : ({
          agents: [{ id: "assistant" }],
          modelProxy: { baseUrl: "https://example.test/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
        }),
        speech: { getTicket: () => null, refreshTicket: async () => false },
        trusted: (e: object) => e === trusted,
        revision: () => 0,
        controls: { getComputerUseSetting },
      } as unknown as ConstructorParameters<typeof SideDiveHost>[0];
      host = new SideDiveHost(options);
      const controlPermissions = vi.fn();
      const runtime = host as unknown as { windows?: unknown; voice?: unknown; runner?: unknown };
      runtime.windows = { sender: (event: object) => event === trusted };
      runtime.runner = { state: { controlPermissionId: 3 }, controlPermissions };
      runtime.voice = {};
      ipcMain.emit("side-dive:panel", {}, "control-settings", 3);
      ipcMain.emit("side-dive:panel", trusted, "control-settings", 2);
      ipcMain.emit("side-dive:panel", trusted, "control-settings", "3");
      ipcMain.emit("side-dive:panel", trusted, "control-settings", 3);
      ipcMain.emit("side-dive:panel", trusted, "recheck-control", 3);
      expect(controlPermissions.mock.calls).toEqual([[3, true], [3, false]]);
      const hideReply = vi.fn(), remove = vi.fn(), dismiss = vi.fn();
      const state = { hasMarks: true, busy: true };
      runtime.windows = { sender: (event: object) => event === trusted, hideReply };
      runtime.runner = { state, remove, dismiss };
      ipcMain.emit("side-dive:panel", {}, "clear");
      expect(hideReply).not.toHaveBeenCalled();
      ipcMain.emit("side-dive:panel", trusted, "clear");
      expect(hideReply).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
      expect(dismiss).not.toHaveBeenCalled();
      state.busy = false;
      ipcMain.emit("side-dive:panel", trusted, "clear");
      expect(dismiss).toHaveBeenCalledOnce();
      state.hasMarks = false;
      ipcMain.emit("side-dive:panel", trusted, "clear");
      expect(hideReply).toHaveBeenCalledTimes(3);
      expect(dismiss).toHaveBeenCalledOnce();
      runtime.windows = runtime.runner = runtime.voice = undefined;
      expect([...handlers.keys()].sort()).toEqual(Object.values(SIDE_DIVE_IPC).sort());
      for (const fn of handlers.values()) expect(() => fn({})).toThrow("unavailable");
      expect(owner).not.toHaveBeenCalled();
      const status = handlers.get(SIDE_DIVE_IPC.status)!;
      const configure = handlers.get(SIDE_DIVE_IPC.configure)!;
      const open = handlers.get(SIDE_DIVE_IPC.open)!;
      expect(status(trusted)).toEqual({ preferences: defaults, shortcutAvailable: true, open: false });
      const signal = vi.fn();
      runtime.windows = { focus: vi.fn(), signal };
      await open(trusted);
      expect(signal).not.toHaveBeenCalled();
      await open(trusted, "first-use");
      expect(signal).toHaveBeenCalledExactlyOnceWith("input-hint");
      runtime.windows = undefined;
      for (const connection of ["qwen", "codex", "realtime", "chat"])
        expect(() => configure(trusted, { connection })).toThrow("Invalid");
      expect(() => configure(trusted, { realtimeAudio: true })).toThrow("unavailable");
      expect(() => configure(trusted, { cloudMicSensitivity: "standard" })).toThrow("unavailable");
      expect(() => configure(trusted, { ticket: "unexpected" })).toThrow("Invalid");
      expect(() => configure(trusted, { shortcut: "Control+F7" })).toThrow("unavailable");
      expect(shortcuts).toEqual(new Set([defaults.shortcut]));
      expect(configure(trusted, { instructions: "short answers", shortcut: "Alt+F8" })).toMatchObject({
        preferences: { instructions: "short answers" },
      });
      expect(shortcuts).toEqual(new Set(["Alt+F8"]));
      await expect(open(trusted)).rejects.toThrow("could not start");
      expect(getComputerUseSetting).not.toHaveBeenCalled();
      configured = false;
      expect(status(trusted)).toMatchObject({ accountUnavailable: true, shortcutAvailable: false });
      expect(shortcuts.size).toBe(0);
      expect(() => configure(trusted, { shortcut: "Alt+F9" })).toThrow("Sign in");
      await expect(open(trusted)).rejects.toThrow("could not start");
      expect(getComputerUseSetting).not.toHaveBeenCalled();
      configured = true;
      expect(status(trusted)).not.toHaveProperty("accountUnavailable");
      expect(shortcuts).toEqual(new Set(["Alt+F8"]));
      employeeId = "b";
      expect(status(trusted)).toMatchObject({ preferences: defaults });
      employeeId = null;
      expect(status(trusted)).toMatchObject({ accountUnavailable: true, shortcutAvailable: false, open: false });
      expect(shortcuts.size).toBe(0);
      expect(() => configure(trusted, { speed: "balanced" })).toThrow("Sign in");
      employeeId = "a";
      expect(status(trusted)).toMatchObject({
        preferences: { instructions: "short answers", shortcut: "Alt+F8" },
      });
      host.dispose();
      host.dispose();
      expect(handlers.size).toBe(0);
      expect(ipcMain.eventNames()).toEqual([]);
      expect(powerMonitor.eventNames()).toEqual([]);
      expect(shortcuts.size).toBe(0);
      for (const fn of [status, configure, open]) expect(() => fn(trusted)).toThrow("unavailable");
      host = new SideDiveHost(options);
      expect(handlers.size).toBe(Object.keys(SIDE_DIVE_IPC).length);
    } finally {
      host?.dispose();
      vi.doUnmock("electron");
      rmSync(userData, { recursive: true, force: true });
    }
  });
});
