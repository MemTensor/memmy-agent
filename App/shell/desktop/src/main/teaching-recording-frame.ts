import { BrowserWindow, screen, type Display } from 'electron';

/**
 * A red frame around every display while Teach Mode is capturing, so the
 * person can tell at a glance that their actions are being recorded. The bar
 * alone is small and easy to lose behind other work.
 *
 * Each frame is a transparent, click-through window that never takes focus:
 * clicks, typing and window focus stay with the application being taught.
 */
export const recordingFrameTitle = 'Memmy Teach recording frame';
const frameColor = '#f95d55';
const frameWidth = 4;

let frames: BrowserWindow[] = [];
let watchingDisplays = false;

function html(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${recordingFrameTitle}</title><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}body{box-sizing:border-box;border:${frameWidth}px solid ${frameColor}}</style></head><body></body></html>`;
}

function createFrame(display: Display): BrowserWindow {
  const window = new BrowserWindow({
    ...display.bounds, title: recordingFrameTitle, type: 'panel', frame: false, transparent: true,
    backgroundColor: '#00000000', resizable: false, movable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, hasShadow: false, focusable: false, show: false,
    enableLargerThanScreen: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, javascript: false },
  });
  window.setIgnoreMouseEvents(true);
  window.setAlwaysOnTop(true, 'screen-saver');
  // Same reason as the bar: join every Space without turning Memmy into an accessory app.
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.once('ready-to-show', () => { if (!window.isDestroyed()) window.showInactive(); });
  window.on('closed', () => { frames = frames.filter(frame => frame !== window); });
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html())}`).catch(() => undefined);
  return window;
}

function destroyFrames(): void {
  const current = frames;
  frames = [];
  for (const frame of current) if (!frame.isDestroyed()) frame.destroy();
}

function rebuildFrames(): void {
  destroyFrames();
  frames = screen.getAllDisplays().map(createFrame);
}

function attachDisplayWatchers(): void {
  if (watchingDisplays) return;
  watchingDisplays = true;
  screen.on('display-added', rebuildFrames);
  screen.on('display-removed', rebuildFrames);
  screen.on('display-metrics-changed', rebuildFrames);
}

function detachDisplayWatchers(): void {
  if (!watchingDisplays) return;
  watchingDisplays = false;
  screen.removeListener('display-added', rebuildFrames);
  screen.removeListener('display-removed', rebuildFrames);
  screen.removeListener('display-metrics-changed', rebuildFrames);
}

/**
 * Shows the frame on every display while capture is running and removes it otherwise.
 *
 * @param visible Whether the recording is capturing right now.
 */
export function syncRecordingFrame(visible: boolean): void {
  if (!visible) { detachDisplayWatchers(); destroyFrames(); return; }
  if (frames.length) return;
  attachDisplayWatchers();
  rebuildFrames();
}
