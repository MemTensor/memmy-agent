import { MemoryPresentation } from "./memory-presentation.js";
import type { Origin, ReplyZone } from "./reply-placement.js";
import type { FeedbackEvent } from "./realtime-memory.js";
import type { RecoveryOffer } from "./unsent.js";
import { PanelMenu } from "./panel-menu.js";
import { StopShortcut } from "./stop-shortcut.js";
import type { DesktopInput } from "./display-input.js";
import type { ModelPointer, WindowWatch } from "./watch.js";
import type { InputNotice } from "./input-boundary.js";
import { panelWindowId } from "./binding.js";
import { loadSideDivePage } from "./load-page.js";
import { BrowserWindow, globalShortcut, screen, session, type IpcMainEvent, type Rectangle } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SideDivePosition } from "@memmy/desktop-interface";
import type { LauncherState, PanelState } from "./contract.js";
import { isDesktopReply, type DisplayMark } from "./finished-marks.js";
import { panelLayout, panelShift, dragSample, dragAnchor, type DragSample } from "./panel-layout.js";
import { panelLocation, snap } from "./preferences.js";

const page = join(import.meta.dirname, "../side-dive.html");
const origin = pathToFileURL(page).href;
const preload = join(import.meta.dirname, "../../preload/side-dive-preload.bundle.cjs");

function valid(window: BrowserWindow | undefined, event: IpcMainEvent, hash = "") {
  return (
    !!window &&
    !window.isDestroyed() &&
    event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame &&
    event.sender.getURL() === origin + hash
  );
}

const pointerSettleMs = 42;

