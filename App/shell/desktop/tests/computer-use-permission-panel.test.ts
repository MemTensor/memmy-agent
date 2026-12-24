import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionPanel, PermissionPanelState } from '../src/main/computer-use-onboarding.js';

const mocks = vi.hoisted(() => ({ getFileIcon: vi.fn(), thumbnail: vi.fn(), stat: vi.fn(), follow: vi.fn(), returnFocus: vi.fn(),
  workArea: { x: 0, y: 0, width: 1200, height: 900 }, windows: [] as any[] }));
vi.mock('node:fs/promises', () => ({ stat: mocks.stat }));
vi.mock('../src/main/computer-use-settings-window.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/computer-use-settings-window.js')>(),
  watchSystemSettingsWindow: mocks.follow,
  returnToSystemSettings: mocks.returnFocus,
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Window extends EventEmitter {
    destroyed = false;
    bounds: any;
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {}, send: vi.fn(), startDrag: vi.fn(), setWindowOpenHandler: vi.fn(), getZoomFactor: vi.fn(() => 1),
    });
    constructor(readonly options: any) { super(); this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }; mocks.windows.push(this); }
    setMenu() {}
    getBounds() { return this.bounds; }
    setBounds = vi.fn((next: any) => { this.bounds = next; });
    setPosition = vi.fn();
    setAlwaysOnTop = vi.fn();
    showInactive = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    hide = vi.fn();
    loadFile = vi.fn().mockResolvedValue(undefined);
    show = vi.fn();
    focus = vi.fn();
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.options.focusable !== false; }
    loadURL() { return Promise.resolve(); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  return {
    app: { getFileIcon: mocks.getFileIcon }, nativeImage: { createThumbnailFromPath: mocks.thumbnail }, BrowserWindow: Window,
    screen: Object.assign(new EventEmitter(), { getDisplayMatching: () => ({ workArea: mocks.workArea }) }),
    ipcMain: Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() }),
  };
});
import { ipcMain, screen } from 'electron';
import { permissionDragTarget, permissionGuideForMacOS, showComputerUsePermissionPanel } from '../src/main/computer-use-permission-panel.js';
import { computerUsePermissionHtml } from '../src/main/computer-use-permission-view.js';

const channel = 'memmy:computer-use-permission-panel';
const helperApp = '/Users/test/Applications/Memmy Development/Memmy Computer Use.app';
const icon = { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,aWNvbg==' };
const initial = (): PermissionPanelState => ({
  helperApp, busy: false, canContinue: true, requiredPermission: 'screenRecording', message: '',
  permissions: { accessibility: 'granted', screenRecording: 'required' },
});
let panel: PermissionPanel;
const active = () => mocks.windows.at(-1);
const drag = (sender = active().webContents, senderFrame = active().webContents.mainFrame, ...payload: unknown[]) => {
  const event = { sender, senderFrame, returnValue: undefined };
  ipcMain.emit(`${channel}:drag-helper`, event, ...payload);
  return event;
};
const viewState = () => active().webContents.send.mock.calls.at(-1)?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.windows.length = 0;
  mocks.workArea = { x: 0, y: 0, width: 1200, height: 900 };
  mocks.stat.mockResolvedValue({ isDirectory: () => true });
  mocks.getFileIcon.mockResolvedValue(icon);
  mocks.thumbnail.mockResolvedValue(icon);
  mocks.follow.mockReturnValue(vi.fn());
  mocks.returnFocus.mockReturnValue(false);
});
afterEach(() => panel?.close());
function show() {
  panel = showComputerUsePermissionPanel(Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 1200, height: 900 }) }) as BrowserWindow, initial(), vi.fn());
}

function showPicker(value = initial()) {
  const parent = Object.assign(new EventEmitter(), { getBounds: () => mocks.workArea, isDestroyed: () => false, isVisible: () => false }) as BrowserWindow;
  const act = vi.fn();
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getSystemVersion');
  try {
    Object.defineProperty(process, 'getSystemVersion', { configurable: true, value: () => '27.3.1' });
    panel = showComputerUsePermissionPanel(parent, value, act);
  } finally {
    if (descriptor) Object.defineProperty(process, 'getSystemVersion', descriptor);
    else Reflect.deleteProperty(process, 'getSystemVersion');
  }
  const { webContents } = active();
  const handler = vi.mocked(ipcMain.handle).mock.calls.at(-1)![1];
  const click = (action: string, frame = webContents.mainFrame) =>
    handler({ sender: webContents, senderFrame: frame } as any, action);
  return { parent, act, click };
}

