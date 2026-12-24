import { app, BrowserWindow, clipboard, ipcMain, nativeImage, screen, type IpcMainEvent, type NativeImage } from 'electron';
import { createGuideMarker } from './permission-guide/marker.js';
import { usesSideDiveFullControl } from './side-dive/permission-policy.js';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { PermissionPanel, PermissionPanelAction, PermissionPanelState } from './computer-use-onboarding.js';
import { computerUsePermissionHtml } from './computer-use-permission-view.js';
import { permissionPanelBounds, permissionPanelInitialSize, returnToSystemSettings, trustedComputerUseWindowWatcher, watchSystemSettingsWindow,
  type SettingsHint, type WindowFrame } from './computer-use-settings-window.js';

const CHANNEL = 'memmy:computer-use-permission-panel';
/** Resolve the running Memmy, never a similarly named app in Applications. */
export function permissionDragTarget(helperApp: string, executable = process.execPath): string {
  const host = dirname(dirname(dirname(executable)));
  if (basename(host) === 'Memmy.app' && (executable === join(host, 'Contents/MacOS/Memmy') ||
    executable === join(host, 'Contents/MacOS/Electron'))) return host;
  const marker = '/Memmy.app/Contents/';
  const index = helperApp.indexOf(marker);
  if (index <= 0) return helperApp;
  return helperApp.slice(0, index + '/Memmy.app'.length);
}

export function permissionGuideForMacOS(version = process.getSystemVersion?.()) {
  const [major = 0, minor = 0] = (version ?? '').split('.').map(Number);
  const appPicker = major > 27 || (major === 27 && minor >= 3);
  const deviceControlPane = appPicker ? '系统与 App 保护覆盖' : major === 27 ? '设备控制与数据访问' : '辅助功能';
  return { appPicker, deviceControlPane };
}

let current: BrowserWindow | null = null;
export function isComputerUsePermissionPanelFocused(): boolean {
  return Boolean(current && !current.isDestroyed() && current.isVisible() && current.isFocused());
}