type Surface = "panel" | "marks" | "pointer";
function make(bounds: Rectangle, surface: Surface, partition: Electron.Session, recordable = false) {
  const panel = surface === "panel";
  const pointer = surface === "pointer";
  const win = new BrowserWindow({
    ...bounds,
    show: false,
    type: "panel",
    focusable: panel,
    frame: false,
    roundedCorners: false,
    title: panel ? "SideDive" : pointer ? "SideDive · Pointer" : "SideDive · Overlay",
    skipTaskbar: true,
    transparent: true,
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    movable: false,
    acceptFirstMouse: true,
    backgroundColor: "#00000000",
    enableLargerThanScreen: true,
    webPreferences: {
      preload,
      session: partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.setAlwaysOnTop(true, "floating", pointer ? 3 : panel ? 2 : 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // Shared drawing surfaces start protected even when Codex replies are recordable.
  if (!recordable) win.setContentProtection(true);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.on("will-attach-webview", (e) => e.preventDefault());
  if (pointer) win.setIgnoreMouseEvents(true);
  else if (!panel) win.setIgnoreMouseEvents(true, { forward: true });
  return win;
}

type Overlay = {
  win: BrowserWindow;
  loaded: boolean;
  pointer?: ModelPointer;
  bounds: Rectangle;
  marks?: boolean;
  reply?: string;
  replySuspended?: boolean;
  visibleMarks?: boolean;
  visibleReply?: boolean;
  hasDesktopReply?: boolean;
  visibleDesktopReply?: boolean;
  recordingReply?: boolean;
};

export function replyBounds(
  area: Rectangle, composer: Rectangle, cursor: Electron.Point, marks: readonly Rectangle[], anchor = cursor,
) {
  const margin = Math.min(24, Math.floor(Math.min(area.width, area.height) / 12));
  const width = Math.min(520, Math.max(1, area.width - 2 * margin));
  const height = Math.min(312, Math.max(1, Math.round(area.height * 0.48)), area.height - 2 * margin);
  const left = area.x + margin;
  const right = area.x + area.width - width - margin;
  const top = area.y + margin;
  const bottom = area.y + area.height - height - margin;
  const cursorArea = { x: cursor.x - 64, y: cursor.y - 48, width: 128, height: 96 };
  const overlap = (a: Rectangle, b: Rectangle) =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const score = (candidate: Rectangle) =>
    overlap(candidate, composer) * 8 + overlap(candidate, cursorArea) * 4 +
    marks.reduce((sum, mark) => sum + overlap(candidate, mark), 0) +
    Math.hypot(candidate.x + width / 2 - anchor.x, candidate.y + height / 2 - anchor.y) / 100;
  return [{ x: left, y: top }, { x: right, y: top }, { x: left, y: bottom }, { x: right, y: bottom }]
    .map((point) => ({ ...point, width, height }))
    .reduce((best, candidate) => score(candidate) < score(best) ? candidate : best);
}
type FocusAction = "rememberFocus" | "returnFocus" | "beginMenu" | "ownsMenu" | "canRecallAfterDrag";
type PanelSurface = { update(handle: Buffer, rects: number[]): boolean }
  & Partial<Record<FocusAction, (handle: Buffer) => boolean>>;
export class LiveWindows {
  private panel: BrowserWindow;
  private content = 240;
  private contentCenter?: number;
  private withAction = false;
  private drag?: { display: number; sample: DragSample };
  private surface?: PanelSurface | null;
  private editorMenu: PanelMenu;
  private readonly layers = new Map<number, Overlay>();
  private readonly pointers = new Map<number, Overlay>();
  private partition: Electron.Session;
  private version = 0;
  private readonly hitRequests = new WeakMap<BrowserWindow, boolean>();
  private readonly pointerScopes = new Set<{ passPanel: boolean }>();
  private panelGeometry?: { bounds: Rectangle; at: number };
  private pointerTimeout?: NodeJS.Timeout;
  private pointerLayer?: Overlay;
  private marks: readonly DisplayMark[] = [];
  private ready = false;
  private closed = false;
  private state?: PanelState;
  private replyFrame?: { display: number; bounds: Rectangle; light?: boolean; anchor?: Origin; editor?: Rectangle };
  private replyReceived = 0;
  private firstPaint = false;
  private replyId = 0;
  private replyHidden = false;
  private presentation?: MemoryPresentation;
  private runnerState?: PanelState;
  private surfaceBottom = 83;
  private replyAvoid = 0;
  private restoreReply?: NodeJS.Timeout;
  private cardRect?: Rectangle;
  private replySent = 0;
  private dispatchedId?: number;
  private paintedId?: number;
  private expandedId?: number;
  private replyLayout?: number;
  private awaitingPaint = false;
  private visibleSince?: number;
  private stopKey?: StopShortcut;
  private dragFocus?: { pid: number; window: number; checking?: boolean };
  constructor(
    private position: SideDivePosition,
    private en: boolean,
    lost: () => void,
    private current: () => boolean,
    pauseMenu: (open: boolean) => void,
    onBlur?: () => void,
    onStop?: () => void,
    private readonly recordPointer = false,
    private readonly recordMemoryUI = false,
    private readonly diagnostic?: (stage: string, reason: string, metrics: Record<string, number>) => void,
  ) {
    if (recordMemoryUI) {
      this.position = position = "center";
      this.presentation = new MemoryPresentation(() => {
        if (!this.closed && this.runnerState) this.update(this.runnerState);
      }, this.diagnostic);
    }
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    this.partition = session.fromPartition("memmy-side-dive-" + randomUUID(), { cache: false });
    this.panel = make(panelLocation(position, display.workArea, 78), "panel", this.partition, this.recordMemoryUI);
    this.editorMenu = new PanelMenu(this.panel, origin, en, current, pauseMenu, (command) => this.nativeFocus(command));
    if (onStop && process.platform === "darwin") {
      const panel = this.panel;
      const stop = this.stopKey = new StopShortcut(globalShortcut, () =>
        this.ready && !this.closed && current() && !this.editorMenu.open && !panel.isDestroyed() &&
        panel.isVisible() && !panel.isMinimized() ? this.state : undefined, onStop);
      const refresh = () => { if (this.state) this.update(this.runnerState ?? this.state); };
      panel.on("hide", () => stop.release());
      panel.on("minimize", () => stop.release());
      panel.on("show", refresh);
      panel.on("restore", refresh);
      panel.webContents.on("before-input-event", (event, input) => {
        if (!panel.isDestroyed() && panel.isFocused() && stop.local(input)) event.preventDefault();
      });
    }
    const forgetDrag = () => this.forgetDragFocus();
    const changed = () => this.recordPanelGeometry();
    this.panel.on("show", changed);
    this.panel.on("restore", changed);
    this.panel.on("move", changed);
    this.panel.on("resize", changed);
    this.panel.on("focus", forgetDrag);
    this.panel.on("hide", forgetDrag);
    this.panel.on("minimize", forgetDrag);
    this.panel.on("sheet-begin", forgetDrag);
    this.panel.on("focus", () => this.nativeFocus("rememberFocus"));
    if (onBlur) this.panel.on("blur", onBlur);
    this.panel.webContents.on("context-menu", (_event, params) => {
      if (this.ready && !this.closed) this.editorMenu.show(params);
    });
    this.partition.setPermissionCheckHandler(
      (contents, permission, _origin, details) =>
        !this.closed &&
        contents === this.panel.webContents &&
        contents.getURL() === origin &&
        permission === "media" &&
        details.mediaType === "audio",
    );
    this.partition.setPermissionRequestHandler((contents, permission, callback, details) => {
      const media = details as { mediaTypes?: string[] };
      callback(
        !this.closed &&
          contents === this.panel.webContents &&
          contents.getURL() === origin &&
          permission === "media" &&
          media.mediaTypes?.length === 1 &&
          media.mediaTypes[0] === "audio",
      );
    });
    this.panel.once("closed", () => {
      if (!this.closed) lost();
    });
    this.panel.webContents.on("render-process-gone", () => {
      if (!this.closed) lost();
    });
    this.layer(display, "pointer");
  }
  async open(state: PanelState, draft = "") {
    this.state = state;
    await loadSideDivePage(this.panel, page);
    if (this.closed) return;
    this.ready = true;
    this.layout(screen.getDisplayMatching(this.panel.getBounds()).workArea.height);
    this.update(this.runnerState ?? this.state);
    this.paintReply();
    if (draft) this.panel.webContents.send("side-dive:restore", draft);
    this.focus();
  }
  isVisible() {
    return this.ready && !this.closed && !this.panel.isDestroyed() && this.panel.isVisible() && !this.panel.isMinimized();
  }
  observeVisibility(changed: () => void) {
    this.panel.on("show", changed);
    this.panel.on("hide", changed);
    this.panel.on("minimize", changed);
    this.panel.on("restore", changed);
  }
  private nativeSurface() {
    if (this.surface === undefined && process.platform === "darwin") {
      try {
        this.surface = createRequire(import.meta.url)(join(import.meta.dirname, "../../native/side-dive-glass.node"));
      } catch {
        this.surface = null;
      }
    }
    return this.surface;
  }
  private nativeFocus(command: FocusAction) {
    if (this.closed || !this.ready || this.panel.isDestroyed()) return false;
    try {
      return this.nativeSurface()?.[command]?.(this.panel.getNativeWindowHandle()) === true;
    } catch {
      return false;
    }
  }
  returnFocus() {
    if (this.current() && !this.editorMenu.open) this.nativeFocus("returnFocus");
  }
  private hasFocusedPanel() {
    return this.ready && !this.closed && this.current() && !this.editorMenu.open &&
      !this.panel.isDestroyed() && this.panel.isVisible() && this.panel.isFocused() &&
      this.panel.webContents.getURL() === origin;
  }
  // The launcher stays key while the user is composing or only
  // listening. Report the actual handoff at the point of desktop input.
  prepareDesktopInput(editing: boolean) {
    if (!this.focused()) return;
    if (editing || !this.yieldDragFocus() || this.focused()) return "retained" as const;
    return "released" as const;
  }
  // A nonactivating panel can still be the key window. Leaving it key
  // prevents AppKit from tracking a drag in the foreground document.
  yieldDragFocus(pid?: number, window?: number) {
    if (!this.hasFocusedPanel() || this.panel.isMinimized() || this.panel.webContents.isCrashed()) return false;
    this.panel.blur();
    // Keep the dispatch recheck even if the platform refused to drop key status.
    if (pid && window && !this.panel.isDestroyed() && !this.panel.isFocused()) this.dragFocus = { pid, window };
    return true;
  }
  forgetDragFocus() {
    this.dragFocus = undefined;
  }
  // Only the user's existing launcher key can request this handoff. Never
  // refocus on a timer or on task completion. A late result cannot reopen UI.
  recallAfterDrag(feed: WindowWatch, eligible: () => boolean) {
    const token = this.dragFocus, panel = this.panel;
    if (!token) return false;
    const valid = () => {
      const s = this.state;
      return this.dragFocus === token && this.ready && !this.closed && this.current() && eligible() &&
        !this.editorMenu.open && !panel.isDestroyed() && panel.isVisible() && !panel.isMinimized() &&
        !panel.isFocused() && panel.isEnabled() && !panel.webContents.isCrashed() &&
        panel.webContents.getURL() === origin && !s?.busy && (s?.phase === "done" || s?.phase === "waiting") &&
        !s.canResume && !s.partial && !s.listening && s.reviewId == null && feed.target?.pid === token.pid &&
        this.nativeFocus("canRecallAfterDrag");
    };
    if (!valid()) {
      this.forgetDragFocus();
      return false;
    }
    if (token.checking) return true;
    token.checking = true;
    void feed.referenceWindow(token.pid).then((front) => {
      if (front?.pid === token.pid && front.window === token.window && front.app === feed.target?.app && valid())
        this.focus();
    }).catch(() => {}).finally(() => {
      if (this.dragFocus === token) this.forgetDragFocus();
    });
    return true;
  }
  private voicePanelReady() {
    return this.hasFocusedPanel() && !this.panel.isMinimized() && this.panel.isEnabled() &&
      !this.panel.webContents.isCrashed();
  }
  expandVoice() {
    const s = this.state;
    if (!s?.listening || s.busy || s.reviewId != null || s.canResume ||
        (s.phase !== "ready" && s.phase !== "done" && s.phase !== "waiting") || !this.voicePanelReady()) return false;
    this.panel.webContents.send("side-dive:expand-voice");
    return true;
  }
  canOpenVoice() {
    const s = this.state;
    return this.voicePanelReady() && s?.phase === "ready" && !s.busy &&
      !s.listening && !s.partial && s.reviewId == null && !s.canResume;
  }
  offerVoice(mode: "voice" | "voiceWithEditor") {
    if (!this.canOpenVoice()) return false;
    this.panel.webContents.send("side-dive:reopen-voice", mode);
    return true;
  }
  canRetry() {
    return this.hasFocusedPanel();
  }
  hintClose() {
    if (!this.hasFocusedPanel() || this.panel.isMinimized() || this.panel.webContents.isCrashed()) return false;
    this.panel.webContents.send("side-dive:close-hint");
    return true;
  }
  restoreUnsent(value: string, offer: RecoveryOffer) {
    if (this.ready && !this.closed && !this.panel.isDestroyed() && this.panel.webContents.getURL() === origin)
      this.panel.webContents.send("side-dive:unsent", value, offer);
  }
  focus() {
    if (this.closed || !this.ready || this.editorMenu.open) return;
    this.nativeFocus("rememberFocus");
    this.panel.show();
    this.panel.focus();
    this.signal("focus");
  }
  launcherID() {
    if (this.closed || this.panel.isDestroyed()) return;
    return panelWindowId(this.panel.getMediaSourceId());
  }
  overlayIds() {
    const ids: number[] = [];
    for (const { win } of [...this.layers.values(), ...this.pointers.values()]) {
      if (win.isDestroyed()) continue;
      const id = panelWindowId(win.getMediaSourceId());
      if (id != null) ids.push(id);
    }
    return ids;
  }
  focused() {
    return !this.closed && !this.panel.isDestroyed() && this.panel.isFocused();
  }
  sender(e: IpcMainEvent) {
    return !this.closed && valid(this.panel, e);
  }
  layerSender(e: IpcMainEvent) {
    for (const { win } of this.layers.values()) if (valid(win, e, "#marks")) return win;
    return;
  }
  feedback(event: FeedbackEvent) {
    if (!this.closed) this.presentation?.receive(event);
  }
  desktopReply(text: string) {
    if (this.closed || !this.presentation) return false;
    if (!this.presentation.unplacedLabel(text)) return false;
    this.cardEvent("reply_unplaced", "desktop");
    return true;
  }
  panelPainted(status: unknown) {
    if (this.presentation && typeof status === "string" && status === this.state?.memoryStatus && this.isVisible())
      this.diagnostic?.("status_visible", status, {});
  }
  private cardEvent(stage: string, reason?: string, extra: Record<string, number> = {}) {
    if (!this.diagnostic || !this.presentation) return;
    const now = performance.now();
    if (stage === "reply_dispatched") {
      this.replyLayout = undefined;
      this.awaitingPaint = true;
    }
    if (stage === "reply_layout") this.replyLayout ??= now;
    if (stage === "reply_visible") {
      this.visibleSince ??= now;
      this.awaitingPaint = false;
      if (this.replyLayout != null) extra.layoutToVisibleMs = Math.round(now - this.replyLayout);
    }
    if (stage === "reply_closed" || stage === "reply_replaced" || stage === "reply_hidden") {
      extra.beforeVisible = Number(this.awaitingPaint);
      this.awaitingPaint = false;
      if (this.visibleSince != null) extra.durationMs = Math.round(now - this.visibleSince);
      this.visibleSince = undefined;
    }
    const frame = this.replyFrame;
    const area = frame && (frame.light ? frame.bounds : screen.getDisplayMatching(frame.bounds).workArea);
    const source = this.state?.phase === "waiting" || this.state?.reviewId != null ? "clarification" :
      this.state?.reply?.source ?? "reply";
    const r = this.cardRect ?? (frame?.light ? undefined : frame?.bounds);
    const count = [...this.layers.values()].filter(layer => !layer.win.isDestroyed() &&
      layer.win.isVisible() && !layer.win.isMinimized() && layer.visibleReply).length;
    this.diagnostic(stage, reason ?? source, {
      replyId: this.replyId, drawingId: this.state?.reply?.drawing ?? 0, visibleCount: count,
      ...(area && r && { x: r.x, y: r.y, width: r.width, height: r.height, workX: area.x, workY: area.y,
        workWidth: area.width, workHeight: area.height, display: frame.display }),
      ...extra,
    });
  }
  overlayRendered(e: IpcMainEvent, source: unknown, version: unknown, visible: unknown,
    observed?: (kind: "marks" | "reply" | "clarification") => void, geometry?: unknown) {
    if (this.closed || typeof visible !== "boolean") return;
    for (const layer of this.layers.values()) {
      if (!layer.loaded || !valid(layer.win, e, "#marks")) continue;
      if (source === "reply-painted" || source === "reply-expanded") {
        if (!this.presentation || version !== this.replyId || !layer.visibleReply || !layer.reply || !visible ||
            !layer.win.isVisible() || layer.win.isMinimized() || !Array.isArray(geometry) ||
            geometry.length !== (source === "reply-expanded" ? 5 : 4) ||
            !geometry.every(n => Number.isFinite(n) && Math.abs(n) <= 32768)) return;
        const now = performance.now();
        if (source === "reply-expanded") {
          if (this.expandedId === version) return;
          this.expandedId = version;
          this.cardEvent("reply_expanded", undefined, { expandedMs: Math.round(now - this.replySent),
            receiveToExpandedMs: Math.round(now - this.replyReceived), overflow: Number(!!geometry[4]) });
        } else {
          if (this.paintedId === version) {
            this.visibleSince ??= now;
            return;
          }
          this.paintedId = version;
          const timing = { paintMs: Math.round(now - this.replySent), receiveToVisibleMs: Math.round(now - this.replyReceived) };
          if (!this.firstPaint) this.cardEvent("reply_first_visible", undefined, { ...timing });
          this.firstPaint = true;
          this.cardEvent("reply_visible", undefined, timing);
        }
        return;
      }
      // A delayed report from a replaced drawing or a dismissed reply
      // must never bring back the button.
      if ((source === "marks" || source === "desktop-reply") && layer.marks && version === this.version) {
        layer.visibleMarks = visible;
        layer.visibleDesktopReply = visible && source === "desktop-reply" && layer.hasDesktopReply;
      } else if (source === "reply" && layer.reply && version === this.replyId) {
        layer.visibleReply = visible;
        // This is the final measured footprint, even while only the
        // first few characters are visible. Avoid the whole future card.
        if (visible && this.replyFrame?.light && Array.isArray(geometry) && geometry.length === 4 &&
            geometry.every(n => Number.isFinite(n) && Math.abs(n) <= 32768)) {
          const [x, y, width, height] = geometry.map(Math.round);
          if (x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= layer.bounds.width + 1 &&
              y + height <= layer.bounds.height + 1)
            this.cardRect = { x: layer.bounds.x + x, y: layer.bounds.y + y, width, height };
        }
      } else return;
      this.syncPanel();
      if (source === "reply" && this.replyLayout == null)
        this.cardEvent("reply_layout", undefined, { layoutMs: Math.round(performance.now() - this.replySent) });
      if (observed && visible && !layer.win.isDestroyed() && layer.win.isVisible() && !layer.win.isMinimized())
        observed(source !== "reply" ? "marks" : this.state?.phase === "waiting" ? "clarification" : "reply");
      return;
    }
  }
  hit(enabled: boolean, win = this.panel) {
    this.hitRequests.set(win, enabled);
    this.applyHit(win);
  }
  private applyHit(win: BrowserWindow) {
    if (win.isDestroyed()) return;
    const blocked = win === this.panel
      ? [...this.pointerScopes].some(scope => scope.passPanel)
      : this.pointerScopes.size > 0;
    const enabled = !blocked && (this.hitRequests.get(win) ?? win === this.panel);
    win.setIgnoreMouseEvents(!enabled, enabled ? undefined : { forward: true });
  }
  // Native input monitoring cancels the gesture before notifying us. Restore
  // the user's controls immediately, even if its final receipt is still in flight.
  releasePanelForUser() {
    if (this.closed || !this.pointerScopes.size) return;
    for (const scope of this.pointerScopes) scope.passPanel = false;
    this.applyHit(this.panel);
  }
  private syncPointerAccess() {
    if (this.closed) return;
    this.applyHit(this.panel);
    for (const { win } of this.layers.values()) this.applyHit(win);
  }
  private recordPanelGeometry() {
    if (!this.panel.isDestroyed()) this.panelGeometry = { bounds: this.panel.getBounds(), at: performance.now() };
  }
  // The native approach and drag both interpolate along straight segments.
  // Only skip the WindowServer wait if their entire padded bounding box
  // misses the panel. A marks/reply layer can receive hits anywhere on its
  // display. Pointer-only layers are permanently click-through.
  private clearPointerPath(input: DesktopInput, display: Electron.Display) {
    const last = this.panelGeometry;
    if (!last || performance.now() - last.at < pointerSettleMs || this.pointerScopes.size !== 1 ||
        this.drag || this.editorMenu.open || !this.isVisible() || this.layers.size || this.marks.length ||
        this.state?.reply || !Number.isSafeInteger(display.id) || display.id <= 0 || input.displayID !== display.id ||
        input.x == null || input.y == null) return false;
    const panel = this.panel.getBounds();
    if (panel.x !== last.bounds.x || panel.y !== last.bounds.y ||
        panel.width !== last.bounds.width || panel.height !== last.bounds.height) return false;
    const cursor = screen.getCursorScreenPoint();
    const { x, y, toX = x, toY = y } = input;
    if (input.action === "drag" && (input.toX == null || input.toY == null)) return false;
    // Include the helper's two-point pointer tolerance and reject edges.
    const left = Math.min(cursor.x, x, toX) - 2, right = Math.max(cursor.x, x, toX) + 2;
    const top = Math.min(cursor.y, y, toY) - 2, bottom = Math.max(cursor.y, y, toY) + 2;
    const valid = (r: Rectangle) => [r.x, r.y, r.width, r.height].every(Number.isSafeInteger) &&
      r.width > 0 && r.height > 0;
    const outside = (r: Rectangle) => right < r.x || left > r.x + r.width || bottom < r.y || top > r.y + r.height;
    const b = display.bounds;
    if (!valid(panel) || !outside(panel) || !valid(b) || left <= b.x || right >= b.x + b.width ||
        top <= b.y || bottom >= b.y + b.height || ![left, right, top, bottom].every(Number.isFinite)) return false;
    const displays = screen.getAllDisplays();
    return displays.some(d => d.id === display.id) && displays.every(({ id, bounds }) =>
      valid(bounds) && (id !== display.id ? outside(bounds) :
        bounds.x === b.x && bounds.y === b.y && bounds.width === b.width && bounds.height === b.height));
  }
  async pointerScope<T>(input: DesktopInput, send: () => Promise<T>) {
    if (this.closed || input.x == null || input.y == null) return send();
    const token = { passPanel: true };
    this.pointerScopes.add(token);
    const r = this.cardRect ?? (this.replyFrame?.light ? undefined : this.replyFrame?.bounds);
    const avoid = this.presentation && r && this.state?.reply && !this.replyHidden &&
      Math.max(input.x, input.toX ?? input.x) >= r.x - 6 && Math.min(input.x, input.toX ?? input.x) <= r.x + r.width + 6 &&
      Math.max(input.y, input.toY ?? input.y) >= r.y - 6 && Math.min(input.y, input.toY ?? input.y) <= r.y + r.height + 6;
    try {
      if (avoid && ++this.replyAvoid === 1) {
        clearTimeout(this.restoreReply);
        if (!this.restoreReply) this.cardEvent("reply_hidden", "target");
        this.restoreReply = undefined;
        this.paintReply();
      }
      const display = screen.getDisplayNearestPoint({ x: Math.round(input.x), y: Math.round(input.y) });
      // A clear path must leave Stop clickable throughout lookup and delivery.
      try { token.passPanel = !this.clearPointerPath(input, display); } catch { /* uncertain geometry */ }
      this.syncPointerAccess();
      this.layer(display, "pointer");
      // On macOS ignoreMouseEvents reaches the WindowServer asynchronously.
      if (process.platform === "darwin" && token.passPanel) await delay(pointerSettleMs);
      return await send();
    } finally {
      this.pointerScopes.delete(token);
      if (avoid && --this.replyAvoid === 0 && !this.closed) {
        this.restoreReply = setTimeout(() => {
          this.restoreReply = undefined;
          this.paintReply();
        }, 150);
        this.restoreReply.unref();
      }
      this.syncPointerAccess();
    }
  }

  modelPointer(sample: ModelPointer) {
    if (this.closed || !this.pointerScopes.size) return;
    const display = screen.getDisplayNearestPoint({ x: Math.round(sample.x), y: Math.round(sample.y) });
    const layer = this.layer(display, "pointer");
    if (this.pointerLayer !== layer) {
      this.clearModelPointer();
      this.pointerLayer = layer;
    }
    clearTimeout(this.pointerTimeout);
    layer.pointer = sample;
    this.paintPointer(layer);
    if (!this.state?.busy) this.fadeModelPointer();
  }
  private fadeModelPointer() {
    clearTimeout(this.pointerTimeout);
    this.pointerTimeout = setTimeout(() => this.clearModelPointer(), 1500);
    this.pointerTimeout.unref();
  }
  clearModelPointer() {
    clearTimeout(this.pointerTimeout);
    const layer = this.pointerLayer;
    this.pointerLayer = undefined;
    if (!layer || layer.win.isDestroyed()) return;
    layer.pointer = undefined;
    this.paintPointer(layer);
  }
  private paintPointer(layer: Overlay) {
    const { win, loaded, pointer, bounds } = layer;
    if (!loaded || win.isDestroyed()) return;
    win.webContents.send("side-dive:pointer", pointer && {
      phase: pointer.phase, x: pointer.x - bounds.x, y: pointer.y - bounds.y,
    });
    this.syncOverlay(layer);
  }
  validMark(version: number, index: number, sender: BrowserWindow) {
    if (version !== this.version || !Number.isInteger(index) || index < 0 || index >= this.marks.length) return false;
    const display = this.marks[index].display;
    return display == null || this.layers.get(display)?.win === sender;
  }
  // Hide only this presentation. Keep the task result in the session.
  closeReply(id: number, sender: BrowserWindow, automatic = false) {
    if (id !== this.replyId || !this.replyFrame || this.layers.get(this.replyFrame.display)?.win !== sender) return;
    this.hideReply(automatic);
  }
  hideReply(automatic = false) {
    if (!this.state?.reply || this.replyHidden) return;
    this.cardEvent("reply_closed", automatic ? "expired" : "dismissed");
    this.presentation?.dismiss(automatic);
    this.replyHidden = true;
    this.firstPaint = false;
    this.cardRect = this.replyFrame = undefined;
    this.paintReply();
  }
  private layout(height: number) {
    if (this.ready && !this.closed && !this.panel.isDestroyed())
      this.panel.webContents.send("side-dive:layout", panelLayout(this.position, height));
  }
  signal(name: "focus" | "toggle-voice" | "silence" | "reset-history" | "input-hint") {
    if (this.ready && !this.closed && !this.panel.isDestroyed()) this.panel.webContents.send("side-dive:" + name);
  }
  stopKeyInput(notice?: InputNotice) {
    if (this.stopKey?.input(notice) && this.state?.phase === "paused") this.update(this.runnerState ?? this.state);
  }
  update(state: PanelState) {
    if (this.presentation) {
      this.runnerState = state;
      state = this.presentation.project(state);
    }
    if (this.pointerLayer) {
      if (state.phase === "paused" || state.phase === "error" || state.phase === "ready" ||
          state.reviewId != null || state.partial) this.clearModelPointer();
      else if (this.state?.busy && !state.busy) this.fadeModelPointer();
    }
    if (state.phase === "ready" || state.phase === "error" || state.phase === "paused" ||
        state.reviewId != null || state.partial || state.listening) this.forgetDragFocus();
    const previousReply = this.state?.reply;
    const replyChanged = previousReply !== state.reply;
    const waitingChanged = (this.state?.phase === "waiting") !== (state.phase === "waiting");
    if (replyChanged) {
      // Closing a partial answer applies to the rest of its stream, too.
      if (previousReply && !this.replyHidden) this.cardEvent(state.reply ? "reply_replaced" : "reply_closed",
        state.reply ? "updated" : "retired");
      if (!previousReply || !state.reply || !this.replyFrame?.light || state.reply.stream == null) {
        this.firstPaint = false;
        this.cardRect = undefined;
      }
      if (this.presentation || !previousReply?.pending || !state.reply || previousReply.voiceTurn !== state.reply.voiceTurn)
        this.replyHidden = false;
      this.replyId++;
    }
    this.state = state;
    const light = !!this.presentation && state.reply?.stream != null;
    const anchor = state.reply?.anchor;
    if (!state.reply || light !== !!this.replyFrame?.light || (!light &&
        (anchor?.[0] !== previousReply?.anchor?.[0] || anchor?.[1] !== previousReply?.anchor?.[1])))
      this.replyFrame = undefined;
    if (replyChanged && state.reply && this.presentation) {
      this.replyReceived = performance.now();
      this.cardEvent("reply_received", undefined, { anchored: Number(!!anchor) });
    }
    if (replyChanged || waitingChanged) this.paintReply();
    this.syncPanel(true);
  }
  private syncPanel(stateChanged = false) {
    if (!this.ready || this.closed || !this.state || this.panel.isDestroyed()) return;
    // Native desktop labels and standalone replies share the marks window.
    // Only expose the display that actually rendered a reply, until both clear.
    if (this.recordMemoryUI) {
      for (const layer of this.layers.values()) {
        const { win } = layer;
        if (win.isDestroyed()) continue;
        const record = !!(layer.visibleReply || layer.visibleDesktopReply) && win.isVisible() && !win.isMinimized();
        if (record === !!layer.recordingReply) continue;
        win.setContentProtection(!record);
        layer.recordingReply = record;
      }
    }
    // The session retains hidden drawings and transient cursors. Only the
    // display layers know which annotations survived painting and clipping.
    const hasMarks = [...this.layers.values()].some(({ win, visibleMarks, visibleReply }) =>
      (visibleMarks || visibleReply) && !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
    );
    if (hasMarks !== this.withAction) {
      this.withAction = hasMarks;
      // Do not snap a panel back to its previous display during a drag.
      if (!this.drag) {
        const frame = this.panel.getBounds();
        const area = screen.getDisplayMatching(frame).workArea;
        const next = panelLocation(this.position, area, frame.height, hasMarks);
        if (frame.width !== next.width) {
          this.panel.setBounds(next);
          this.recordPanelGeometry();
        }
      }
    } else if (!stateChanged) return;
    const stopShortcut = this.stopKey?.sync();
    // Reply content only crosses the overlay's IPC channel, even while
    // the overlay is loading or has already been dismissed.
    const { reply: _reply, previewReply: _preview, ...launcher } = this.state;
    this.panel.webContents.send("side-dive:state", {
      ...launcher, hasMarks, ...(stopShortcut ? { stopShortcut } : {}),
    } satisfies LauncherState);
  }
  glass(rects: unknown) {
    if (
      this.closed ||
      !this.ready ||
      this.panel.isDestroyed() ||
      process.platform !== "darwin" ||
      !Array.isArray(rects) ||
      rects.length !== 16 ||
      !rects.every((n) => typeof n === "number" && n >= 0 && n <= 1024)
    )
      return;
    // Follow the visible editor or folded transcript, including when the
    // caption is wider than the editor or the action is on its own side.
    const visible = [0, 4, 8, 12].filter(i => rects[i + 2] > 0);
    const previousWidth = this.content, previousCenter = this.contentCenter;
    if (visible.length) {
      const left = Math.min(...visible.map(i => rects[i]));
      const right = Math.max(...visible.map(i => rects[i] + rects[i + 2]));
      this.content = right - left;
      this.contentCenter = (left + right) / 2;
    }
    if (this.presentation && visible.length) {
      const bottom = Math.ceil(Math.max(...visible.map(i => rects[i + 1] + rects[i + 3])));
      if (bottom !== this.surfaceBottom || previousWidth !== this.content || previousCenter !== this.contentCenter) {
        this.surfaceBottom = bottom;
        if (this.state?.reply) this.paintReply();
      }
    }
    if (this.surface === null) return;
    let applied = false;
    try {
      applied = !!this.nativeSurface()?.update(this.panel.getNativeWindowHandle(), rects);
    } catch {
      this.surface = null;
    }
    this.panel.webContents.send("side-dive:glass", applied);
  }
  adjust(height: number) {
    if (this.closed || !Number.isFinite(height)) return;
    const current = this.panel.getBounds();
    const display = screen.getDisplayMatching(current);
    const h = panelLocation(this.position, display.workArea, height).height;
    if (current.height !== h) {
      this.panel.setBounds({ ...current, height: h });
      this.recordPanelGeometry();
    }
  }
  move(dx: number, dy: number, elapsed?: number) {
    if (this.closed || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const b = this.panel.getBounds();
    const step = Math.min(500, Math.max(-500, dx));
    const at = performance.now();
    if (!this.drag) {
      const duration = elapsed && Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
      this.drag = {
        display: screen.getDisplayMatching(b).id,
        sample: duration ? dragSample({ at: at - duration, distance: 0, velocity: 0 }, step, at)
                         : { at, distance: step, velocity: 0 },
      };
    } else this.drag.sample = dragSample(this.drag.sample, step, at);
    this.panel.setPosition(
      Math.round(b.x + step),
      Math.round(b.y + Math.min(500, Math.max(-500, dy))),
    );
  }
  snap(position?: SideDivePosition) {
    const b = this.panel.getBounds();
    const centre = b.x + (this.contentCenter ?? b.width / 2 + panelShift(this.position, b.width, this.content));
    const drag = this.drag;
    this.drag = undefined;
    const display = !position && drag
      ? screen.getDisplayNearestPoint({ x: Math.round(centre), y: Math.round(b.y + Math.min(27, b.height / 2)) })
      : screen.getDisplayMatching(b);
    const area = display.workArea;
    this.position = (this.presentation ? "center" : position) ?? (drag && drag.display === display.id
      ? dragAnchor(this.position, area.width, this.content, centre - area.x, dragSample(drag.sample, 0, performance.now()))
      : snap(centre, area));
    this.panel.setBounds(panelLocation(this.position, area, b.height, this.withAction));
    this.recordPanelGeometry();
    this.layout(area.height);
    if (this.state?.reply) {
      if (!this.replyFrame?.light) this.replyFrame = undefined;
      this.paintReply();
    }
    return this.position;
  }
  workAreaChanged() {
    if (this.closed || this.panel.isDestroyed()) return;
    const frame = this.replyFrame;
    if (frame?.light) {
      const display = screen.getAllDisplays().find(d => d.id === frame.display);
      if (!display) return this.reconfigureDisplays();
      frame.bounds = display.workArea;
    }
    this.snap(this.position);
  }
  reconfigureDisplays() {
    if (this.closed || this.panel.isDestroyed()) return;
    this.marks = [];
    this.version++;
    this.disposeLayers();
    this.replyFrame = this.cardRect = undefined;
    this.snap(this.position);
    this.layer(screen.getDisplayMatching(this.panel.getBounds()), "pointer");
    this.paintReply();
  }
  private disposeLayers() {
    clearTimeout(this.pointerTimeout);
    this.pointerLayer = undefined;
    for (const pool of [this.layers, this.pointers]) {
      for (const { win } of pool.values()) if (!win.isDestroyed()) win.destroy();
      pool.clear();
    }
  }
  private layer(display: Electron.Display, surface: Exclude<Surface, "panel"> = "marks") {
    const pool = surface === "pointer" ? this.pointers : this.layers;
    const existing = pool.get(display.id);
    if (existing) return existing;
    const win = make(display.bounds, surface, this.partition, surface === "pointer" && this.recordPointer);
    const item: Overlay = { win, loaded: false, bounds: display.bounds };
    pool.set(display.id, item);
    if (surface === "marks") {
      const changed = () => this.syncPanel();
      win.on("hide", changed);
      win.on("show", changed);
      win.on("minimize", changed);
      win.on("restore", changed);
      win.webContents.on("render-process-gone", () => {
        if (!win.isDestroyed()) win.destroy();
      });
    }
    win.once("closed", () => {
      if (pool.get(display.id) === item) pool.delete(display.id);
      if (this.pointerLayer === item) this.pointerLayer = undefined;
      if (surface === "marks") this.syncPanel();
    });
    void loadSideDivePage(win, page, surface)
      .then(() => {
        if (win.isDestroyed() || this.closed) return;
        item.loaded = true;
        win.setBounds(display.bounds);
        item.bounds = win.getBounds();
        if (surface === "pointer") {
          if (item.pointer) this.paintPointer(item);
          return;
        }
        this.paint();
        this.paintReply();
      })
      .catch(() => {
        if (!win.isDestroyed()) win.destroy();
      });
    return item;
  }
  draw(marks: readonly DisplayMark[]) {
    if (this.closed) return;
    this.version++;
    this.marks = marks;
    this.presentation?.draw(marks);
    this.paint();
  }
  private paint() {
    const visible = new Set<number>();
    for (const [slot, { rect: [x, y, w, h], display: owner }] of this.marks.entries()) {
      if (this.presentation?.suppressed.has(slot)) continue;
      const display = owner != null ? screen.getAllDisplays().find((d) => d.id === owner) : screen.getDisplayMatching({
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.ceil(w)),
        height: Math.max(1, Math.ceil(h)),
      });
      if (!display) continue;
      this.layer(display);
      visible.add(display.id);
    }
    for (const [id, layer] of this.layers) {
      const { win, bounds } = layer;
      if (!layer.loaded || win.isDestroyed()) continue;
      const shown = visible.has(id);
      if (shown || layer.marks) {
        const marks = shown ? this.marks.map((m, slot) => ({ ...m, slot }))
          .filter(m => !this.presentation?.suppressed.has(m.slot) && (m.display == null || m.display === id)) : [];
        if (!marks.some(m => m.kind !== "cursor")) layer.visibleMarks = false;
        layer.hasDesktopReply = marks.some(isDesktopReply);
        if (!layer.hasDesktopReply) layer.visibleDesktopReply = false;
        win.webContents.send("side-dive:marks", {
          marks,
          x: bounds.x,
          y: bounds.y,
          en: this.en,
          version: this.version,
        });
      }
      layer.marks = shown;
      this.syncOverlay(layer);
    }
    this.syncPanel();
  }
  avoidEditor([x, y, width, height]: readonly [number, number, number, number]) {
    const frame = this.replyFrame;
    if (!frame?.light || !this.state?.reply || this.closed || width <= 0 || height <= 0) return;
    const area = frame.bounds;
    if (x >= area.x + area.width || y >= area.y + area.height || x + width <= area.x || y + height <= area.y) return;
    frame.editor = { x: Math.floor(x), y: Math.floor(y),
      width: Math.ceil(x + width) - Math.floor(x), height: Math.ceil(y + height) - Math.floor(y) };
    this.paintReply();
  }

  private replyZone(frame: NonNullable<LiveWindows["replyFrame"]>, layer: Rectangle): ReplyZone {
    const b = this.panel.getBounds();
    const center = this.contentCenter ?? b.width / 2;
    const panel = { x: Math.floor(b.x + center - this.content / 2) - layer.x, y: b.y - layer.y,
      width: Math.ceil(this.content), height: this.surfaceBottom };
    const area = { ...frame.bounds, x: frame.bounds.x - layer.x, y: frame.bounds.y - layer.y };
    const anchor = frame.anchor && { x: frame.anchor.x - layer.x, y: frame.anchor.y - layer.y };
    const editor = frame.editor && { ...frame.editor, x: frame.editor.x - layer.x, y: frame.editor.y - layer.y };
    return { area, panel, anchor, editor };
  }

  private paintReply() {
    if (!this.ready || this.closed || this.panel.isDestroyed()) return;
    const reply = this.replyHidden || this.replyAvoid || this.restoreReply ? undefined : this.state?.reply;
    if (reply && !this.replyFrame) {
      const composer = this.panel.getBounds();
      const anchor = reply.anchor && { x: Math.round(reply.anchor[0]), y: Math.round(reply.anchor[1]) };
      if (this.presentation && reply.stream != null) {
        // Only a point actually inside a matching live display is a hint.
        // getDisplayNearestPoint would also accept gaps and detached screens.
        const hit = reply.anchor && screen.getAllDisplays().find(({ id, bounds: b }) =>
          (reply.display == null || reply.display === id) && reply.anchor![0] >= b.x && reply.anchor![0] < b.x + b.width &&
          reply.anchor![1] >= b.y && reply.anchor![1] < b.y + b.height);
        const display = hit ?? screen.getDisplayMatching(composer);
        this.replyFrame = { display: display.id, bounds: display.workArea, light: true, anchor: hit ? anchor : undefined };
        this.layer(display);
      } else {
        const display = anchor ? screen.getDisplayNearestPoint(anchor) : screen.getDisplayMatching(composer);
        const marks = this.marks.map(({ rect: [x, y, width, height] }) => ({ x, y, width, height }));
        const bounds = replyBounds(display.workArea, composer, screen.getCursorScreenPoint(), marks, anchor);
        this.replyFrame = { display: display.id, bounds };
        this.layer(display);
      }
    }
    for (const [id, layer] of this.layers) {
      const { win, bounds } = layer;
      if (!layer.loaded || win.isDestroyed()) continue;
      const frame = this.replyFrame;
      const content = reply && frame?.display === id ? {
        id: this.replyId, keepOpen: !frame.light && this.state?.phase === "waiting",
        text: reply.text, pending: reply.pending, voiceTurn: reply.voiceTurn, en: this.en,
        ...(frame.light && { zone: this.replyZone(frame, bounds), stream: reply.stream }),
        bounds: { ...frame.bounds, x: frame.bounds.x - bounds.x, y: frame.bounds.y - bounds.y },
      } : null;
      const key = content ? JSON.stringify(content) : undefined;
      const suspended = !!(frame?.light && frame.display === id && (this.replyAvoid || this.restoreReply) &&
        this.state?.reply && !this.replyHidden);
      if (layer.reply !== key || (!!layer.replySuspended && !suspended)) {
        layer.reply = key;
        layer.replySuspended = suspended;
        if (!content?.text.trim()) layer.visibleReply = false;
        // A launcher reflow or a temporary hide/show is still the same delivery.
        if (content && this.presentation && this.dispatchedId !== content.id) {
          this.dispatchedId = content.id;
          this.replySent = performance.now();
          this.cardEvent("reply_dispatched", undefined, { receiveToDispatchMs: Math.round(this.replySent - this.replyReceived) });
        }
        if (suspended) win.webContents.send("side-dive:reply", null, true);
        else win.webContents.send("side-dive:reply", content);
        this.syncOverlay(layer);
      }
    }
    this.syncPanel();
  }
  private syncOverlay({ win, marks, reply, pointer }: Overlay) {
    if (marks || reply || pointer) {
      if (!win.isVisible()) win.showInactive();
    } else if (win.isVisible()) win.hide();
  }
  destroy() {
    if (this.closed) return;
    if (this.visibleSince != null || this.awaitingPaint) this.cardEvent("reply_closed", "shutdown");
    this.closed = true;
    clearTimeout(this.restoreReply);
    this.presentation?.clear();
    this.runnerState = undefined;
    this.pointerScopes.clear();
    this.stopKey?.release();
    this.editorMenu.destroy();
    this.partition.setPermissionCheckHandler(null);
    this.partition.setPermissionRequestHandler(null);
    this.disposeLayers();
    if (!this.panel.isDestroyed()) this.panel.destroy();
  }
}
