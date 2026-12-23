import { randomUUID } from "node:crypto";
import { z } from "zod";
import { planSchema, withDesktopBrush, withVectorRadius, type Plan, type Point, type View } from "./contract.js";
import { inkSpeed, selectionSpeed, eraserWidth, penWidth } from "./canvas-brush.js";

// Coordinates here are in capture pixels. A Placement, a completed polyline
// and an ink delta have separate wire types. In particular points in an ink
// update are strings and can never be interpreted as desktop input.
export const pair = z.tuple([z.number().int().min(0).max(32768), z.number().int().min(0).max(32768)]);
const named = {
  red: "#ff383c",
  orange: "#ff8d28",
  yellow: "#ffcc00",
  green: "#34c759",
  blue: "#0088ff",
  purple: "#cb30e0",
  pink: "#ff2d55",
  teal: "#00c3d0",
  cyan: "#00c0e8",
  mint: "#00c8b3",
  indigo: "#6155f5",
  gray: "#8e8e93",
  brown: "#ac7f5e",
  black: "#000000",
  white: "#ffffff",
};
const paint = z
  .string()
  .max(32)
  .transform((v) => v.toLowerCase())
  .refine((v) => Object.hasOwn(named, v) || /^#[a-f\d]{6}(?:[a-f\d]{2})?$/u.test(v))
  .transform((v) => (Object.hasOwn(named, v) ? named[v as keyof typeof named] : v));
const style = z
  .object({
    color: paint.optional(),
    fill: paint.optional(),
    stroke: paint.optional(),
    width: z.number().finite().positive().max(1024).optional(),
    text_style: z
      .string()
      .toLowerCase()
      .pipe(
        z.enum([
          "largetitle",
          "title1",
          "title2",
          "title3",
          "headline",
          "body",
          "callout",
          "subheadline",
          "footnote",
          "caption1",
          "caption2",
        ]),
      )
      .optional(),
  })
  .strict();
const drawing = {
  drawing_id: z.string().min(1).max(256).optional(),
  style: style.optional(),
};
export const placement = z.object({ at: pair, style: style.optional() }).strict();
const radius = z.number().finite().nonnegative().max(32768);
const center = { ...drawing, center: pair, radius: radius.int().positive() };
const degrees = z.number().int().min(-360).max(360);
const points = z.array(pair).min(2).max(128);
const strokePoint = z
  .string()
  .min(3)
  .max(128)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+),[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u);
export const inkPoints = z.array(strokePoint).max(2048);
export const ink = z
  .object({
    tool: z.enum([
      "pen",
      "pen2",
      "pen3",
      "pen4",
      "pen5",
      "pen6",
      "pen7",
      "bg",
      "eraser",
      "selection",
      "text1",
    ]),
    gesture: z
      .enum(["stroke", "hold", "lift", "move", "down", "on", "off", "copy", "cut", "paste"])
      .optional(),
    color: paint.optional(),
    size: z.number().positive().max(4096).optional(),
    speed: z.number().min(1).max(10000).optional(),
    points: inkPoints,
    text: z
      .string()
      .max(16000)
      .regex(/^[^\r\n]*$/u)
      .optional(),
  })
  .strict();
export const inkCommand = ink.extend({ type: z.literal("computer.ink") });
export type Ink = z.infer<typeof ink>;
type Tool = Ink["tool"];
type StrokeStyle = { color?: string; size: number; speed: number };
export type InkStroke = StrokeStyle & {
  tool: Tool;
  points: Point[];
  text?: string;
  background?: string;
  held: boolean;
  continued: boolean;
  drawingId?: string;
};
export type InkEffect =
  | { op: "draw"; stroke: InkStroke }
  | { op: "copy" | "cut" | "paste"; at?: Point }
  | { op: "position" };
type ToolState = StrokeStyle & { position?: Point; active?: InkStroke };

