import { liveHelperEnvironment } from './side-dive/helper-environment.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import type { BrowserWindow } from 'electron';

export type WindowFrame = { x: number; y: number; width: number; height: number };

/** Yield only this panel's keyboard focus, without launching Settings or navigating away from its picker. */
export function returnToSystemSettings(panel: BrowserWindow, target: 'window' | 'dialog'): boolean {
  if (process.platform !== 'darwin' || panel.isDestroyed() || !panel.isFocused()) return false;
  try {
    const native = createRequire(import.meta.url)(join(import.meta.dirname, '../native/side-dive-glass.node'));
    const method = target === 'dialog' ? 'returnToSettingsDialog' : 'returnToSettings';
    return native[method](panel.getNativeWindowHandle()) === true;
  } catch {
    // Older local builds may not have the native focus methods yet.
    return false;
  }
}

/** The child gateway can supply a drag path, but cannot choose an executable. */
export function trustedComputerUseWindowWatcher(helperApp: string, packaged: boolean,
  resourcesPath: string, developmentBinary?: string): string | null {
  const binary = packaged
    ? join(resourcesPath, 'app.asar.unpacked/dist/runtime/memmy-agent/dist/native-computer-use/Memmy Computer Use.app/Contents/MacOS/MemmyComputerUse')
    // Dev-start normally supplies the installed helper through the env var,
    // but a source/dev run may only have the owned app path from the managed
    // MCP command.  Derive the binary inside that same, known bundle so the
    // Settings follower is not silently disabled in that mode.
    : developmentBinary ?? (['Memmy Computer Use.app', 'Memmy Computer Use (Dev).app'].includes(basename(helperApp))
      ? join(helperApp, 'Contents/MacOS/MemmyComputerUse') : null);
  if (!binary || !binary.startsWith('/') || resolve(dirname(dirname(dirname(binary)))) !== resolve(helperApp)) return null;
  return binary;
}

export function parseSystemSettingsWindowFrame(line: string): WindowFrame | null {
  if (line === 'null') return null;
  try {
    const frame = JSON.parse(line);
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)
      || Object.keys(frame).sort().join(',') !== 'height,width,x,y') return null;
    if (!['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(frame[key]) && Math.abs(frame[key]) < 100_000)
      || frame.width < 500 || frame.height < 400) return null;
    return frame as WindowFrame;
  } catch { return null; }
}

const hintSteps = ['screen', 'add', 'search', 'open', 'recent', 'browse', 'scope', 'review', 'existing', 'minus'] as const;
export type SettingsHint = { step: typeof hintSteps[number]; target?: WindowFrame; checked?: boolean[] };
export type SettingsGuideKind = 'screen' | 'control';

export function parseSettingsGuide(line: string, kind: SettingsGuideKind): { frame: WindowFrame | null; hint?: SettingsHint } {
  try {
    const data = JSON.parse(line);
    // A locally cached older helper understands only the bounds command.
    const frame = parseSystemSettingsWindowFrame(data?.window ? JSON.stringify(data.window) : line);
    const raw = data?.hint;
    if (!frame || !raw || !hintSteps.includes(raw.step)) return { frame };
    if (kind === 'screen' ? !['screen','add','open','search'].includes(raw.step) : raw.step === 'screen') return { frame };
    const hint: SettingsHint = { step: raw.step };
    if (raw.checked !== undefined) {
      if (raw.step !== 'review' || !Array.isArray(raw.checked) || raw.checked.length !== 5 ||
        !raw.checked.every((flag: unknown) => typeof flag === 'boolean')) return { frame };
      hint.checked = raw.checked;
    }
    if (raw.target && (hint.step !== 'review' || hint.checked)) {
      const { x, y, width, height } = raw.target;
      if ([x,y,width,height].every(Number.isSafeInteger) && width >= 6 && width <= 520 && height >= 6 && height <= 110 &&
          x >= frame.x - 40 && y >= frame.y - 40 && x + width <= frame.x + frame.width + 40 &&
          y + height <= frame.y + frame.height + 40) hint.target = { x, y, width, height };
    }
    return { frame, hint };
  } catch { return { frame: null }; }
}

