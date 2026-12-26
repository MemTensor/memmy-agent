import { BrowserWindow, clipboard, globalShortcut, screen, shell, type IpcMainEvent } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { publicRow, traceChannel } from "./memory-trace.js";
import type { MemorySession } from "./memory-session.js";

const page = join(import.meta.dirname, "../side-dive-memory.html");
const location = pathToFileURL(page).href;
const shortcut = "Control+Alt+Command+M";

// Optional observer. Only the shortcut is armed when a panel opens.
export class MemoryDebug {
  private win?: BrowserWindow;
  private detach?: () => void;
  private binding?: symbol;
  private disposed = false;

  constructor(private session: MemorySession, private current: () => boolean) {}

  bind() {
    if (this.disposed || this.binding) return;
    const token = Symbol();
    try {
      if (!globalShortcut.isRegistered(shortcut) && globalShortcut.register(shortcut, () => {
        if (this.binding !== token || !this.current()) return;
        if (this.win) this.closeWindow();
        else {
          try { this.show(); }
          catch { this.failed(); }
        }
      })) {
        this.binding = token;
        return;
      }
    } catch { /* An unavailable inspection shortcut must not fail panel startup. */ }
    this.session.port.trace?.({ stage: "debug_shortcut_unavailable", diskOnly: true });
  }

  unbind() {
    if (!this.binding) return;
    this.binding = undefined;
    try { globalShortcut.unregister(shortcut); }
    catch { this.session.port.trace?.({ stage: "debug_shortcut_release_failed", diskOnly: true }); }
  }

  private publish(win: BrowserWindow) {
    if (this.win === win && !win.isDestroyed() && !win.webContents.isLoading() && win.webContents.getURL() === location)
      win.webContents.send(traceChannel, this.session.view);
  }

  private failed() {
    this.closeWindow();
    this.session.port.trace?.({ stage: "debug_window_failed", diskOnly: true });
  }

  private show() {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = Math.min(414, area.width);
    const height = Math.min(564, area.height);
    const win = this.win = new BrowserWindow({
      title: "SideDive 记忆调试", titleBarStyle: "hiddenInset", show: false, width, height,
      x: area.x + Math.max(0, area.width - width - 18), y: area.y + Math.min(84, Math.max(0, area.height - height)),
      minWidth: 360, minHeight: 380, fullscreenable: false, skipTaskbar: true,
      webPreferences: {
        sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true, spellcheck: false,
        preload: join(import.meta.dirname, "../../preload/side-dive-memory.bundle.cjs"),
      },
    });
    // The native desktop feed excludes this process.
    win.setContentProtection(false);
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    const ipc = win.webContents.ipc;
    const receive = (event: IpcMainEvent, action: unknown) => {
      if (this.win !== win || win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame ||
        win.webContents.getURL() !== location) return;
      if (action === "folder") void shell.openPath(this.session.directory).catch(() => {});
      if (action === "copy") {
        const { events, ...other } = this.session.view;
        clipboard.writeText(JSON.stringify({ ...other, events: events.map(publicRow) }, null, 2));
        win.webContents.send(traceChannel + ":copied");
      }
    };
    ipc.on(traceChannel, receive);
    win.once("closed", () => {
      ipc.removeListener(traceChannel, receive);
      if (this.win === win) this.closeWindow();
    });
    void win.loadFile(page).then(() => {
      if (this.win !== win || win.isDestroyed()) return;
      this.detach = this.session.observe(() => this.publish(win));
      this.publish(win);
      win.showInactive();
    }).catch(() => { if (this.win === win) this.failed(); });
  }

  private closeWindow() {
    const win = this.win;
    this.win = undefined;
    this.detach?.();
    this.detach = undefined;
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {
      this.session.port.trace?.({ stage: "debug_close_failed", diskOnly: true });
    }
  }

  close() {
    this.disposed = true;
    this.unbind();
    this.closeWindow();
  }
}