describe('System Settings picker keyboard focus', () => {
  it('copies first, then gives the existing picker the keyboard for Shift-Command-G', () => {
    const { click, act, parent } = showPicker();
    click('copyPath');
    expect(act).toHaveBeenCalledExactlyOnceWith('copyPath');
    expect(mocks.returnFocus).toHaveBeenCalledExactlyOnceWith(active(), 'window');
    expect(act.mock.invocationCallOrder[0]).toBeLessThan(mocks.returnFocus.mock.invocationCallOrder[0]!);
    active().emit('blur');
    parent.emit('focus');
    expect(active().focus).not.toHaveBeenCalled();
    expect(active().show).not.toHaveBeenCalled();
    expect(active().showInactive).toHaveBeenCalledOnce();
  });

  it('preserves an open dialog but still navigates to the privacy pane when there is no dialog', () => {
    const { click, act } = showPicker();
    mocks.returnFocus.mockReturnValueOnce(true);
    click('screenRecording');
    expect(mocks.returnFocus).toHaveBeenCalledExactlyOnceWith(active(), 'dialog');
    expect(act).not.toHaveBeenCalled();
    click('screenRecording');
    expect(act).toHaveBeenCalledExactlyOnceWith('screenRecording');
  });

  it('never redirects a recheck, blocked action, subframe or stale request', () => {
    const { click, act } = showPicker();
    click('recheck');
    expect(act).toHaveBeenCalledExactlyOnceWith('recheck');
    click('copyPath', {});
    click('screenRecording', {});
    panel.update({ ...initial(), busy: true });
    click('copyPath');
    click('screenRecording');
    panel.update(initial());
    panel.close();
    click('copyPath');
    expect(mocks.returnFocus).not.toHaveBeenCalled();
  });
});

