import { z } from "zod";
import { inkCommand } from "./drawing.js";
import { canvasBatch } from "./canvas-stream.js";
import { canvasListResult, type CanvasResult, type CanvasStep, type CanvasViewGeometry } from "./canvas-protocol.js";
import type { Mark } from "./contract.js";
import {
  bounds,
  closedOutline,
  erasePath,
  placed,
  scaleAnchors,
  scaleLayers,
  selectionClearance,
  selectionTarget,
  splitSelection,
  transformPath,
  transformStroke,
  type Bounds,
  type InkMask,
  type InkSelection,
} from "./canvas-selection.js";

// Canvas coordinates are local to a 16:10 drawing surface. Never interpret
// these as screen coordinates, native tool arguments or application handles.
export type CanvasPoint = [number, number];
// Keep a full response in the subsequent editable snapshot, including the
// first layers of a composition. The page itself can hold many more strokes.
export const canvasRecordLimit = 50;
const point = z.tuple([z.number().min(0).max(1000), z.number().min(0).max(625)]);
const id = z.number().int().positive().safe();
const color = z.string().regex(/^#[a-fA-F0-9]{6}$/u);
const ink = z
  .object({
    op: z.literal("ink"),
    kind: z.enum(["path", "line", "arrow", "box", "oval", "text"]),
    points: z.array(point).min(1).max(2048),
    color: color.optional(),
    fill: color.optional(),
    text: z.string().trim().min(1).max(300).optional(),
    size: z.number().min(10).max(72).optional(),
    width: z.number().min(0.5).max(24).optional(),
    // A replacement keeps the original layer and identity.
    replace: id.optional(),
  })
  .strict()
  .refine((s) =>
    s.kind === "text"
      ? !!s.text && s.points.length === 1
      : s.kind === "path"
        ? s.points.length >= 2
        : s.points.length === 2,
  );
const paper = z.object({ op: z.literal("paper"), color }).strict();
const remove = z.object({ op: z.literal("erase"), id }).strict();
// In the compact model protocol use the same center and integer radius
// as computer.circle, or an unambiguous square. Never guess or clip.
const corners = z.tuple([point, point]);
const endpointKeys = ["x1", "y1", "x2", "y2"];
const radius = z.number().int().positive().max(312);
const modelInk = z.preprocess((input) => {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !("op" in input) ||
    typeof input.op !== "string" ||
    ("kind" in input && input.kind === "text")
  )
    return input;
  const shape: Record<string, unknown> = { ...input };
  // A geometric operation can name its own kind. Never resolve two
  // discriminants or treat a desktop command as a local canvas shape.
  if (input.op !== "ink") {
    if ("kind" in input || !["circle", "box", "oval", "line", "arrow", "path"].includes(input.op))
      return input;
    shape.kind = input.op;
    shape.op = "ink";
  }
  // A copied snapshot may repeat its ID alongside the replacement target.
  // Never infer a target from id alone, or allow a conflicting identity.
  if (shape.id === shape.replace && id.safeParse(shape.replace).success) delete shape.id;
  if (shape.kind === "rect" || shape.kind === "rectangle") shape.kind = "box";
  if (shape.kind === "ellipse") shape.kind = "oval";
  // Two explicit endpoints are lossless. Keep their order, even for
  // reversed arrows. Bounds and extra keys are still checked by ink.
  if (
    (shape.kind === "box" || shape.kind === "oval" || shape.kind === "line" || shape.kind === "arrow") &&
    !("points" in shape) &&
    endpointKeys.every((key) => key in shape)
  ) {
    shape.points = [[shape.x1, shape.y1], [shape.x2, shape.y2]];
    for (const key of endpointKeys) delete shape[key];
  }
  if ((shape.kind === "circle" || shape.kind === "oval") && !("points" in shape)) {
    const center = point.safeParse(shape.center),
      r = radius.safeParse(shape.radius);
    if (!center.success || !r.success) return input;
    const [x, y] = center.data;
    shape.points = [
      [x - r.data, y - r.data],
      [x + r.data, y + r.data],
    ];
    delete shape.center;
    delete shape.radius;
    shape.kind = "oval";
  }
  if (shape.kind === "circle" && "points" in shape) {
    const pair = corners.safeParse(shape.points);
    if (!pair.success) return input;
    const [[x, y], [u, v]] = pair.data;
    if (x === u || Math.abs(x - u) !== Math.abs(y - v)) return input;
    shape.kind = "oval";
  }
  if ("text" in shape && typeof shape.text === "string" && shape.text.length <= 300 && !shape.text.trim())
    delete shape.text;
  if (shape.fill === null) delete shape.fill;
  return shape;
}, ink);
// A model-only shorthand for the existing selection transform. It does not
// grant the renderer or the remote desktop command interface a new action.
const scale = z
  .object({
    op: z.literal("scale"),
    ids: z
      .array(id)
      .min(1)
      .max(canvasRecordLimit)
      .refine((ids) => new Set(ids).size === ids.length),
    factor: z
      .number()
      .positive()
      .refine((n) => n !== 1),
    anchor: z.enum(scaleAnchors).optional(),
  })
  .strict();
