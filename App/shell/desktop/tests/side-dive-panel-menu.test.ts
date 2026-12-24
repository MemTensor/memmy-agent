import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, ContextMenuParams } from "electron";
import { PanelMenu } from "../src/main/side-dive/panel-menu.js";
import { LiveWindows } from "../src/main/side-dive/windows.js";

const build = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ Menu: { buildFromTemplate: build } }));

function fixture(en = true) {
  const url = "file:///side-dive.html";
  const webContents = {
    isDestroyed: vi.fn(() => false), getURL: vi.fn(() => url), mainFrame: {},
    send: vi.fn(), cut: vi.fn(), copy: vi.fn(), paste: vi.fn(),
  };
  const panel = {
    webContents, isFocused: vi.fn(() => true), isVisible: () => true, isDestroyed: () => false,
    getNativeWindowHandle: () => Buffer.alloc(8), show: vi.fn(), focus: vi.fn(),
  };
  const request = {
    frame: webContents.mainFrame, pageURL: url, frameURL: url, isEditable: true, formControlType: "text-area",
    editFlags: { canCut: false, canCopy: true, canPaste: true },
  } as unknown as ContextMenuParams;
  const current = vi.fn(() => true);
  const pause = vi.fn();
  const track = vi.fn(() => true);
  const menu = new PanelMenu(panel as unknown as BrowserWindow, url, en, current, pause, track);
  const popup = vi.fn(), closePopup = vi.fn();
  build.mockReturnValue({ popup, closePopup });
  const close = () => popup.mock.calls.at(-1)![0].callback();
  type Item = { label: string; enabled: boolean; click(): void };
  const items = () => build.mock.calls.at(-1)![0] as Item[];
  return { current, panel, pause, webContents, track, request, menu, popup, close, closePopup, items };
}

beforeEach(() => build.mockReset());
describe("launcher menu and focus", () => {
  it("accepts only an editable main-frame textarea in the current launcher", () => {
    const f = fixture();
    for (const patch of [
      { frame: null }, { frame: {} }, { frameURL: "file:///other" }, { pageURL: "file:///other" },
      { isEditable: false }, { formControlType: "input-password" },
    ]) f.menu.show({ ...f.request, ...patch } as ContextMenuParams);
    f.panel.isFocused.mockReturnValueOnce(false);
    f.menu.show(f.request);
    f.current.mockReturnValueOnce(false);
    f.menu.show(f.request);
    expect(build).not.toHaveBeenCalled();
    expect(f.pause).not.toHaveBeenCalled();
  });

  it.each([true, false])("pauses exactly once and scopes explicit edit commands to the panel (English=%s)", (en) => {
    const f = fixture(en);
    f.menu.show(f.request);
    f.menu.show(f.request);
    expect(f.pause.mock.calls).toEqual([[true]]);
    expect(f.popup).toHaveBeenCalledTimes(1);
    expect(f.webContents.send).toHaveBeenCalledWith("side-dive:menu", true);
    expect(f.items().map((i) => i.label)).toEqual(en ? ["Cut", "Copy", "Paste"] : ["剪切", "复制", "粘贴"]);
    expect(f.items().map((i) => i.enabled)).toEqual([false, true, true]);
    const [cut, copy, paste] = f.items();
    expect(f.webContents.paste).not.toHaveBeenCalled();
    cut.click();
    expect(f.webContents.cut).not.toHaveBeenCalled();
    copy.click();
    expect(f.webContents.copy).toHaveBeenCalledOnce();
    paste.click();
    expect(f.webContents.paste).toHaveBeenCalledOnce();
    f.close();
    f.close();
    expect(f.webContents.send).toHaveBeenLastCalledWith("side-dive:menu", false, true);
    expect(f.pause.mock.calls).toEqual([[true], [false]]);
    paste.click();
    expect(f.webContents.paste).toHaveBeenCalledOnce();
  });

  it("rejects delayed commands after focus, owner, frame or generation changes", () => {
    const f = fixture();
    f.menu.show(f.request);
    const old = f.items()[2];
    f.track.mockReturnValue(false);
    old.click();
    f.close();
    expect(f.webContents.send).toHaveBeenLastCalledWith("side-dive:menu", false, false);
    f.track.mockReturnValue(true);
    f.menu.show(f.request);
    old.click();
    const paste = f.items()[2];
    f.panel.isFocused.mockReturnValueOnce(false);
    paste.click();
    f.current.mockReturnValueOnce(false);
    paste.click();
    f.webContents.mainFrame = {};
    paste.click();
    expect(f.webContents.paste).not.toHaveBeenCalled();
    f.menu.destroy();
    expect(f.closePopup).toHaveBeenCalledOnce();
    f.close();
    expect(f.pause.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("clears a failed popup without accepting, cancelling, or issuing a command", () => {
    const f = fixture();
    f.popup.mockImplementation(() => { throw Error("popup"); });
    f.menu.show(f.request);
    expect(f.menu.open).toBe(false);
    expect(f.pause.mock.calls).toEqual([[true], [false]]);
    expect(f.webContents.send.mock.calls).toEqual([["side-dive:menu", true], ["side-dive:menu", false, true]]);
    expect(f.webContents.paste).not.toHaveBeenCalled();
  });

  it("releases only our own live editor for a drag without hiding it or reactivating another app", () => {
    const f = fixture();
    const panel = Object.assign(f.panel, { blur: vi.fn(), isMinimized: () => false });
    Object.assign(f.webContents, { isCrashed: () => false });
    const windows: LiveWindows = Object.assign(Object.create(LiveWindows.prototype), {
      ready: true, closed: false, panel, editorMenu: f.menu, current: f.current,
    });
    expect(windows.yieldDragFocus()).toBe(false); // Foreign document.
    f.menu.show(f.request);
    f.webContents.getURL.mockReturnValue(pathToFileURL(join(import.meta.dirname, "../src/main/side-dive.html")).href);
    expect(windows.yieldDragFocus()).toBe(false);
    f.close();
    f.current.mockReturnValueOnce(false);
    expect(windows.yieldDragFocus()).toBe(false);
    panel.isFocused.mockReturnValueOnce(false);
    expect(windows.yieldDragFocus()).toBe(false);
    expect(windows.yieldDragFocus()).toBe(true);
    Object.assign(windows, { closed: true });
    expect(windows.yieldDragFocus()).toBe(false);
    expect(panel.blur).toHaveBeenCalledOnce();
    expect(panel.focus).not.toHaveBeenCalled();
    expect(panel.show).not.toHaveBeenCalled();
  });

  it("captures before focus and never requests handoff for another account or a menu", () => {
    const f = fixture();
    const rememberFocus = vi.fn(() => true), returnFocus = vi.fn(() => true);
    const windows: LiveWindows = Object.assign(Object.create(LiveWindows.prototype), {
      ready: true, closed: false, panel: f.panel, editorMenu: f.menu, current: f.current,
      surface: { rememberFocus, returnFocus },
    });
    windows.focus();
    expect(rememberFocus.mock.invocationCallOrder[0]).toBeLessThan(f.panel.show.mock.invocationCallOrder[0]);
    f.menu.show(f.request);
    windows.returnFocus();
    f.close();
    f.current.mockReturnValueOnce(false);
    windows.returnFocus();
    expect(returnFocus).not.toHaveBeenCalled();
    windows.returnFocus();
    expect(returnFocus).toHaveBeenCalledOnce();
    Object.assign(windows, { closed: true });
    windows.returnFocus();
    expect(returnFocus).toHaveBeenCalledOnce();
  });
});