describe('permission panel native file drag', () => {
  it.each([
    ['14.0', false, '辅助功能'],
    ['26.6.1', false, '辅助功能'],
    ['27.0', false, '设备控制与数据访问'],
    ['27.2', false, '设备控制与数据访问'],
    ['27.3', true, '系统与 App 保护覆盖'],
    ['27.3.1', true, '系统与 App 保护覆盖'],
    ['28.0', true, '系统与 App 保护覆盖'],
  ])(
    'uses the matching authorization flow and pane name on macOS %s',
    (version, appPicker, deviceControlPane) => {
      expect(permissionGuideForMacOS(version)).toEqual({ appPicker, deviceControlPane });
    },
  );

  it('keeps a close control on the drag guide', () => {
    const html = computerUsePermissionHtml('nonce');
    expect(html).toContain('aria-label="关闭"');
    expect(html).toContain("el('close').addEventListener('click',()=>bridge.close())");
    expect(html).toContain("if(event.key==='Escape')bridge.act('later')");
    const preload = readFileSync(new URL('../src/preload/computer-use-permission-preload.cts', import.meta.url), 'utf8');
    expect(preload).toContain('sendSync(`${channel}:close`)');
  });

  it('routes the native close action to the host before disposing the panel', () => {
    const act = vi.fn();
    panel = showComputerUsePermissionPanel(
      Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 1200, height: 900 }) }) as BrowserWindow,
      initial(), act,
    );
    const event = { sender: active().webContents, senderFrame: {}, returnValue: undefined };
    ipcMain.emit(`${channel}:close`, event);
    expect(act).toHaveBeenCalledExactlyOnceWith('later');
    expect(event.returnValue).toBe(true);
  });

  it('replies to a rejected synchronous close without closing another window', () => {
    const act = vi.fn();
    panel = showComputerUsePermissionPanel(
      Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 1200, height: 900 }) }) as BrowserWindow,
      initial(), act,
    );
    const event = { sender: {}, returnValue: undefined };
    ipcMain.emit(`${channel}:close`, event);
    expect(act).not.toHaveBeenCalled();
    expect(event.returnValue).toBe(false);
  });

  it('starts the file drag synchronously so System Settings accepts the drop', () => {
    const preload = readFileSync(new URL('../src/preload/computer-use-permission-preload.cts', import.meta.url), 'utf8');
    expect(preload).toContain('ipcRenderer.sendSync(`${channel}:drag-helper`)');
    expect(preload).not.toContain('ipcRenderer.send(`${channel}:drag-helper`)');
  });

  it('does not start a list or file-picker drag on 27.3 even for a direct IPC request', async () => {
    const { click } = showPicker();
    await click('ready');
    expect(viewState()).toMatchObject({ appPicker: true, canDragHelper: false });
    expect(drag().returnValue).toBe(false);
    expect(active().webContents.startDrag).not.toHaveBeenCalled();
  });

  it('replies after starting a drag so subsequent close clicks remain responsive', async () => {
    show();
    await vi.waitFor(() => expect(viewState()?.canDragHelper).toBe(true));
    const event = { sender: active().webContents, senderFrame: active().webContents.mainFrame, returnValue: undefined };
    active().webContents.startDrag.mockImplementation(() => expect(event.returnValue).toBeUndefined());
    ipcMain.emit(`${channel}:drag-helper`, event);
    expect(active().webContents.startDrag).toHaveBeenCalledExactlyOnceWith({ file: helperApp, icon });
    expect(event.returnValue).toBe(true);
  });

  it.each([helperApp, '/Users/test/Library/Application Support/Memmy SideDive Local/desktop-runtime/Memmy Computer Use (Dev).app'])(
    'shows and drags the running source Memmy instead of %s', async devApp => {
    const host = '/Users/test/Library/Application Support/Memmy Development/Memmy.app';
    const original = process.execPath;
    try {
      process.execPath = host + '/Contents/MacOS/Electron';
      panel = showComputerUsePermissionPanel(
        Object.assign(new EventEmitter(), { getBounds: () => mocks.workArea }) as BrowserWindow,
        { ...initial(), helperApp: devApp }, vi.fn(),
      );
    } finally { process.execPath = original; }
    await vi.waitFor(() => expect(viewState()?.canDragHelper).toBe(true));
    expect(viewState()).toMatchObject({ appName: 'Memmy', helperApp: host });
    expect(mocks.thumbnail).toHaveBeenCalledWith(host + '/Contents/Resources/icon.icns', { width: 64, height: 64 });
    expect(drag().returnValue).toBe(true);
    expect(active().webContents.startDrag).toHaveBeenCalledExactlyOnceWith({ file: host, icon });
  });

  it('replies to rejected synchronous drags without starting them', async () => {
    show();
    expect(drag().returnValue).toBe(false);
    await vi.waitFor(() => expect(viewState()?.canDragHelper).toBe(true));
    expect(drag({}).returnValue).toBe(false);
    expect(drag(undefined, {}).returnValue).toBe(false);
    panel.update({ ...initial(), busy: true });
    expect(drag().returnValue).toBe(false);
    panel.update({ ...initial(), permissions: { ...initial().permissions, failure: 'helperPauseFailed' } });
    expect(drag().returnValue).toBe(false);
    expect(active().webContents.startDrag).not.toHaveBeenCalled();
  });

  it('replies when native dragging fails and exposes the fallback', async () => {
    show();
    await vi.waitFor(() => expect(viewState()?.canDragHelper).toBe(true));
    active().webContents.startDrag.mockImplementation(() => { throw new Error('Native dragging failed'); });
    expect(drag().returnValue).toBe(false);
    expect(viewState()?.dragError).toContain('复制程序路径');
  });
  it('starts with logical dimensions and lower-right placement before measuring content', () => {
    show();
    expect(active().options).toMatchObject({ type: 'panel', width: 560, height: 200, x: 634, y: 693, acceptFirstMouse: true });
    // The accessory must remain visible while macOS System Settings is the
    // active app.  A BrowserWindow parent would make AppKit treat it as a
    // Memmy child and hide it behind the Settings window.
    expect(active().options.parent).toBeUndefined();
  });

  it('shows over System Settings without pulling Memmy to the foreground', () => {
    show(); active().emit('ready-to-show');
    expect(active().showInactive).toHaveBeenCalledOnce();
    expect(active().show).not.toHaveBeenCalled();
    expect(active().focus).not.toHaveBeenCalled();
  });

  it('follows the actual Settings window and stops tracking when closed', () => {
    const previous = process.env.MEMMY_DEV_COMPUTER_USE_BINARY;
    process.env.MEMMY_DEV_COMPUTER_USE_BINARY = `${helperApp}/Contents/MacOS/MemmyComputerUse`;
    try {
      show();
      const onFrame = mocks.follow.mock.calls.at(-1)![1];
      onFrame({ x: 200, y: 100, width: 850, height: 650 });
      expect(active().setBounds).toHaveBeenCalledExactlyOnceWith({ x: 484, y: 543, width: 560, height: 200 }, false);
      onFrame({ x: 200, y: 100, width: 850, height: 650 });
      expect(active().setBounds).toHaveBeenCalledTimes(1);
      onFrame({ x: 250, y: 130, width: 850, height: 650 });
      expect(active().setBounds).toHaveBeenLastCalledWith({ x: 534, y: 573, width: 560, height: 200 }, false);
      onFrame(null);
      expect(active().setBounds).toHaveBeenCalledTimes(2);
      panel.close();
      expect(mocks.follow.mock.results.at(-1)!.value).toHaveBeenCalledOnce();
    } finally {
      if (previous === undefined) delete process.env.MEMMY_DEV_COMPUTER_USE_BINARY;
      else process.env.MEMMY_DEV_COMPUTER_USE_BINARY = previous;
    }
  });

  it('preserves measured height while following Settings, and adapts to display changes', () => {
    show();
    const event = { sender: active().webContents, senderFrame: active().webContents.mainFrame };
    ipcMain.emit(`${channel}:resize`, event, 246);
    const onFrame = mocks.follow.mock.calls.at(-1)![1];
    onFrame({ x: 200, y: 100, width: 850, height: 650 });
    expect(active().bounds).toEqual({ x: 484, y: 497, width: 560, height: 246 });
    // Narrow work areas must reflow content, not scale the whole page.
    mocks.workArea = { x: 0, y: 0, width: 400, height: 600 };
    screen.emit('display-metrics-changed');
    expect(active().bounds).toEqual({ x: 6, y: 348, width: 388, height: 246 });
    ipcMain.emit(`${channel}:resize`, event, 310);
    expect(active().bounds).toEqual({ x: 6, y: 284, width: 388, height: 310 });
    mocks.workArea.height = 250;
    screen.emit('display-metrics-changed');
    expect(active().bounds).toMatchObject({ y: 6, height: 238 });
    mocks.workArea.height = 600;
    screen.emit('display-metrics-changed');
    expect(active().bounds.height).toBe(310);
    // Page zoom changes CSS-to-DIP conversion; display pixel density does not.
    active().webContents.getZoomFactor.mockReturnValue(1.5);
    ipcMain.emit(`${channel}:resize`, event, 220);
    expect(active().bounds.height).toBe(330);
    panel.close();
    expect(ipcMain.listenerCount(`${channel}:resize`)).toBe(0);
    expect(screen.listenerCount('display-metrics-changed')).toBe(0);
    expect(screen.listenerCount('display-removed')).toBe(0);
  });

  it('ignores invalid sizes and resize requests from other windows or subframes', () => {
    show();
    const event = { sender: active().webContents, senderFrame: active().webContents.mainFrame };
    for (const height of [undefined, null, '200', NaN, Infinity, -1, 0, 100_001]) {
      ipcMain.emit(`${channel}:resize`, event, height);
    }
    ipcMain.emit(`${channel}:resize`, { ...event, sender: {} }, 300);
    ipcMain.emit(`${channel}:resize`, { ...event, senderFrame: {} }, 300);
    expect(active().setBounds).not.toHaveBeenCalled();
  });

  it.each(['Memmy Computer Use.app', 'Memmy Computer Use (Dev).app'])('always guides the user to the running Memmy, including %s', name => {
    const host = '/Users/example/Library/Application Support/Memmy Development/Memmy.app';
    const child = '/Users/example/local/' + name;
    expect(permissionDragTarget(child, host + '/Contents/MacOS/Electron')).toBe(host);
    expect(permissionDragTarget(child, '/Applications/Memmy.app/Contents/MacOS/Memmy')).toBe('/Applications/Memmy.app');
  });

  it('drags the signed Memmy app when the helper lives inside it', () => {
    const helper = '/Applications/Memmy.app/Contents/Resources/app.asar.unpacked/dist/native-computer-use/Memmy Computer Use.app';
    expect(permissionDragTarget(helper)).toBe('/Applications/Memmy.app');
    expect(permissionDragTarget(helperApp)).toBe(helperApp);
  });

  it('uses the production Memmy app for Input Monitoring grants too', () => {
    const helper = '/Applications/Memmy.app/Contents/Resources/app.asar.unpacked/dist/native-computer-use/Memmy Computer Use.app';
    expect(permissionDragTarget(helper)).toBe('/Applications/Memmy.app');
  });

  it('drags only the helper provided by the host, even if the renderer supplies another path', async () => {
    show();
    await vi.waitFor(() => expect(viewState()?.canDragHelper).toBe(true));
    panel.update({ ...initial(), helperApp: '/Applications/Other.app' });
    drag(undefined, undefined, '/Applications/Other.app');
    expect(active().webContents.startDrag).toHaveBeenCalledWith({ file: helperApp, icon });
    expect(viewState()).toMatchObject({ helperApp, helperIcon: icon.toDataURL() });
  });

  it('rejects messages from other windows and subframes, and blocks dragging during probes or failed suspension', async () => {
    show();
    await vi.waitFor(() => expect(viewState()?.canDragHelper).toBe(true));
    drag({});
    drag(undefined, {});
    panel.update({ ...initial(), busy: true });
    drag();
    expect(viewState().canDragHelper).toBe(false);
    panel.update({ ...initial(), permissions: { ...initial().permissions, failure: 'helperPauseFailed' } });
    drag();
    expect(active().webContents.startDrag).not.toHaveBeenCalled();
    panel.update(initial());
    drag();
    expect(active().webContents.startDrag).toHaveBeenCalledTimes(1);
  });

  it('keeps the path fallback available when the installed app is missing', async () => {
    mocks.stat.mockRejectedValue(new Error('ENOENT'));
    show();
    await vi.waitFor(() => expect(viewState()?.dragError).toContain('复制程序路径'));
    drag();
    expect(viewState()).toMatchObject({ helperApp, canDragHelper: false });
    expect(active().webContents.startDrag).not.toHaveBeenCalled();
    expect(mocks.getFileIcon).not.toHaveBeenCalled();
    expect(mocks.thumbnail).not.toHaveBeenCalled();
  });

  it.each(['accessibility', 'screenRecording'])('keeps the window in place when opening %s settings, then stops floating before a permission probe', permission => {
    show();
    const action = vi.mocked(ipcMain.handle).mock.calls.at(-1)![1];
    action({ sender: active().webContents, senderFrame: active().webContents.mainFrame } as any, permission);
    expect(active().setPosition).not.toHaveBeenCalled();
    expect(active().setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
    panel.update({ ...initial(), busy: true });
    expect(active().setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
  });

  it('removes the drag listener when closed, including when icon loading finishes later', async () => {
    let finish!: (value: typeof icon) => void;
    mocks.thumbnail.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    show();
    await vi.waitFor(() => expect(mocks.thumbnail).toHaveBeenCalled());
    panel.close();
    finish(icon);
    await Promise.resolve();
    expect(ipcMain.listenerCount(`${channel}:drag-helper`)).toBe(0);
    drag();
    expect(active().webContents.send).not.toHaveBeenCalled();
    expect(active().webContents.startDrag).not.toHaveBeenCalled();
  });
});