export const drawCommand = z.union([
  scale,
  modelInk,
  paper,
  remove,
  inkCommand.transform((command) => ({ op: "stroke" as const, command })),
  canvasBatch.transform((batch) => ({ op: "batch" as const, batch })),
  z.object({ op: z.literal("done"), text: z.string().trim().min(1).max(400) }).strict(),
]);
export const canvasAction = z.union([
  ink
    .safeExtend({ times: z.array(z.number().nonnegative()).max(2048).optional() })
    .refine(
      (s) =>
        !s.times ||
        (s.kind === "path" &&
          s.times.length === s.points.length &&
          s.times.every((t, i) => !i || t >= s.times![i - 1])),
    ),
  paper,
  remove,
  z.object({ op: z.literal("move"), id, from: point, to: point }).strict(),
  z.object({ op: z.enum(["copy", "cut"]), id: id.optional() }).strict(),
  z.object({ op: z.literal("select"), points: z.array(point).max(2048) }).strict(),
  z
    .object({
      op: z.literal("scrub"),
      points: z.array(point).min(1).max(2048),
      width: z.number().positive().max(4096),
    })
    .strict(),
  z
    .object({ op: z.enum(["undo", "redo", "clear", "paste", "new", "interrupt", "deleteSelection"]) })
    .strict(),
  z.object({ op: z.literal("show"), id }).strict(),
]);
export type DrawCommand = z.infer<typeof drawCommand>;
export type VectorEdit = Extract<DrawCommand, { op: "ink" | "erase" | "paper" | "scale" }>;
export type CanvasAction = z.infer<typeof canvasAction>;
export type Drawing = Omit<z.infer<typeof ink>, "replace"> & {
  id: number;
  nativeId?: string;
  cornerRadius?: number;
  masks?: InkMask[];
  speed?: number;
  times?: number[];
  marker?: boolean;
  inkLabel?: boolean;
  background?: string;
};
export type CanvasPreview = { strokes: Drawing[]; trace?: CanvasPoint[] };
type Content = { color: string; strokes: Drawing[] };
export type CanvasView = Content & {
  id: number;
  version: number;
  title: string;
  en: boolean;
  undo: boolean;
  redo: boolean;
  paste: boolean;
  selection?: CanvasPoint[];
  preview?: CanvasPreview;
  list: { id: number; title: string }[];
};
export type CanvasRequest = {
  action: "new" | "show" | "hide" | "list" | "clear" | "undo" | "redo" | "draw";
  id?: number;
  fresh?: boolean;
  reference?: { app?: string; ambiguous?: true };
};
export type CanvasPicture = { image: string; size: [number, number] };
export type PreparedDrawing = {
  run(progress: (tokens: number) => void): Promise<string>;
  discard(): void;
};
export type CanvasState = {
  count: number;
  selected?: { id: number; version: number; visible: boolean; hasArtwork: boolean; drawing: boolean };
};
export type CanvasPort = {
  state?(): CanvasState | undefined;
  prepareDrawing?(req: CanvasRequest, text: string, signal: AbortSignal): PreparedDrawing | undefined;
  prepareReference?(signal: AbortSignal): void;
  release?(): void;
  command?(step: CanvasStep, view: CanvasViewGeometry | undefined, signal: AbortSignal,
    valid?: () => boolean): Promise<CanvasResult>;
  drawNative?(mark: Mark, group: symbol, valid: () => boolean):
    Promise<"applied" | "desktop" | "stale" | "failed">;
  run(
    req: CanvasRequest,
    text: string,
    signal: AbortSignal,
    progress: (tokens: number) => void,
    picture?: CanvasPicture,
  ): Promise<string>;
};
export const canvasEnvelope = z
  .object({ version: z.number().int().nonnegative(), action: canvasAction })
  .strict();

