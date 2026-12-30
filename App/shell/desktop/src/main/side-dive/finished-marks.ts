import { MarkPolling } from "./mark-polling.js";
import type { Box, Frame, Mark, Point } from "./contract.js";

// One instance per open, authenticated LiveWindows session. Only the host
// owns this projection. The planner and command dispatcher never read it.
export type MarkOwner = Pick<Frame, "pid" | "window">;
export type MarkSurface = MarkOwner & {
  launch: number;
  rect: Box;
  visible: Box[];
  maximumFramesPerSecond?: number;
};
export type DisplayMark = Mark & { settled?: boolean; display?: number; replyId?: number };

// A settled projection may be copied on every repaint. Keep the original
// identity on the host only, never pass the original ink over IPC.
const origins = new WeakMap<DisplayMark, Mark>();
export const originalMark = (mark: DisplayMark) => origins.get(mark) ?? mark;

export function isDesktopReply(mark: Mark) {
  return mark.window === 0 && mark.kind === "note" && !!mark.textStyle && !!mark.label && mark.brush?.kind !== "text";
}

export function isReplyBackdrop(mark: DisplayMark, label: DisplayMark, size?: { width: number; height: number }) {
  if (!isDesktopReply(label) || mark.window !== label.window || mark.display !== label.display ||
      mark.label || mark.clip || label.clip) return false;
  if (mark.kind !== "platter" && mark.kind !== "fill" &&
      !((mark.kind === "rect" || mark.kind === "box") && mark.fill)) return false;
  const [x, y, w, h] = mark.rect;
  const [a, b, dw, dh] = label.rect;
  const dx = a + dw / 2 - x, dy = b + dh / 2 - y;
  // The provider lays out the original label, not our replacement scroll.
  // A bordered card can have generous insets and be wider than a short
  // reply. Keep the tighter fit for an ordinary background highlight.
  const framed = mark.kind === "platter" || !!(mark.fill && mark.stroke);
  const padding = framed ? 48 : 24;
  if (dx < 0 || dx >= w || dy < 0 || dy >= h || dx > padding || dy > padding) return false;
  // The renderer also checks the measured reply before grouping the two.
  if (!size) return true;
  if (framed) return w <= 2 * size.width + 2 * padding && h <= size.height + 2 * padding;
  return Math.abs(w - size.width) <= 2 * padding && Math.abs(h - size.height) <= 2 * padding;
}

interface Port {
  current(): boolean;
  display(rect: Box): number;
  inspect(owners: MarkOwner[]): Promise<MarkSurface[] | undefined>;
  draw(marks: DisplayMark[], retained: boolean): void;
}

type Saved = MarkOwner & {
  source: Mark;
  rect: Box;
  display: number;
  placement: "display" | "window";
  launch?: number;
  layout?: string;
  shown?: DisplayMark;
  projected?: boolean;
};

function project(saved: Saved, surface: MarkSurface): DisplayMark | undefined {
  if (!surface.visible.length) return;
  // Completed desktop ink stays in the coordinate system where it was
  // drawn. A different window covering part of it does not cut a hole in
  // the drawing. Keep any original bounds, never the current occluder.
  if (saved.placement === "display") {
    const { motion, contact, ripples, ...ink } = saved.source;
    return { ...ink, display: saved.display };
  }
  const dx = surface.rect[0] - saved.rect[0];
  const dy = surface.rect[1] - saved.rect[1];
  const [x, y, w, h] = saved.source.rect;
  const copy: DisplayMark = {
    ...saved.source,
    rect: [x + dx, y + dy, w, h],
    display: saved.display,
    clip: surface.visible,
  };
  if (copy.points) copy.points = copy.points.map(([u, v]): Point => [u + dx, v + dy]);
  delete copy.motion;
  delete copy.contact;
  delete copy.ripples;
  return copy;
}

export class FinishedMarks {
  private readonly retired = new WeakSet<Mark>();
  private readonly replyIds = new WeakMap<Mark, number>();
  private nextReplyId = 0;
  private saved: Saved[] = [];
  private live: readonly Mark[] = [];
  private routes: DisplayMark[] = [];
  private epoch = 0;
  private polling = false;
  private readonly clock = new MarkPolling(() => { void this.refresh(); });
  private again = false;

  constructor(private readonly port: Port) {}

  show(marks: readonly Mark[]) {
    if (!this.port.current()) return this.clear();
    this.live = marks;
    this.paint();
  }

  remember(
    marks: readonly Mark[],
    { pid, window, rect, displayLaunch }: MarkOwner & { rect: Box; displayLaunch?: number },
  ) {
    if (!this.port.current()) return;
    for (const mark of marks) {
      if (mark.kind === "cursor" || mark.window !== window || this.retired.has(mark) ||
        this.saved.some((s) => s.source === mark)) continue;
      if (mark.drawingId) {
        this.saved = this.saved.filter(
          (s) => s.pid !== pid || s.window !== window || s.source.drawingId !== mark.drawingId,
        );
      }
      // Do not retain the Frame, an observation ID, controls, image or action.
      this.saved.push({
        source: mark, pid, window, rect: [...rect], display: this.port.display(rect),
        placement: displayLaunch == null ? "window" : "display", launch: displayLaunch,
      });
    }
    this.saved = this.saved.slice(-12);
    this.epoch++;
    void this.refresh();
  }

  clear() {
    this.clock.reset();
    this.epoch++;
    for (const s of this.saved) this.retired.add(s.source);
    this.saved = [];
    this.live = [];
    this.again = false;
    this.paint();
  }