/** A single short-lived native process streams bounds as System Settings moves. */
export function watchSystemSettingsWindow(binary: string, onFrame: (frame: WindowFrame | null, hint?: SettingsHint) => void,
  start: typeof spawn = spawn, kind?: SettingsGuideKind): () => void {
  let child: ChildProcess;
  try { child = start(binary, ['settings-window', '--watch'], {
    stdio: ['ignore', 'pipe', 'ignore'],
    ...(kind && { env: { ...liveHelperEnvironment(), MEMMY_SIDE_DIVE_GUIDE: kind } }),
  }); }
  catch { return () => undefined; }
  if (!child.stdout) { child.kill('SIGTERM'); return () => undefined; }
  const output = child.stdout;
  let pending = '', closed = false;
  const data = (chunk: Buffer) => {
    if (closed) return;
    pending += chunk.toString('utf8');
    if (pending.length > 4096) { pending = ''; return; }
    let end: number;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
      if (kind) {
        const { frame, hint } = parseSettingsGuide(line, kind);
        onFrame(frame, hint);
      } else if (line === 'null' || line.startsWith('{')) onFrame(parseSystemSettingsWindowFrame(line));
    }
  };
  output.on('data', data);
  child.on('error', () => undefined);
  if (kind) child.once('close', () => { if (!closed) onFrame(null); });
  return () => {
    if (closed) return;
    closed = true;
    output.removeListener('data', data);
    child.kill('SIGTERM');
  };
}

// Preferred logical width; content determines height, and the display caps both.
export const permissionPanelInitialSize = { width: 560, height: 200 };

export function permissionPanelBounds(settings: WindowFrame, workArea: WindowFrame,
  contentHeight = permissionPanelInitialSize.height, appPicker = false, reviewTarget?: WindowFrame): WindowFrame {
  if (appPicker) {
    // The 27.3 confirmation sheet occupies the center of Settings from top to
    // bottom. Prefer an outside edge and keep the sheet visible on small displays.
    const left = settings.x - workArea.x;
    const right = workArea.x + workArea.width - settings.x - settings.width;
    const gap = 10;
    const outside = Math.max(left, right);
    const margin = Math.max(1, outside + (settings.width - 540) / 2 - gap * 2);
    const width = Math.max(1, Math.min(354, workArea.width - 12, Math.floor(outside >= 300
      ? outside - gap * 2 : Math.max(230, margin))));
    const height = Math.max(1, Math.min(Math.ceil(contentHeight), workArea.height - 12));
    const x = right >= left ? settings.x + settings.width + gap : settings.x - gap - width;
    const preferred = {
      x: Math.max(workArea.x + 6, Math.min(x, workArea.x + workArea.width - width - 6)),
      y: Math.max(workArea.y + 6, Math.min(settings.y + 48, workArea.y + workArea.height - height - 6)),
      width, height,
    };
    if (!reviewTarget) return preferred;
    // On narrower displays the interactive card can overlap the sheet after
    // clamping. Keep the review button column clear even as the card grows.
    const before = reviewTarget.x - gap;
    const after = reviewTarget.x + reviewTarget.width + gap;
    if (preferred.x >= after || preferred.x + width <= before) return preferred;
    const leftRoom = before - workArea.x - 6;
    const rightRoom = workArea.x + workArea.width - 6 - after;
    const safeWidth = Math.min(width, Math.max(leftRoom, rightRoom));
    if (safeWidth < 1) return preferred;
    return { ...preferred, x: leftRoom >= rightRoom ? before - safeWidth : after, width: safeWidth };
  }
  const width = Math.max(1, Math.min(permissionPanelInitialSize.width, settings.width - 12, workArea.width - 12));
  const height = Math.max(1, Math.min(Math.ceil(contentHeight), workArea.height - 12));
  const x = Math.max(workArea.x + 6,
    Math.min(settings.x + settings.width - width - 6, workArea.x + workArea.width - width - 6));
  const originY = settings.y + settings.height - height - 7;
  const y = Math.max(workArea.y + 6, Math.min(originY, workArea.y + workArea.height - height - 6));
  return { x, y, width, height };
}