it('follows the latest Settings control without taking input and clears the marker on lost focus or grant', () => {
  const state: PermissionPanelState = {
    ...initial(), requiredPermission: 'accessibility', followSettings: true, sideDiveControl: true,
    permissions: { accessibility: 'required', screenRecording: 'granted' },
  };
  showPicker(state);
  const card = active();
  expect(card.loadFile).toHaveBeenCalledWith(expect.stringContaining('permission-guide/index.html'));
  const observe = mocks.follow.mock.calls[0]![1];
  const frame = { x: 325, y: 50, width: 720, height: 755 };
  const target = { x: 594, y: 543, width: 9, height: 9 };
  observe(frame, { step: 'add', target });
  const marker = active();
  expect(marker.options.focusable).toBe(false);
  expect(marker.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
  marker.emit('ready-to-show');
  expect(marker.showInactive).toHaveBeenCalledOnce();
  expect(marker.getBounds()).toEqual({ x: 576, y: 494, width: 45, height: 74 });
  observe(frame, { step: 'add', target: { ...target, y: 587 } });
  expect(marker.getBounds().y).toBe(538);
  panel.update({ ...state, busy: true });
  expect(marker.hide).toHaveBeenCalledOnce();
  panel.update(state);
  expect(marker.getBounds().y).toBe(538);
  const checked = [true, false, true, true, true];
  observe(frame, { step: 'review', checked, target: { x: 710, y: 286, width: 38, height: 28 } });
  expect(card.webContents.send.mock.calls.at(-1)[1].hint.checked).toEqual(checked);
  observe(frame, undefined);
  expect(marker.hide).toHaveBeenCalledTimes(2);
  expect(card.webContents.send.mock.calls.at(-1)[1].hint).toBeUndefined();
  panel.update({ ...state, permissions: { ...state.permissions, accessibility: 'granted' } });
  marker.showInactive.mockClear();
  observe(frame, { step: 'existing', target });
  expect(marker.showInactive).not.toHaveBeenCalled();
  panel.close();
  expect(marker.isDestroyed()).toBe(true);
});