  // Version and sender checks are performed by LiveWindows before mapping
  // the displayed slot back to a *live* index. Old slots are erase-only.
  erase(slot: number): number | undefined {
    if (!this.port.current()) {
      this.clear();
      return;
    }
    const mark = this.routes[slot];
    if (!mark) return;
    const live = this.live.indexOf(mark);
    this.retire([mark]);
    if (live >= 0) return live;
  }

  closeReply(slot: number, backdrop?: number) {
    const mark = this.routes[slot];
    if (!this.port.current() || !mark || !isDesktopReply(mark)) return;
    const removed = [mark];
    const plate = backdrop == null ? undefined : this.routes[backdrop];
    // The renderer gets only the slots on its display. A projection on
    // another display must not split an otherwise adjacent reply pair.
    if (plate && backdrop != null && backdrop < slot && isReplyBackdrop(plate, mark) &&
        this.routes.slice(backdrop + 1, slot).every(m => m.display != null && m.display !== mark.display))
      removed.push(plate);
    this.retire(removed);
    return removed;
  }

  private retire(removed: Mark[]) {
    for (const mark of removed) this.retired.add(mark);
    this.saved = this.saved.filter(s => !removed.includes(s.source));
    if (!this.saved.length) this.clock.reset();
    this.paint();
  }

  async refresh(switched = false): Promise<void> {
    if (!this.saved.length) return;
    if (!this.port.current()) return this.clear();
    if (switched) {
      // Suppress the old projection until the new stacking order is known.
      this.epoch++;
      for (const s of this.saved) {
        s.shown = undefined;
        s.layout = "hidden";
      }
      this.paint();
    }
    if (this.polling) {
      this.again = true;
      return;
    }
    const epoch = this.epoch;
    const owners = new Map(this.saved.map(({ pid, window }) => [window, { pid, window }]));
    this.polling = true;
    const start = this.clock.begin();
    try {
      let result: MarkSurface[] | undefined;
      try { result = await this.port.inspect([...owners.values()]); }
      catch { result = undefined; }
      if (epoch !== this.epoch) return;
      if (!this.port.current()) return this.clear();
      let dirty = false, changed = false;
      let rate: number | undefined;
      this.saved = this.saved.filter((s) => {
        const surface = result?.find((item) => item.pid === s.pid && item.window === s.window);
        // A missing entry in a complete snapshot denotes a closed or replaced
        // owner. A failed query or an occluded owner only hides the projection.
        if (result && (!surface || (s.launch != null && surface.launch !== s.launch))) {
          this.retired.add(s.source);
          dirty = true;
          return false;
        }
        if (surface) {
          s.launch = surface.launch;
          if (surface.visible.length && (this.port.display(surface.rect) !== s.display ||
            Math.abs(surface.rect[2] - s.rect[2]) > 0.01 * s.rect[2] ||
            Math.abs(surface.rect[3] - s.rect[3]) > 0.01 * s.rect[3])) {
            this.retired.add(s.source);
            dirty = true;
            return false;
          }
        }
        if (surface?.visible.length && s.placement === "window") {
          // One request serves every retained owner. Use the fastest
          // visible display, without sharing the capture or input clock.
          rate = Math.max(rate ?? 0, surface.maximumFramesPerSecond ?? 60);
        }
        const layout = !surface?.visible.length ? "hidden" :
          s.placement === "display" ? "display" : JSON.stringify([surface.rect, surface.visible]);
        if (layout !== s.layout) {
          if (result && s.layout != null) changed = true;
          dirty = true;
          s.layout = layout;
          s.shown = surface && project(s, surface);
        }
        return true;
      });
      if (dirty) this.paint();
      if (!result || !this.saved.length) this.clock.reset();
      if (this.saved.length && !this.again && epoch === this.epoch)
        this.clock.schedule(result ? start : performance.now(), changed, rate);
    } finally {
      this.polling = false;
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    }
  }

  private paint() {
    const old: DisplayMark[] = [];
    const routes: DisplayMark[] = [];
    for (const { source, shown } of this.saved) {
      if (!shown || this.live.includes(source)) continue;
      if (source.drawingId && this.live.some((m) => m.window === source.window && m.drawingId === source.drawingId))
        continue;
      old.push({ ...shown, settled: true });
      routes.push(source);
    }
    for (const mark of this.live) {
      if (this.retired.has(mark)) continue;
      const s = this.saved.find((entry) => entry.source === mark);
      if (s?.layout && !s.shown) continue;
      const item = s?.shown ?? mark;
      // A completed stroke can still share a live erase slot. Geometry
      // updates must not replay it. Brush playback keeps its own clock.
      old.push(s?.projected && item.kind === "stroke" && !item.brush ? { ...item, settled: true } : item);
      if (s?.shown) s.projected = true;
      routes.push(mark);
    }
    this.routes = routes.slice(-12);
    // A neighbouring drawing moving or disappearing must not restart the
    // reading time. A fresh, identical label still gets its own lifetime.
    const visible = old.slice(-12).map((item, slot) => {
      const source = this.routes[slot];
      if (!isDesktopReply(source)) {
        if (!source.window && source !== item) origins.set(item, source);
        return item;
      }
      let replyId = this.replyIds.get(source);
      if (replyId == null) {
        replyId = ++this.nextReplyId;
        this.replyIds.set(source, replyId);
      }
      return { ...item, replyId };
    });
    this.port.draw(visible, !!this.saved.length);
  }
}