function translate(stroke: Drawing, dx: number, dy: number): Drawing {
  const xs = stroke.points.map((p) => p[0]),
    ys = stroke.points.map((p) => p[1]);
  const x = Math.max(-Math.min(...xs), Math.min(dx, 1000 - Math.max(...xs)));
  const y = Math.max(-Math.min(...ys), Math.min(dy, 625 - Math.max(...ys)));
  const from = { x: 0, y: 0, w: 1, h: 1 };
  return transformStroke(stroke, from, { ...from, x, y });
}
const blankPaper = "#ffffff";
export class CanvasPage {
  version = 0;
  private next = 1;
  private past: Content[] = [];
  private future: Content[] = [];
  private content: Content = { color: blankPaper, strokes: [] };
  private group?: symbol;
  private selected?: { outline: CanvasPoint[]; floating?: Set<number> };
  private pending?: { owner: symbol; preview: CanvasPreview };
  constructor(
    readonly id: number,
    readonly title: string,
    readonly canvasId = String(id),
  ) {}
  get strokes() {
    return this.content.strokes;
  }
  view() {
    return {
      ...this.content,
      undo: this.past.length > 0,
      redo: this.future.length > 0,
      selection: this.selected?.outline,
      preview: this.pending?.preview,
    };
  }
  preview(owner: symbol, preview?: CanvasPreview) {
    if (preview) this.pending = { owner, preview };
    else if (this.pending?.owner === owner) this.pending = undefined;
    else return false;
    return true;
  }
  private fragments() {
    if (!this.selected) return;
    const { outline, floating } = this.selected;
    if (!floating) return splitSelection(this.strokes, outline);
    return {
      selected: this.strokes.filter((s) => floating.has(s.id)),
      remaining: this.strokes.filter((s) => !floating.has(s.id)),
    };
  }
  copySelection(cut: boolean, group?: symbol): InkSelection | undefined {
    const parts = this.fragments();
    if (!parts?.selected.length || !this.selected) return;
    const clip = { outline: this.selected.outline, strokes: parts.selected };
    if (cut) this.commit({ ...this.content, strokes: parts.remaining }, group);
    return clip;
  }
  private place(clip: InkSelection, remaining: Drawing[], target: Bounds, group?: symbol) {
    if (remaining.length + clip.strokes.length > 4096) return false;
    const source = bounds(clip.outline);
    const floating = clip.strokes.map(({ nativeId: _, ...s }) => ({
      ...transformStroke(s, source, target), id: this.next++,
    }));
    this.commit({ ...this.content, strokes: remaining.concat(floating) }, group);
    this.selected = {
      outline: transformPath(clip.outline, source, target),
      floating: new Set(floating.map((s) => s.id)),
    };
    return true;
  }
  pasteSelection(clip: InkSelection, at?: CanvasPoint, group?: symbol) {
    const box = bounds(clip.outline);
    return this.place(clip, this.strokes, at ? placed(box, at) : box, group);
  }
  private select(points: CanvasPoint[], group?: symbol) {
    if (this.selected && points.length >= 2) {
      const to = selectionTarget(this.selected.outline, points[0], points.at(-1)!);
      if (to) {
        const parts = this.fragments()!;
        return this.place(
          { outline: this.selected.outline, strokes: parts.selected },
          parts.remaining,
          to,
          group,
        );
      }
    }
    if (points.length && !closedOutline(points)) return false;
    this.selected = points.length ? { outline: points } : undefined;
    this.version++;
    return true;
  }
  // Keep user edits and each assistant turn independently undoable. Immutable
  // arrays share unchanged strokes so the history doesn't multiply path data.
  apply(action: CanvasAction | z.infer<typeof scale>, group?: symbol) {
    if (action.op === "select") return this.select(action.points, group);
    if (action.op === "deleteSelection") return !!this.copySelection(true, group);
    if (action.op === "undo" || action.op === "redo") {
      const item = (action.op === "undo" ? this.past : this.future).pop();
      if (!item) return false;
      (action.op === "undo" ? this.future : this.past).push(this.content);
      this.content = item;
      this.selected = undefined;
      this.pending = undefined;
      this.group = undefined;
      this.version++;
      return true;
    }
    const { strokes, color } = this.content;
    if (action.op === "scale") {
      if (strokes.length > canvasRecordLimit || strokes.some((s) => s.masks?.length)) return false;
      const changed = scaleLayers(strokes, action.ids, action.factor, action.anchor);
      return !!changed && this.commit({ color, strokes: changed }, group);
    }
    let next: Content;
    if (action.op === "ink") {
      const { replace, ...body } = action;
      if (replace !== undefined) {
        if (!strokes.some((s) => s.id === replace)) return false;
        next = { color, strokes: strokes.map((s) => (s.id === replace ? { ...body, id: replace } : s)) };
      } else {
        if (strokes.length >= 4096) return false;
        next = { color, strokes: [...strokes, { ...body, id: this.next++ }] };
      }
    } else if (action.op === "erase") {
      const filtered = strokes.filter((s) => s.id !== action.id);
      if (filtered.length === strokes.length) return false;
      next = { color, strokes: filtered };
    } else if (action.op === "move") {
      if (!strokes.some((s) => s.id === action.id)) return false;
      next = {
        color,
        strokes: strokes.map((s) =>
          s.id === action.id ? translate(s, action.to[0] - action.from[0], action.to[1] - action.from[1]) : s,
        ),
      };
    } else if (action.op === "scrub") {
      const erased = erasePath(strokes, action.points, action.width);
      if (erased.every((s, i) => s === strokes[i])) return true;
      next = { color, strokes: erased };
    } else if (action.op === "paper") next = { color: action.color, strokes };
    else if (action.op === "clear") next = { color: blankPaper, strokes: [] };
    else return false;
    return this.commit(next, group);
  }
  private commit(next: Content, group?: symbol) {
    if (!group || this.group !== group) {
      this.past.push(this.content);
      if (this.past.length > 40) this.past.shift();
    }
    this.group = group;
    this.future = [];
    this.selected = undefined;
    if (this.pending?.owner !== group) this.pending = undefined;
    this.content = next;
    this.version++;
    return true;
  }
  // A corrected reply describes the original snapshot, not a continuation
  // of the partially accepted turn. Validate every replacement off-page.
  stageCorrection(group: symbol) {
    const start = this.content;
    return (edits: VectorEdit[], version: number) => {
      if (this.group !== group || this.version !== version || !edits.length) return false;
      const draft = new CanvasPage(this.id, this.title, this.canvasId);
      draft.content = start;
      draft.next = this.next;
      for (const edit of edits) if (!draft.apply(edit, group)) return false;
      this.next = draft.next;
      return this.commit(draft.content, group);
    };
  }
  snapshot() {
    const editable = this.strokes.filter((s) => !s.masks?.length);
    const complete = editable.length === this.strokes.length && editable.length <= canvasRecordLimit;
    return {
      title: this.title,
      background: this.content.color,
      ...(complete && editable.length ? { clearanceById: selectionClearance(editable) } : {}),
      ...(editable.length > canvasRecordLimit ? { earlierObjectsOmitted: true } : {}),
      ...(this.selected ? { selectionBounds: bounds(this.selected.outline) } : {}),
      strokes: editable
        // A removed region can contain private text. Never send the
        // underlying, unclipped vector as if it were still visible.
        .slice(-canvasRecordLimit)
        .map(({ times: _, inkLabel: _inkLabel, nativeId: _nativeId, cornerRadius: _radius, points, ...s }) => {
          // Keep exact circles in the same representation on later turns.
          // The editor still stores and renders the original two corners.
          if (s.kind === "oval") {
            const [[x, y], [u, v]] = points;
            const r = Math.abs(x - u) / 2;
            if (Math.abs(y - v) === 2 * r && radius.safeParse(r).success)
              return { ...s, kind: "circle" as const, center: [(x + u) / 2, (y + v) / 2], radius: r };
          }
          return {
            ...s,
            points:
              points.length > 12
                ? points.filter((_, i) => i % Math.ceil(points.length / 10) === 0 || i === points.length - 1)
                : points,
          };
        }),
    };
  }
}
export class CanvasBook {
  private next = 1;
  private selectionVersion = 0;
  private pages = new Map<number, CanvasPage>();
  private clipboard?: Drawing | InkSelection;
  selected?: CanvasPage;
  constructor(private en: boolean) {}
  get count() {
    return this.pages.size;
  }
  get selectionRevision() {
    return this.selectionVersion;
  }
  find(canvasId: string) {
    return Array.from(this.pages.values()).find((page) => page.canvasId.normalize() === canvasId.normalize());
  }
  list(isOpen: (page: CanvasPage) => boolean) {
    return canvasListResult(
      Array.from(this.pages.values(), (page) => ({
        canvasId: page.canvasId,
        open: isOpen(page),
      })),
    );
  }
  private nextNumber() {
    let id = this.next;
    while (this.find(String(id))) id++;
    return id;
  }
  private title(id: number) {
    return (this.en ? "Canvas " : "画布 ") + id;
  }
  // Predict a blank sheet without allocating a page, reserving a number,
  // selecting a tab or revealing the contents of an unrelated canvas.
  drawingSource(req: CanvasRequest) {
    if (req.action !== "draw" || req.reference) return;
    const selected = this.selected, selection = this.selectionVersion;
    const create = req.fresh || (!selected && req.id == null);
    const target = create ? undefined : req.id == null ? selected : this.pages.get(req.id);
    if (create ? this.pages.size >= 12 : !target) return;
    const version = target?.version, selectedVersion = selected?.version;
    const snapshot: ReturnType<CanvasPage["snapshot"]> = target?.snapshot() ??
      { title: this.title(this.nextNumber()), background: blankPaper, strokes: [] };
    return {
      snapshot,
      current: () => this.selectionVersion === selection && this.selected === selected &&
        selected?.version === selectedVersion && target?.version === version,
    };
  }
  create(canvasId?: string, title?: string) {
    if (this.pages.size >= 12 || (canvasId !== undefined && this.find(canvasId))) return;
    const id = canvasId === undefined ? this.nextNumber() : this.next;
    this.next = id + 1;
    const page = new CanvasPage(id, title ?? canvasId ?? this.title(id), canvasId);
    this.pages.set(id, page);
    this.selectionVersion++;
    return (this.selected = page);
  }
  discardUnopened(page: CanvasPage, previous?: CanvasPage) {
    if (this.pages.get(page.id) !== page || page.version) return;
    this.pages.delete(page.id);
    this.selectionVersion++;
    if (this.selected === page) this.selected = previous && this.pages.get(previous.id);
  }
  select(id: number) {
    const page = this.pages.get(id);
    if (page && page !== this.selected) {
      this.selectionVersion++;
      this.selected = page;
    }
    return page;
  }
  view(page: CanvasPage): CanvasView {
    return {
      ...page.view(),
      id: page.id,
      version: page.version,
      title: page.title,
      en: this.en,
      paste: !!this.clipboard,
      list: Array.from(this.pages.values(), (p) => ({ id: p.id, title: p.title })),
    };
  }
  edit(page: CanvasPage, action: CanvasAction) {
    if (this.pages.get(page.id) !== page) return false;
    if (action.op === "cut" || action.op === "copy") {
      if (action.id == null) {
        const clip = page.copySelection(action.op === "cut");
        if (!clip) return false;
        this.clipboard = clip;
        return true;
      }
      const copy = page.strokes.find((s) => s.id === action.id);
      if (!copy) return false;
      this.clipboard = copy;
      return action.op === "copy" || page.apply({ op: "erase", id: copy.id });
    }
    if (action.op === "paste") {
      if (!this.clipboard) return false;
      if ("outline" in this.clipboard) return page.pasteSelection(this.clipboard);
      const { id: _, nativeId: _nativeId, ...body } = translate(this.clipboard, 14, 14);
      return page.apply(body);
    }
    return page.apply(action);
  }
  clear() {
    this.selectionVersion++;
    this.pages.clear();
    this.selected = undefined;
    this.clipboard = undefined;
  }
}