// DesktopControl.InkTool and the wire enumeration put bg in different
// slots. Use the names here, never an index from the wire decoder.
function toolSize(tool: Tool): [number, number, number] {
  switch (tool) {
    case "eraser":
      return [0, 4096, eraserWidth];
    case "bg":
      return [20, 1000, 30];
    case "text1":
      return [1, 256, 18];
    case "selection":
      return [0, 0, penWidth];
    default:
      return [4, 9, penWidth];
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function checkLabel(text: string) {
  if (text.length <= 4096) return;
  let count = 0;
  for (const _ of graphemes.segment(text)) if (++count > 4096) throw Error("Label too long");
}

function inkPath(command: Ink, size: Point, previous?: Point): Point[] {
  let position = previous;
  const axis = (raw: string, i: 0 | 1) => {
    const value = Number(raw);
    if (!Number.isFinite(value) || !(size[i] > 0)) throw Error("Invalid ink coordinate");
    if (/^[+-]/u.test(raw)) {
      if (!position) throw Error("Start with an absolute point");
      // Relative movement is clamped in unit coordinates. Absolute
      // coordinates must be inside the picture, except for eraser edges.
      const fraction = position[i] / size[i] + value / size[i];
      return Math.max(0, Math.min(1 - Number.EPSILON / 2, fraction)) * size[i];
    }
    if (value > size[i] || (value === size[i] && command.tool !== "eraser")) throw Error("Invalid ink point");
    return value;
  };
  return command.points.map((p) => {
    const [x, y] = p.split(",");
    const next: Point = [axis(x, 0), axis(y, 1)];
    position = next;
    return next;
  });
}

// One instance belongs to one command stream on one immutable picture.
// A preview resolves against the last committed tool position but cannot
// advance it. Failed edits never become the origin of a subsequent stroke.
export class DesktopInkTools {
  private tools = new Map<Tool, ToolState>();
  private background?: string;
  // apply() installs a new ToolState, leaving the previous one immutable.
  fork() {
    const copy = new DesktopInkTools();
    copy.tools = new Map(this.tools);
    copy.background = this.background;
    return copy;
  }
  clear() {
    this.tools.clear();
    this.background = undefined;
  }
  apply<T>(c: Ink, size: Point, emit: (effect: InkEffect) => T, preview = false): T {
    const { tool, gesture = "stroke", text, color, speed } = c;
    const count = c.points.length;
    const [min, max, defaultSize] = toolSize(tool);
    if (c.size != null && (c.size < min || c.size > max)) throw Error("Invalid ink size");
    if (tool !== "text1" && text != null) throw Error("Only text1 accepts text");
    if (tool === "selection" && (color != null || c.size != null || speed != null))
      throw Error("Invalid selection style");
    if (tool === "eraser" && color != null) throw Error("Unexpected ink color");
    if (gesture === "on" || gesture === "off") {
      if (tool !== "bg" || count || c.size != null || speed != null || (gesture === "off" && color))
        throw Error("Invalid label background");
      const result = emit({ op: "position" });
      if (!preview) this.background = gesture === "on" ? (color ?? "system") : undefined;
      return result;
    }
    const old = this.tools.get(tool);
    const active = old?.active;
    const points = inkPath(c, size, old?.position);
    if (gesture === "copy" || gesture === "cut" || gesture === "paste") {
      if (
        tool !== "selection" ||
        count > (gesture === "paste" ? 1 : 0) ||
        Array.from(this.tools.values()).some((state) => state.active)
      )
        throw Error("Invalid selection clipboard command");
      return emit({ op: gesture, at: points[0] });
    }
    if (tool === "selection") {
      for (const [other, state] of this.tools)
        if (other !== tool && state.active) throw Error("Lift other tools before selecting");
    } else if (this.tools.get("selection")?.active) throw Error("Finish the selection first");
    if (tool === "bg") {
      if (gesture === "move") {
        if (!count || color != null || c.size != null) throw Error("Invalid background movement");
      } else if (gesture === "down") {
        if (count || !old?.position || active) throw Error("Position bg with move before down");
        points.push(old.position);
      } else if (gesture !== "lift" || count) throw Error("Invalid background marker command");
    } else if (gesture === "move" || gesture === "down") throw Error("Only bg accepts move and down");
    if (gesture === "lift") {
      if (count > 1 || color != null || speed != null || c.size != null || text != null)
        throw Error("Invalid lift");
    } else if (tool === "text1") {
      if (speed != null || count > 1 || text == null || (!count && !active))
        throw Error("Invalid text label");
    } else if (!points.length) throw Error("Missing ink points");
    if (active && (c.size != null || color != null || (tool === "text1" && count)))
      throw Error("Lift the tool before changing its style or label position");
    const next: ToolState = {
      position: points.at(-1) ?? old?.position,
      color: color ?? old?.color,
      size: c.size ?? old?.size ?? defaultSize,
      speed: speed ?? old?.speed ?? (tool === "selection" ? selectionSpeed : inkSpeed),
    };
    let effect: InkEffect = { op: "position" };
    if (active || (gesture !== "move" && gesture !== "lift")) {
      const held = gesture === "hold" || gesture === "down" || gesture === "move";
      const stroke: InkStroke = {
        tool,
        color: next.color,
        size: next.size,
        speed: next.speed,
        points: active ? active.points.concat(points) : points,
        text: tool === "text1" ? (active?.text ?? "") + (text ?? "") : undefined,
        background: tool === "text1" ? (active ? active.background : this.background) : undefined,
        held,
        continued: !!active,
        drawingId: active?.drawingId ?? (held && !preview ? randomUUID() : undefined),
      };
      if (stroke.text != null) checkLabel(stroke.text);
      if (held) next.active = stroke;
      effect = { op: "draw", stroke };
    }
    const result = emit(effect);
    if (!preview) this.tools.set(tool, next);
    return result;
  }
}
export const shapes = z.discriminatedUnion("type", [
  z
    .object({
      ...drawing,
      type: z.enum(["computer.box", "computer.rect", "computer.fill", "computer.platter", "computer.line"]),
      from: pair,
      to: pair,
      radius: radius.optional(),
    })
    .strict(),
  z.object({ ...center, type: z.literal("computer.circle") }).strict(),
  z
    .object({ ...center, type: z.literal("computer.arc"), start_degrees: degrees, end_degrees: degrees })
    .strict(),
  z.object({ ...drawing, type: z.literal("computer.polyline"), points }).strict(),
  z
    .object({
      ...drawing,
      type: z.literal("computer.label"),
      at: pair,
      text: z.string().trim().min(1).max(360),
    })
    .strict(),
]);

export function picturePoint(view: Pick<View, "imageSize" | "pictureSize" | "rect"> | undefined, [x, y]: Point): Point {
  const size = view?.pictureSize ?? view?.imageSize;
  if (!size || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= size[0] || y >= size[1])
    throw Error("Invalid picture point");
  return [(1000 * x) / size[0], (1000 * y) / size[1]];
}

function hasLength(path: Point[]) {
  return path.some(([x, y]) => x !== path[0][0] || y !== path[0][1]);
}

export function desktopDrawing(view: Pick<View, "imageSize" | "pictureSize" | "rect"> | undefined, value: unknown, tools = new DesktopInkTools()): Plan {
  if (!view) throw Error("Missing drawing surface");
  const picture = view.pictureSize ?? view.imageSize;
  const scale = Math.min(view.rect[2] / picture[0], view.rect[3] / picture[1]);
  const point = (p: Point) => picturePoint(view, p);
  const mark = (fields: object) => planSchema.parse({ steps: [{ op: "mark", ...fields }] });
  if ((value as { type?: string })?.type === "computer.ink") {
    const c = inkCommand.parse(value);
    // InkPlayback measures pen width, type size and speed against picture
    // width. DesktopDrawing uses the smaller of the two scales for vectors.
    const inkScale = view.rect[2] / picture[0];
    return tools.apply(c, view.pictureSize ?? view.imageSize, (effect) => {
      if (effect.op !== "draw") throw Error("No overlay drawing");
      const stroke = effect.stroke;
      const path = stroke.points.map(point);
      const common = { color: stroke.color, drawingId: stroke.drawingId };
      if (c.tool === "text1" && stroke.text)
        return withDesktopBrush(
          mark({ ...common, kind: "note", x: path[0][0], y: path[0][1], label: stroke.text }),
          {
            kind: "text",
            size: stroke.size * inkScale,
          },
        );
      if (!/^pen[2-7]?$/u.test(c.tool)) throw Error("Unsupported overlay tool");
      if (path.length === 1) path.push(path[0]);
      return withDesktopBrush(
        mark({ ...common, kind: "stroke", points: path, thickness: stroke.size * inkScale }),
        {
          kind: "pen",
          id: stroke.drawingId ?? randomUUID(),
          speed: stroke.speed * inkScale,
          height: view.rect[3],
        },
      );
    });
  }
  const c = shapes.parse(value);
  const common = {
    drawingId: c.drawing_id,
    color: c.style?.color,
    fill: c.style?.fill,
    stroke: c.style?.stroke,
    thickness: c.style?.width == null ? undefined : c.style.width * scale,
    textStyle: c.style?.text_style,
  };
  if (c.type === "computer.polyline") {
    if (!hasLength(c.points)) throw Error("Empty polyline");
    return withDesktopBrush(mark({ ...common, kind: "stroke", points: c.points.map(point) }), {
      kind: "polyline",
    });
  }
  if (c.type === "computer.label") {
    const [x, y] = point(c.at);
    return mark({ ...common, kind: "note", textStyle: common.textStyle ?? "body", x, y, label: c.text });
  }
  if (c.type === "computer.circle" || c.type === "computer.arc") {
    // Only the centre is a picture coordinate. The diameter is a length,
    // so a partially visible path need not have two in-bounds corners.
    const [x, y] = point(c.center);
    if (c.type === "computer.circle") return withVectorRadius(mark({ ...common, kind: "ring", x, y }), c.radius);
    const sweep = c.end_degrees - c.start_degrees;
    if (!sweep) throw Error("Empty arc");
    return withVectorRadius(mark({
      ...common,
      kind: "arc",
      x,
      y,
      angle: c.start_degrees,
      sweep: Math.max(-360, Math.min(360, sweep)),
    }), c.radius);
  }
  const [x, y] = point(c.from),
    to = point(c.to);
  if (c.type === "computer.line" ? x === to[0] && y === to[1] : x >= to[0] || y >= to[1])
    throw Error("Invalid endpoints");
  return mark({
    ...common,
    kind: c.type.slice("computer.".length),
    fill:
      c.type === "computer.fill" && !common.fill && !common.stroke
        ? (common.color ?? "#ff383c")
        : common.fill,
    x,
    y,
    to,
    radius: c.radius == null ? undefined : c.radius * scale,
  });
}
