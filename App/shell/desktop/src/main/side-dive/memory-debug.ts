import { BrowserWindow, clipboard, screen, shell } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MemoryTrace, publicRow, traceChannel } from "./memory-trace.js";
import type { RealtimeMemoryPort, RecallEvent } from "./realtime-memory.js";

const page = join(import.meta.dirname, "../side-dive-memory.html");

export class MemoryDebug {
  private win?: BrowserWindow;
  private trace: MemoryTrace;
  private directory: string;
  private life = new AbortController();
  private heartbeat?: NodeJS.Timeout;
  readonly port: RealtimeMemoryPort;

  constructor(source: RealtimeMemoryPort, userData: string, session: string) {
    this.directory = join(userData, "logs");
    this.trace = new MemoryTrace(this.directory, session);
    this.port = {
      get lifetime() { return source.lifetime; },
      recall: (query, signal, report, recheck) => source.recall(query, signal, report, recheck),
      trace: event => this.record(event),
    };
    this.record({ stage: "open" });
    let owner = source.lifetime;
    const invalidated = () => {
      this.record({ stage: "invalidated" });
      this.port.feedback?.({ stage: "invalidated" });
      owner = source.lifetime;
      if (!owner.aborted) owner.addEventListener("abort", invalidated, { once: true, signal: this.life.signal });
    };
    owner.addEventListener("abort", invalidated, { once: true, signal: this.life.signal });
    const poll = async () => {
      if (this.life.signal.aborted) return;
      try {
        const index = await source.prepare?.(this.life.signal);
        if (index) this.record({ stage: "index", index });
        else this.record({ stage: "prepare_unavailable" });
      } catch {
        this.record({ stage: "prepare_failed" });
      }
      if (!this.life.signal.aborted) {
        this.heartbeat = setTimeout(poll, this.trace.view.index?.state === "loading" ? 350 : 2000);
        this.heartbeat.unref();
      }
    };
    void poll();
  }

  private record(event: RecallEvent) {
    if (this.life.signal.aborted) return;
    this.trace.record(event);
    if (event.diskOnly) return;
    if (event.stage === "prepare_failed" || event.stage === "prepare_unavailable") this.trace.view.index = undefined;
    this.publish();
  }

  private publish() {
    const win = this.win;
    if (win && !win.isDestroyed() && !win.webContents.isLoading() && win.webContents.getURL() === pathToFileURL(page).href)
      win.webContents.send(traceChannel, this.trace.view);
  }

  openFailed() { this.record({ stage: "panel_open_failed" }); }

  visual(stage: string, reason: string, metrics: Record<string, number>) {
    if (!this.life.signal.aborted) this.trace.visual(stage, reason, metrics);
  }

  overlay(source: "marks" | "reply" | "clarification") {
    if (!this.life.signal.aborted) this.trace.overlay(source);
  }

  show() {
    if (this.life.signal.aborted) return;
    if (this.win && !this.win.isDestroyed()) { this.win.showInactive(); return; }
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
    // Only the memory demo opens this window. Its desktop feed excludes our process.
    win.setContentProtection(false);
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.ipc.on(traceChannel, (event, action: unknown) => {
      if (this.win !== win || win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame ||
        win.webContents.getURL() !== pathToFileURL(page).href) return;
      if (action === "folder") void shell.openPath(this.directory);
      if (action === "copy") {
        const { events, ...other } = this.trace.view;
        clipboard.writeText(JSON.stringify({ ...other, events: events.map(publicRow) }, null, 2));
        win.webContents.send(traceChannel + ":copied");
      }
    });
    win.once("closed", () => { if (this.win === win) this.win = undefined; });
    void win.loadFile(page).then(() => {
      if (this.win !== win || win.isDestroyed()) return;
      this.publish();
      win.showInactive();
    }).catch(() => this.record({ stage: "debug_window_failed" }));
  }

  close() {
    this.record({ stage: "close" });
    this.life.abort();
    clearTimeout(this.heartbeat);
    this.trace.close();
    this.win?.destroy();
    this.win = undefined;
  }
}
