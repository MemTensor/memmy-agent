import { BrowserWindow, ipcMain, screen, session, type IpcMainEvent } from "electron";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SideDivePreferences } from "@memmy/desktop-interface";
import {
  CanvasBook,
  canvasEnvelope,
  type CanvasPage,
  type CanvasPicture,
  type CanvasPort,
  type CanvasRequest,
  type PreparedDrawing,
} from "./canvas.js";
import { presentCanvas } from "./canvas-order.js";
import { panelWindowId } from "./binding.js";
import { loadSideDivePage } from "./load-page.js";
import { applyDrawing, center, contains, projectDrawing } from "./canvas-projection.js";
import type { Box, Mark } from "./contract.js";
import type { MarkOwner, MarkSurface } from "./finished-marks.js";
import { drawPlan, prepareDrawingStream, renderDrawing } from "./canvas-plan.js";
import { ModelError, type Connect, type LocalModel } from "./model-protocol.js";
import { canvasFrame, canvasStep, type CanvasStep, type CanvasResult, type CanvasViewGeometry } from "./canvas-protocol.js";

const file = join(import.meta.dirname, "../side-dive-canvas.html");
const origin = pathToFileURL(file).href;
const preload = join(import.meta.dirname, "../../preload/side-dive-canvas.bundle.cjs");
const channel = "side-dive:canvas";
type Entry = { win: BrowserWindow; page: CanvasPage; ready: Promise<void>; paper?: { width: number; height: number; rect: Box } };
const minWidth = 442;
const minHeight = 340;
function windowBounds(request: Electron.Rectangle) {
  const area = screen.getDisplayMatching(request).workArea;
  if (
    area.width < minWidth ||
    area.height < minHeight ||
    request.x >= area.x + area.width ||
    request.y >= area.y + area.height ||
    request.x + request.width <= area.x ||
    request.y + request.height <= area.y
  )
    return;
  const width = Math.min(area.width, Math.max(minWidth, request.width));
  const height = Math.min(area.height, Math.max(minHeight, request.height));
  return {
    x: Math.max(area.x, Math.min(area.x + area.width - width, request.x)),
    y: Math.max(area.y, Math.min(area.y + area.height - height, request.y)),
    width,
    height,
  };
}
type ReferenceModel = LocalModel & { prepare?(): Promise<void>; close(): void };
type CanvasOptions = {
  en: boolean;
  book: CanvasBook;
  inspect(owners: MarkOwner[]): Promise<MarkSurface[] | undefined>;
  current(): boolean;
  panelFocused?(): boolean;
  interrupt(): void;
  connect: Connect;
  referenceModel?(): ReferenceModel;
  settings(): SideDivePreferences;
};
export class CanvasWindows implements CanvasPort {
  private windows = new Map<number, Entry>();
  private opening = new Map<CanvasPage, { previous?: CanvasPage }>();
  private partition?: Electron.Session;
  private drawing?: CanvasPage;
  private discardDrawing?: () => void;
  private closed = false;
  private references = new Map<AbortSignal, { model: ReferenceModel; claimed?: boolean; close(): void }>();
  constructor(private o: CanvasOptions) {
    ipcMain.on(channel, this.action);
  }
  hasOpenCanvas() {
    return !!(this.opening.size || this.windows.size);
  }
  visibleWindowIds() {
    const ids: number[] = [];
    if (this.closed || !this.o.current()) return ids;
    for (const { win } of this.windows.values()) {
      if (win.isDestroyed() || !win.isVisible() || win.isMinimized() || win.webContents.getURL() !== origin) continue;
      const id = panelWindowId(win.getMediaSourceId());
      if (id) ids.push(id);
    }
    return ids;
  }
  state() {
    if (this.closed || !this.o.current()) return;
    const { book } = this.o;
    const page = book.selected;
    const entry = page && this.windows.get(page.id);
    const visible = !!(entry && entry.page === page && !entry.win.isDestroyed() &&
      entry.win.isVisible() && !entry.win.isMinimized());
    return {
      count: book.count,
      selected: page && {
        id: page.id, version: page.version, visible, hasArtwork: !!page.strokes.length,
        drawing: visible && page === this.drawing,
      },
    };
  }
  release() {
    this.discardDrawing?.();
    this.drawing = undefined;
  }
  // A blur precedes the receiving window's focus. Switching between the
  // selected canvas and its own launcher must keep the current drawing.
  checkFocus() {
    const page = this.drawing;
    if (!page) return;
    setImmediate(() => {
      if (this.drawing === page && !this.closed && this.o.current() && !this.o.panelFocused?.())
        this.takeover(true);
    });
  }
  takeover(physical = false) {
    const win = this.drawing && this.windows.get(this.drawing.id)?.win;
    if (physical && win && !win.isDestroyed() && win.isFocused()) return;
    this.release();
    this.o.interrupt();
  }
  private send(entry: Entry, message?: string) {
    if (
      !this.closed &&
      this.o.current() &&
      !entry.win.isDestroyed() &&
      entry.win.webContents.getURL() === origin
    )
      entry.win.webContents.send(channel, this.o.book.view(entry.page), message);
  }
  private refresh() {
    for (const entry of this.windows.values()) this.send(entry);
  }
  private defaultBounds() {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const w = Math.min(882, area.width - 24, Math.round((area.height - 148) * 1.6));
    const h = Math.min(Math.round(w * 0.625) + 80, area.height - 24);
    const offset = 16 * (this.windows.size % 4);
    return {
      width: Math.max(400, w),
      height: Math.max(300, h),
      x: area.x + Math.floor((area.width - w) / 2) + offset,
      y:
        area.y +
        Math.max(0, Math.min(area.height - h, Math.max(86, Math.round((area.height - h) / 2)) + offset)),
    };
  }
  private create(page: CanvasPage, bounds: Electron.Rectangle) {
    if (!this.partition) {
      this.partition = session.fromPartition("memmy-draw-" + randomUUID(), { cache: false });
      this.partition.setPermissionCheckHandler(() => false);
      this.partition.setPermissionRequestHandler((_c, _p, cb) => cb(false));
    }
    const win = new BrowserWindow({
      title: "SideDive · " + page.title,
      show: false,
      ...bounds,
      minWidth,
      minHeight,
      backgroundColor: "#f3f4f6",
      titleBarStyle: "hiddenInset",
      autoHideMenuBar: true,
      fullscreenable: false,
      acceptFirstMouse: true,
      webPreferences: {
        session: this.partition,
        preload,
        sandbox: true,
        contextIsolation: true,
        webSecurity: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.on("will-attach-webview", (e) => e.preventDefault());
    win.on("focus", () => {
      if (!this.closed && this.o.current()) {
        if (this.o.book.selected !== page) this.o.interrupt();
        this.o.book.select(page.id);
        this.drawing = page;
      }
    });
    const inactive = () => {
      if (!this.closed && this.o.current() && this.drawing === page) this.takeover();
    };
    win.on("blur", () => this.checkFocus());
    win.on("hide", inactive);
    win.on("minimize", inactive);
    win.on("closed", () => {
      if (this.windows.get(page.id)?.win !== win) return;
      this.windows.delete(page.id);
      if (!this.closed && this.o.current() && this.o.book.selected === page) {
        this.o.interrupt();
        this.release();
      }
    });
    win.webContents.on("render-process-gone", () => {
      if (!win.isDestroyed()) win.destroy();
    });
    const ready = loadSideDivePage(win, file);
    const entry: Entry = { page, win, ready };
    win.webContents.ipc.on(channel + ":paper", (event, body) => {
      if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== origin ||
          !Array.isArray(body) || body.length !== 6 || !body.every(Number.isFinite)) return;
      const [width, height, x, y, w, h] = body;
      if (x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height)
        entry.paper = { width, height, rect: [x, y, w, h] };
    });
    this.windows.set(page.id, entry);
    return entry;
  }
  private async show(page: CanvasPage, signal?: AbortSignal, bounds?: Electron.Rectangle, valid?: () => boolean) {
    if (this.closed || !this.o.current() || signal?.aborted) return;
    const existing = this.windows.get(page.id);
    const entry = existing ?? this.create(page, bounds ?? this.defaultBounds());
    let cancel: (() => void) | undefined;
    try {
      if (signal) {
        const aborted = new Promise<void>((resolve) => {
          cancel = () => resolve();
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", cancel, { once: true });
        });
        await Promise.race([entry.ready, aborted]);
      } else await entry.ready;
    } catch (error) {
      if (this.windows.get(page.id) === entry) this.windows.delete(page.id);
      if (!entry.win.isDestroyed()) entry.win.destroy();
      throw error;
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
    }
    if (
      this.closed ||
      !this.o.current() ||
      entry.win.isDestroyed() ||
      this.windows.get(page.id) !== entry ||
      signal?.aborted ||
      valid?.() === false ||
      this.o.book.selected !== page
    )
      return;
    this.refresh();
    if (entry.win.isMinimized()) entry.win.restore();
    if (existing && bounds) entry.win.setBounds(bounds);
    presentCanvas(entry.win, signal === undefined);
    this.drawing = page;
    return entry;
  }
  private action = (event: IpcMainEvent, body: unknown) => {
    if (this.closed || !this.o.current()) return;
    const entry = Array.from(this.windows.values()).find(
      (e) => !e.win.isDestroyed() && e.win.webContents === event.sender,
    );
    if (!entry || event.senderFrame !== event.sender.mainFrame || event.sender.getURL() !== origin) return;
    const decoded = canvasEnvelope.safeParse(body);
    if (!decoded.success) return;
    const { action, version } = decoded.data;
    // Even if a drawing arrived while the user was pressing down, the
    // physical edit wins. Never apply a stale edit to the newer drawing.
    this.o.interrupt();
    if (version !== entry.page.version) {
      this.send(
        entry,
        this.o.en ? "The canvas changed. Try that edit again" : "画布已更新，请重试刚才的操作",
      );
      return;
    }
    const book = this.o.book;
    book.select(entry.page.id);
    this.drawing = entry.page;
    if (action.op === "interrupt") return;
    if (action.op === "new" || action.op === "show") {
      const next = action.op === "show" ? book.select(action.id) : book.create();
      if (!next) {
        this.send(entry, this.limit());
        return;
      }
      void this.show(next).catch(() => this.send(entry, this.o.en ? "Couldn’t open canvas" : "无法打开画布"));
      return;
    }
    if (book.edit(entry.page, action)) {
      if (action.op === "cut" || action.op === "copy") this.refresh();
      else this.send(entry);
    } else
      this.send(
        entry,
        this.o.en ? "Couldn’t apply that edit. Try a new canvas" : "没有完成这次修改，可以新建一张画布",
      );
  };
  private limit() {
    return this.o.en ? "You can use up to 12 canvases at once" : "同时最多可以使用 12 张画布";
  }
  async command(value: CanvasStep, view: CanvasViewGeometry | undefined, signal: AbortSignal,
    valid?: () => boolean): Promise<CanvasResult> {
    const active = () => {
      signal.throwIfAborted();
      if (this.closed || !this.o.current()) throw new DOMException("Inactive", "AbortError");
    };
    active();
    const { book } = this.o;
    const parsed = canvasStep.safeParse(value);
    if (!parsed.success || valid?.() === false) return { code: "execution_failed" };
    const step = parsed.data;
    if (step.op === "canvasList") {
      return book.list((page) => {
        const win = this.windows.get(page.id)?.win;
        return !!win && !win.isDestroyed() && (win.isVisible() || win.isMinimized());
      });
    }
    const frame = canvasFrame(step, view);
    const bounds = frame && windowBounds(frame);
    if (!bounds) return { code: "execution_failed" };
    const previous = book.selected;
    const known = book.find(step.canvas_id);
    const page = known ? book.select(known.id) : book.create(step.canvas_id, step.title);
    if (!page) return { code: "too_many_canvases" };
    // A retry can adopt a still-loading page. A cancelled predecessor
    // must never discard the retry's page or close a user's existing window.
    const reservation = !known
      ? { previous }
      : this.opening.has(page)
        ? { previous: this.opening.get(page)?.previous }
        : undefined;
    if (reservation) this.opening.set(page, reservation);
    const entry = await this.show(page, signal, bounds, valid).catch(() => undefined);
    if (reservation && this.opening.get(page) === reservation) {
      this.opening.delete(page);
      if (!entry && !page.version) {
        const pending = this.windows.get(page.id);
        if (
          !pending ||
          pending.win.isDestroyed() ||
          (!pending.win.isVisible() && !pending.win.isMinimized())
        ) {
          this.windows.delete(page.id);
          if (pending && !pending.win.isDestroyed()) pending.win.destroy();
          book.discardUnopened(page, reservation.previous);
        }
      }
    }
    active();
    return entry ? {} : { code: "execution_failed" };
  }
  async drawNative(mark: Mark, group: symbol, valid: () => boolean): Promise<"applied" | "desktop" | "stale" | "failed"> {
    const active = () => !this.closed && this.o.current() && valid();
    if (!active()) return "stale";
    const at = center(mark);
    const candidates = [];
    for (const entry of this.windows.values()) {
      const { win, page, paper } = entry;
      if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) continue;
      const bounds = win.getContentBounds();
      const frame: Box = [bounds.x, bounds.y, bounds.width, bounds.height];
      if (!contains(frame, at)) continue;
      const window = panelWindowId(win.getMediaSourceId());
      if (!window || !paper || bounds.width !== paper.width || bounds.height !== paper.height)
        return "stale";
      const [x, y, w, h] = paper.rect;
      const shape = projectDrawing(mark, [bounds.x + x, bounds.y + y, w, h], frame);
      if (shape) candidates.push({ entry, window, bounds, paper, version: page.version, shape });
    }
    if (!candidates.length) return "desktop";
    // The launcher can own keyboard focus while the canvas is visible.
    // Use the same front-to-back window regions as desktop annotations.
    const surfaces = await this.o.inspect(candidates.map(({ window }) => ({ pid: process.pid, window })));
    if (!active() || !surfaces) return "stale";
    for (const { entry, window, bounds, paper, version, shape } of candidates) {
      const surface = surfaces.find(s => s.window === window && s.pid === process.pid);
      if (!surface?.visible.some(rect => contains(rect, at))) continue;
      const { win, page } = entry;
      if (this.windows.get(page.id) !== entry || win.isDestroyed() || !win.isVisible() || win.isMinimized() ||
          win.webContents.getURL() !== origin || entry.paper !== paper || page.version !== version ||
          !isDeepStrictEqual(bounds, win.getContentBounds())) return "stale";
      if (!applyDrawing(page, shape, group)) return "failed";
      this.send(entry);
      return "applied";
    }
    return "desktop";
  }
  prepareReference(signal: AbortSignal) {
    if (this.closed || signal.aborted || !this.o.current() || this.references.has(signal)) return;
    // Isolate reference pictures from the panel conversation.
    const model = this.o.referenceModel?.();
    if (!model) return;
    const close = () => {
      if (!this.references.delete(signal)) return;
      signal.removeEventListener("abort", close);
      model.close();
    };
    this.references.set(signal, { model, close });
    signal.addEventListener("abort", close, { once: true });
    void model.prepare?.().catch(() => {});
  }
  prepareDrawing(req: CanvasRequest, instruction: string, signal: AbortSignal): PreparedDrawing | undefined {
    if (this.closed || signal.aborted || !this.o.current() || req.action !== "draw" || req.reference) return;
    const request = { ...req };
    const { en, connect, book } = this.o;
    const source = book.drawingSource(request);
    if (!source) return;
    this.discardDrawing?.();
    const preferences = { ...this.o.settings() };
    const owner = new AbortController();
    const current = () => !owner.signal.aborted && !signal.aborted && !this.closed &&
      this.o.current() && isDeepStrictEqual(preferences, this.o.settings());
    let entered = false;
    const canSend = () => current() && (entered || source.current());
    const dedicated = this.o.referenceModel?.();
    const drawing = prepareDrawingStream(drawPlan({
      instruction, page: { snapshot: () => source.snapshot }, preferences, signal: owner.signal, en,
      connect: async () => {
        if (!canSend()) return;
        const model = dedicated ?? await connect();
        if (canSend()) return model;
      },
    }));
    const discard = () => {
      if (this.discardDrawing !== discard) return;
      this.discardDrawing = undefined;
      signal.removeEventListener("abort", discard);
      owner.abort();
      drawing.close();
      dedicated?.close();
    };
    this.discardDrawing = discard;
    signal.addEventListener("abort", discard, { once: true });
    if (signal.aborted) discard();
    let claimed = false;
    return {
      discard,
      run: async progress => {
        if (claimed) throw new DOMException("Already claimed", "AbortError");
        claimed = true;
        try {
          if (!canSend()) throw new DOMException("Drawing changed", "AbortError");
          const stream = await drawing.resume();
          if (!canSend()) throw new DOMException("Drawing changed", "AbortError");
          // No await between validating the snapshot and selecting/creating
          // its target. Loading the window gets its own version check.
          entered = true;
          return await this.perform(request, instruction, owner.signal, progress, undefined, { stream, current });
        } finally {
          discard();
        }
      },
    };
  }
  run(...args: Parameters<CanvasPort["run"]>) {
    this.discardDrawing?.();
    const reference = this.references.get(args[2]);
    if (!reference) return this.perform(...args);
    if (reference.claimed) return Promise.reject(new ModelError("connection"));
    reference.claimed = true;
    return this.perform(...args).finally(reference.close);
  }
  private async perform(
    req: CanvasRequest,
    instruction: string,
    signal: AbortSignal,
    progress: (tokens: number) => void,
    picture?: CanvasPicture,
    prepared?: { stream: ReturnType<typeof drawPlan>; current(): boolean },
  ) {
    signal.throwIfAborted();
    const { book, en, connect } = this.o;
    if (!this.o.current() || this.closed) throw new DOMException("Inactive", "AbortError");
    if (!!req.reference !== !!picture || (picture && req.action !== "draw")) throw new ModelError("format");
    const absent = en
      ? "No matching canvas. Say “new canvas” to start one"
      : "没有找到画布，可以说「新建画布」";
    if (req.action === "list") {
      const page = book.selected;
      if (!page) return absent;
      return book
        .view(page)
        .list.map((p) => p.title)
        .join(en ? ", " : "、");
    }
    if (req.action === "hide") {
      if (!book.selected) return absent;
      this.release();
      this.windows.get(book.selected.id)?.win.hide();
      return en ? "Canvas hidden" : "已收起画布";
    }
    const create =
      req.fresh ||
      req.action === "new" ||
      (!book.selected && req.id == null && (req.action === "show" || req.action === "draw"));
    const page = create ? book.create() : req.id == null ? book.selected : book.select(req.id);
    if (!page) return create ? this.limit() : absent;
    const version = page.version, selection = book.selectionRevision;
    const active = () => book.selected === page &&
      (!prepared || (prepared.current() && book.selectionRevision === selection));
    const valid = prepared && (() => active() && page.version === version);
    const entry = await this.show(page, signal, undefined, valid);
    signal.throwIfAborted();
    if (valid && (!entry || !valid())) throw new DOMException("Drawing changed", "AbortError");
    if (!entry) return absent;
    if (req.action === "undo" || req.action === "redo" || req.action === "clear") {
      if (!page.apply({ op: req.action })) return en ? "No change to apply" : "没有可恢复的修改";
      this.send(entry);
    }
    if (req.action !== "draw") return page.title;
    const preferences = this.o.settings();
    // The panel conversation outlives a canvas turn. Never attach
    // reference pixels to it or reuse it for subsequent drawing requests.
    const isolated = !prepared && preferences.connection === "realtime";
    const reference = picture && this.references.get(signal);
    if (reference && !isolated) throw new ModelError("connection");
    const model = isolated ? reference?.model ?? this.o.referenceModel?.() : undefined;
    if (isolated && !model) throw new ModelError("connection");
    try {
      const stream = prepared?.stream ?? drawPlan({
        instruction, page, preferences, signal, connect: model ? async () => model : connect, en, picture,
      });
      const complete = await renderDrawing(
        page,
        stream,
        signal,
        () => this.o.current() && !this.closed && active() && this.windows.get(page.id) === entry,
        () => this.send(entry),
        progress,
      );
      return complete ?? page.title;
    } finally {
      if (!reference) model?.close();
    }
  }
  destroy() {
    this.closed = true;
    for (const reference of this.references.values()) reference.close();
    this.release();
    ipcMain.removeListener(channel, this.action);
    this.partition?.setPermissionRequestHandler(null);
    this.partition?.setPermissionCheckHandler(null);
    this.partition = undefined;
    for (const { win } of this.windows.values()) if (!win.isDestroyed()) win.destroy();
    this.windows.clear();
  }
}