/** Local, sandboxed view with a narrowly scoped preload; no generic shell IPC. */
export function showComputerUsePermissionPanel(parent: BrowserWindow, initial: PermissionPanelState,
  act: (action: PermissionPanelAction) => void): PermissionPanel {
  if (current && !current.isDestroyed()) throw new Error('Permission panel already open');
  const area = screen.getDisplayMatching(parent.getBounds()).workArea;
  const { appPicker, deviceControlPane } = permissionGuideForMacOS();
  const follow = initial.followSettings && usesSideDiveFullControl() && initial.requiredPermission !== 'inputMonitoring';
  const kind = follow ? initial.requiredPermission === 'screenRecording' ? 'screen' : 'control' : undefined;
  const marker = follow ? createGuideMarker() : undefined;
  let hint: SettingsHint | undefined;
  const window = new BrowserWindow({
    // This is an accessory for macOS System Settings, not a child of the
    // Memmy window.  Parenting it to Memmy makes AppKit hide/reorder the
    // guide when System Settings becomes active, which is exactly the case
    // the guide is meant to support.  Codex keeps this panel as an
    // independent floating window and follows the Settings window geometry.
    type: 'panel', ...permissionPanelBounds(area, area, permissionPanelInitialSize.height, appPicker),
    frame: false, transparent: true, hasShadow: true, skipTaskbar: true,
    // Keep the accessory interactive even while System Settings owns the
    // active app. `showInactive()` must not turn the close control into a
    // decorative element.
    focusable: true, acceptFirstMouse: true,
    resizable: false, minimizable: false, maximizable: false,
    title: 'Memmy 权限', show: false, backgroundColor: '#00000000',
    webPreferences: { preload: join(import.meta.dirname, '../preload/computer-use-permission-preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  current = window;
  let disposed = false;
  let returnRequested = false;
  let settingsFrame: WindowFrame | null = null;
  let contentHeight = permissionPanelInitialSize.height;
  const layout = () => {
    if (disposed || window.isDestroyed()) return;
    const currentBounds = window.getBounds();
    const workArea = screen.getDisplayMatching(settingsFrame ?? currentBounds).workArea;
    const reviewTarget = hint?.step === 'review' ? hint.target : undefined;
    const next = permissionPanelBounds(settingsFrame ?? workArea, workArea, contentHeight, appPicker, reviewTarget);
    if (next.x !== currentBounds.x || next.y !== currentBounds.y
      || next.width !== currentBounds.width || next.height !== currentBounds.height) window.setBounds(next, false);
  };
  const resize = (event: IpcMainEvent, height: unknown) => {
    if (disposed || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame
      || typeof height !== 'number' || !Number.isFinite(height) || height <= 0 || height > 100_000) return;
    // CSS pixels already account for Retina. Only page zoom changes their DIP size.
    const zoom = window.webContents.getZoomFactor();
    contentHeight = Math.ceil(height * zoom);
    layout();
  };
  ipcMain.on(`${CHANNEL}:resize`, resize);
  screen.on('display-metrics-changed', layout);
  screen.on('display-removed', layout);
  const watcherBinary = trustedComputerUseWindowWatcher(initial.helperApp, app.isPackaged,
    process.resourcesPath, process.env.MEMMY_DEV_COMPUTER_USE_BINARY);
  window.setMenu(null);
  window.setAlwaysOnTop(true, 'floating');
  // System Settings may be on another Space or enter full-screen while the
  // user grants the permission.  The Codex accessory remains available with
  // that Settings window, so keep the independent panel in the same window
  // collection instead of letting it disappear with Memmy's Space.
  window.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
  let state = initial, wasAway = false;
  // The owned gateway supplies this path. The renderer can only request a drag;
  // it cannot select a file or replace the helper with another installed copy.
  const helperApp = initial.helperApp;
  const dragTarget = permissionDragTarget(helperApp);
  const appName = basename(dragTarget, '.app');
  let helperIcon: NativeImage | undefined;
  let dragError = '';
  const canOfferDrag = () => Boolean(helperIcon && !state.busy && state.permissions.failure !== 'helperPauseFailed'
    && state.permissions[state.requiredPermission] !== 'granted');
  const syncMarker = () => {
    const inactive = state.busy || state.openFailed || state.permissions.controlStatus === 'inputBlocked'
      || state.permissions[state.requiredPermission] === 'granted';
    marker?.update(inactive ? undefined : hint?.target);
  };
  const send = () => {
    if (!disposed && !window.isDestroyed()) window.webContents.send(`${CHANNEL}:state`, {
      ...state, ...(follow && { hint }), helperApp: dragTarget, appName, appPicker, deviceControlPane, helperIcon: helperIcon?.toDataURL(),
      canDragHelper: !appPicker && canOfferDrag(), dragError,
    });
  };
  const stopFollowing = watcherBinary ? watchSystemSettingsWindow(watcherBinary, (frame, next) => {
    if (disposed || window.isDestroyed()) return;
    const changed = hint?.step !== next?.step || String(hint?.checked) !== String(next?.checked);
    hint = next;
    if (frame) {
      settingsFrame = frame;
      layout();
    }
    syncMarker();
    if (marker && changed) send();
  }, undefined, kind) : () => undefined;
  const dragHelper = (event: IpcMainEvent) => {
    let started = false;
    try {
      if (appPicker || disposed || window.isDestroyed() || !window.isVisible() || !canOfferDrag() ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return;
      window.webContents.startDrag({ file: dragTarget, icon: helperIcon! });
      started = true;
    }
    catch {
      dragError = '暂时无法拖动，请复制程序路径，再用系统设置的加号添加';
      send();
    }
    finally {
      // The preload uses sendSync so the native drag starts during dragstart.
      // Reply after startDrag, including rejected/failed gestures, or the
      // renderer stays blocked and can never handle the close button again.
      event.returnValue = started;
    }
  };
  // Resolve the icon ahead of the gesture; startDrag must run from dragstart.
  if (!appPicker) void stat(dragTarget).then(async info => {
    if (!info.isDirectory()) throw new Error('Helper app is unavailable');
    // Launch Services may cache a generic icon for a development installation.
    const iconFile = dragTarget === helperApp
      ? join(helperApp, 'Contents/Resources/MemmyComputerUse.icns')
      : join(dragTarget, 'Contents/Resources/icon.icns');
    const icon = await nativeImage.createThumbnailFromPath(iconFile, { width: 64, height: 64 })
      .catch(() => app.getFileIcon(dragTarget, { size: 'normal' }));
    if (disposed) return;
    if (icon.isEmpty()) throw new Error('Helper app icon is unavailable');
    helperIcon = icon; send();
  }).catch(() => {
    dragError = '暂时无法拖动，请复制程序路径，再用系统设置的加号添加';
    send();
  });
  const returned = () => {
    if (disposed || !wasAway || state.busy) return;
    wasAway = false; act('returned');
  };
  const parentFocused = () => {
    if (disposed || state.busy || !wasAway) return;
    if (appPicker) window.showInactive();
    else { window.show(); window.focus(); }
    returned();
  };
  const closePanel = (event: IpcMainEvent) => {
    // This channel is exposed only by this panel's isolated preload. Keep the
    // sender check, but do not require a frame object here: on macOS an
    // inactive data: panel can report a transient frame wrapper while it is
    // becoming key, which used to make the visible close button a no-op.
    if (event.sender !== window.webContents) { event.returnValue = false; return; }
    event.returnValue = true;
    returnRequested = true;
    act('later');
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true; ipcMain.removeHandler(`${CHANNEL}:action`);
    stopFollowing();
    marker?.close();
    ipcMain.removeListener(`${CHANNEL}:resize`, resize);
    screen.removeListener('display-metrics-changed', layout);
    screen.removeListener('display-removed', layout);
    ipcMain.removeListener(`${CHANNEL}:close`, closePanel);
    ipcMain.removeListener(`${CHANNEL}:drag-helper`, dragHelper);
    parent.removeListener('focus', parentFocused);
    if (current === window) current = null;
  };
  ipcMain.on(`${CHANNEL}:close`, closePanel);
  ipcMain.on(`${CHANNEL}:drag-helper`, dragHelper);
  ipcMain.handle(`${CHANNEL}:action`, (event, action: unknown) => {
    if (disposed || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return;
    if (action === 'ready') { send(); return; }
    if (follow && (action === 'copyName' || action === 'copyPath')) {
      if (state.busy || !window.isVisible()) return false;
      // Only the actual host bundle may be copied, never a path from the web page.
      const text = action === 'copyName' ? appName : dragTarget;
      try {
        clipboard.writeText(text);
        const copied = clipboard.readText() === text;
        if (copied) returnToSystemSettings(window, 'window');
        return copied;
      } catch { return false; }
    }
    if (typeof action !== 'string' || !['accessibility', 'screenRecording', 'inputMonitoring', 'recheck', 'continue', 'later', 'copyPath'].includes(action)) return;
    // Clicking a button can make even a showInactive() panel the key window.
    // Reopening the pane while its picker is up would focus the page behind it.
    if (appPicker && !state.busy && action === state.requiredPermission
      && state.permissions.failure !== 'helperPauseFailed' && returnToSystemSettings(window, 'dialog')) return;
    if (action === 'later') returnRequested = true;
    act(action as PermissionPanelAction);
    if (action === 'copyPath' && !state.busy) returnToSystemSettings(window, 'window');
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('blur', () => { if (!state.busy) wasAway = true; });
  window.on('focus', returned);
  parent.on('focus', parentFocused);
  window.on('closed', () => { dispose(); act('later'); });
  // System Settings is the active work surface during the drag. Showing this
  // accessory without activation avoids pulling Memmy in front of its list.
  window.once('ready-to-show', () => { if (!disposed) window.showInactive(); });
  const loaded = follow ? window.loadFile(join(import.meta.dirname, 'permission-guide/index.html')) :
    window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(computerUsePermissionHtml(randomUUID()))}`);
  void loaded
    .catch(() => { act('later'); if (!window.isDestroyed()) window.destroy(); dispose(); });
  return {
    update(next) {
      if (disposed) return;
      state = next;
      syncMarker();
      send();
    },
    close() {
      dispose();
      if (!window.isDestroyed()) window.destroy();
      if (follow && (returnRequested || state.permissions[state.requiredPermission] === 'granted') &&
          !parent.isDestroyed() && parent.isVisible() && !parent.isMinimized()) parent.focus();
    },
  };
}
