import { z } from "zod";
import { taskStep } from "./tasks.js";
import { canvasListStep, canvasOpenStep } from "./canvas-protocol.js";
import type { SideDivePreferences, SideDiveSpeed } from "@memmy/desktop-interface";

export const defaults: SideDivePreferences = {
  shortcut: "Alt+Space",
  speed: "fast",
  instructions: "",
  position: "center",
  connection: "chat",
  thinkingEnabled: false,
};
export const settingsPatch = z
  .object({
    shortcut: z.string().max(64).refine(isShortcut),
    speed: z.enum(["deliberate", "balanced", "fast"]),
    realtimeAudio: z.boolean(),
    cloudMicSensitivity: z.enum(["sensitive", "standard", "noise_resistant"]),
    instructions: z.string().trim().max(2000),
    position: z.enum(["left", "center", "right"]),
    thinkingEnabled: z.boolean(),
  })
  .partial()
  .strict();

export function isShortcut(value: string): boolean {
  if (value === "") return true;
  const parts = value.split("+");
  const key = parts.pop()!;
  return (
    parts.length > 0 &&
    parts.some((p) => p !== "Shift") &&
    parts.length === new Set(parts).size &&
    parts.every((p) => ["Command", "Control", "Alt", "Shift"].includes(p)) &&
    /^(?:[A-Z0-9]|Space|F(?:[1-9]|1[0-9]|20))$/.test(key) &&
    !(parts.length === 1 && parts[0] === "Command" && /^[QHWXCVZDA]$/.test(key))
  );
}

export type Box = [number, number, number, number];
export type Point = [number, number];
export type Mark = {
  kind:
    | "point"
    | "ring"
    | "arrow"
    | "box"
    | "note"
    | "stroke"
    | "cursor"
    | "line"
    | "arc"
    | "fill"
    | "rect"
    | "platter";
  color?: string;
  thickness?: number;
  fill?: string;
  stroke?: string;
  radius?: number;
  textStyle?: string;
  drawingId?: string;
  angle?: number;
  sweep?: number;
  rect: Box;
  label: string;
  clip?: Box[];
  points?: Point[];
  pauses?: number[];
  speed: SideDiveSpeed;
  brush?:
    | { kind: "polyline" }
    | { kind: "pen"; id: string; speed: number; height: number }
    | { kind: "text"; size: number };
  motion?: { origin: Point; duration: number };
  ripples?: { point: Point; at: number }[];
  contact?: { start: number; release?: number };
  window: number;
};
export type Activity = "ready" | "thinking" | "looking" | "acting" | "paused" | "waiting" | "done" | "error";
export type PanelState = {
  phase: Activity;
  // Status and controls only. Answers and clarification questions belong to the overlay.
  caption: string;
  previewReply?: true;
  reply?: { text: string; stream?: number; pending?: true; anchor?: Point; display?: number; voiceTurn?: number; source?: "progress" | "desktop"; drawing?: number };
  memoryStatus?: string;
  networkUnstable?: boolean;
  target?: string;
  // Capture starts before a native peer can accept microphone audio.
  listening: boolean;
  connecting?: true;
  reconnecting?: true;
  heard?: string;
  partial: string;
  repeatSpeech?: true;
  busy: boolean;
  reviewId?: number;
  controlPermissionId?: number;
  hasMarks: boolean;
  usage: number;
  en: boolean;
  canResume: boolean;
};
export type LauncherState = Omit<PanelState, "reply" | "previewReply"> & { stopShortcut?: boolean };
export type Frame = import("./input-boundary.js").InputBoundary & {
  window: number;
  pid: number;
  rect: Box;
  generation?: number;
  revision?: number;
  capturedAt?: number;
  // The presentation clock, display clock, and capture ID have different origins.
  displayTime?: number;
  captureTime?: number;
  retiredCaptureTime?: number;
  inspection?: true;
  inspectionSize?: Point;
  pictureSize?: Point;
  time: number;
  jpeg?: string;
};
export type Control = {
  title: string;
  role: string;
  disabled: boolean;
  press: boolean;
  toggleState?: number;
  menu?: string;
  shortcut?: string;
  marked?: boolean;
};
export type View = {
  app: string;
  window: number;
  pid: number;
  observation: string;
  // Opaque worker-local editor identity, independent of model-facing indices.
  liveEditor?: { token: string; start: number };
  // A missing AXEdited value is not proof of a clean document.
  liveDocumentEdited?: boolean;
  // A nonempty or malformed selection may be replaced by paste. No selection text is needed.
  unsafePasteSelection?: true;
  // Observation-bound AX evidence only. Never a target or permission to send input.
  // Document and active sheet IDs, private to launcher key handoff.
  liveSheet?: readonly number[];
  saveNameIndex?: string;
  liveFocus?: { app: string; pid: number; targetWindowID: number; observationID: string; index: string; role: string };
  rect: Box;
  elements: Record<string, Box>;
  controls?: Record<string, Control>;
  scrollBars?: Record<string, { vertical: boolean; value: number; thumb?: Box }>;
  visibleText?: { index: string; start: number; end: number; excerpt: string };
  text: string;
  image?: string;
  // The native tool dispatches in observation pixels. ScreenCaptureKit
  // may supply the model with a picture at a different backing scale.
  imageSize: [number, number];
  pictureSize?: Point;
  // True only when the attached pixels actually came from this stream
  // sample. A native snapshot can share its geometry without its clock.
  videoPicture?: true;
  receipt?: Receipt;
  frame?: Frame;
};
export type Receipt = {
  dispatch: "sent" | "not_sent" | "uncertain" | "unreported";
  text_effect?: string;
  no_replay?: boolean;
};
export type Outcome = {
  view?: View;
  // Private host uptime, in microseconds. A dispatch is not an app observation.
  liveDispatchTime?: {
    startUs: number;
    issuedUs: number;
    source: "event_post" | "ax_request" | "native_start";
  };
  // A delivery receipt is distinct from a subsequent complete observation.
  liveButton?: string;
  liveSelection?: import("./file-choice.js").SelectedFile;
  // Native-only witness, never attached to the command receipt or model.
  liveClipboardGeneration?: number;
  // Private proof that this exact observed editor was changed and reread.
  liveWritten?: true;
  text: string;
  receipt?: Receipt;
  error?: boolean;
  denied?: boolean;
  yielded?: boolean;
};
const percent = z.number().finite().min(0).max(1000);
const point = z.tuple([percent, percent]);
const at = {
  index: z
    .union([z.number().int().min(0).max(99999), z.string().regex(/^\d{1,5}$/)])
    .transform(String)
    .optional(),
  x: percent.optional(),
  y: percent.optional(),
};
const label = z.string().max(360).optional();
const paint = z.string().regex(/^#[a-fA-F0-9]{6}(?:[a-fA-F0-9]{2})?$/);
const angle = z.number().finite().min(-360).max(360);
// The Mac command decoder rounds both clocks up to an unsigned 64-bit
// nanosecond count. sleep uses milliseconds, wait uses monotonic seconds.
const clockValue = (scale: number) =>
  z.number().finite().nonnegative().refine((n) => Math.ceil(n * scale) < 2 ** 64);
// A model cannot choose an executable, IPC method, observation ID or permission.
// A review points at absolute picture pixels. Input and drawing coordinates
// in the Memmy tool adapter use thousandths of the approved window.
const pictureCoordinate = z.number().int().min(0).max(32768);
// DesktopControl knows many macOS bindings. The SideDive wire decoder
// exposes only these three names, even with symbolic shortcuts enabled.
export const systemShortcut = z.enum(["spotlight", "space_left", "space_right"]);
const pointerOptions = {
  button: z.enum(["left", "right", "middle"]).optional(),
  modifiers: z.array(z.enum(["shift", "command", "option", "control"])).max(4).optional(),
};
const step = z.discriminatedUnion("op", [
  taskStep,
  canvasOpenStep,
  canvasListStep,
  z.object({ op: z.literal("apps") }).strict(),
  z.object({ op: z.literal("hotkey"), name: systemShortcut }).strict(),
  z
    .object({
      op: z.literal("confirm"),
      at: z.tuple([pictureCoordinate, pictureCoordinate]),
      ms: z.number().finite().positive().max(10000),
      action: z
        .string()
        .trim()
        .min(1)
        .refine((value) => Array.from(value).length <= 32 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)),
    })
    .strict(),
  z.object({ op: z.literal("cancelConfirmation") }).strict(),
  z
    .object({
      op: z.literal("observe"),
      app: z.string().trim().min(1).max(256).optional(),
      image: z.boolean().optional(),
      onChange: z.literal(true).optional(),
      window: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ op: z.literal("point"), ...at, label, angle: angle.optional() }).strict(),
  z
    .object({
      op: z.literal("mark"),
      ...at,
      kind: z.enum(["ring", "arrow", "box", "note", "stroke", "fill", "arc", "line", "rect", "platter"]),
      color: paint.optional(),
      fill: paint.optional(),
      stroke: paint.optional(),
      thickness: z.number().finite().positive().max(1024).optional(),
      radius: z.number().nonnegative().max(32768).optional(),
      drawingId: z.string().min(1).max(256).optional(),
      textStyle: z
        .enum([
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
        ])
        .optional(),
      angle: angle.optional(),
      sweep: angle.optional(),
      to: point.optional(),
      points: z.array(point).min(2).max(2048).optional(),
      label,
    })
    .strict(),
  z.object({ op: z.literal("clear") }).strict(),
  z
    .object({
      op: z.literal("click"),
      ...at,
      count: z.number().int().min(1).max(3).optional(),
      ...pointerOptions,
      hold: z.number().int().min(0).max(2000).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("type"),
      index: at.index,
      text: z.string().max(16000),
      method: z.enum(["auto", "keyboard", "paste"]).optional(),
    })
    .strict(),
  z.object({ op: z.literal("set"), index: at.index, value: z.string().max(16000) }).strict(),
  z
    .object({
      op: z.literal("key"),
      key: z.string().trim().min(1).max(80),
      hold: z.number().int().min(0).max(2000).optional(),
    })
    .strict(),
  z.object({
    op: z.literal("drag"), from: point, to: point,
    via: z.array(point).min(1).max(128).optional(),
    // At the origin, each intermediate point, and the destination, in order.
    pauses: z.array(z.number().int().min(0).max(2000)).min(2).max(130).optional(),
    ...pointerOptions,
  }).strict(),
  z
    .object({
      op: z.literal("scroll"),
      ...at,
      direction: z.enum(["up", "down", "left", "right", "pixels"]),
      modifiers: pointerOptions.modifiers
        .unwrap()
        .min(1)
        .refine((names) => new Set(names).size === names.length, "Duplicate scroll modifier")
        .optional(),
      dx: z.number().int().min(-2147483648).max(2147483647).optional(),
      dy: z.number().int().min(-2147483648).max(2147483647).optional(),
      pages: z.number().min(0.1).max(6).optional(),
    })
    .strict(),
  z.object({ op: z.literal("secondary"), index: at.index, action: z.string().min(1).max(128) }).strict(),
  z
    .object({
      op: z.literal("wait"),
      ms: clockValue(1e6).optional(),
      until: clockValue(1e9).optional(),
    })
    .strict(),
  z.object({ op: z.literal("ask"), text: z.string().min(1).max(1000) }).strict(),
  z.object({ op: z.literal("done"), text: z.string().min(1).max(2000) }).strict(),
]);
export const planSchema = z
  .object({
    status: z.string().max(100).optional(),
    remember: z.string().max(4000).optional(),
    // Non-executable notes on a normal command. No application, selector,
    // approval, task state transition or completed-action ID is accepted.
    progress: z.object({
      remaining: z.array(z.string().trim().min(1).max(160)).max(12),
      observed: z.string().trim().min(1).max(240).optional(),
      expect: z.string().trim().min(1).max(160).optional(),
    }).strict().optional(),
    steps: z.array(step).min(1).max(8),
  })
  .strict()
  .superRefine((plan, ctx) => {
    let mutation = false;
    plan.steps.forEach((s, i) => {
      if (
        ["observe", "wait", "apps", "done", "ask", "confirm", "cancelConfirmation", "task", "canvas", "canvasList"].includes(s.op) &&
        i !== plan.steps.length - 1
      )
        ctx.addIssue({ code: "custom", message: "End a plan at an observation, question or reply." });
      if (mutation) ctx.addIssue({ code: "custom", message: "Verify a write before continuing." });
      if (isInput(s)) mutation = true;
      if (("x" in s || "y" in s) && (s.x == null || s.y == null || ("index" in s && s.index !== undefined)))
        ctx.addIssue({ code: "custom", message: "Use either an index or both coordinates." });
      if (s.op === "drag" && [...(s.via ?? []), s.to].every(([x,y]) => x === s.from[0] && y === s.from[1]))
        ctx.addIssue({ code: "custom", message: "A drag requires a change in position." });
      if (s.op === "drag" && s.pauses) {
        const total = s.pauses.reduce((a, b) => a + b, 0);
        if (s.pauses.length !== (s.via?.length ?? 0) + 2 || total < 1 || total > 2000)
          ctx.addIssue({ code: "custom", message: "Drag pauses must match the path and total at most two seconds." });
      }
      if (s.op === "observe" && s.onChange && (s.app || s.window != null))
        ctx.addIssue({ code: "custom", message: "An update belongs to the current observation." });
      if (s.op === "wait" && (s.ms == null) === (s.until == null))
        ctx.addIssue({ code: "custom", message: "Use a delay or a monotonic timestamp." });
      if (
        s.op === "scroll" &&
        (s.direction === "pixels"
          ? s.dx == null || s.dy == null || !(s.dx || s.dy) || s.pages != null || s.x == null
          : s.dx != null || s.dy != null || s.modifiers != null)
      )
        ctx.addIssue({ code: "custom", message: "Pixel scrolling requires a window point and two integer axes." });
      if (s.op === "click" && (s.count ?? 1) > 1 && (s.hold || s.modifiers?.length))
        ctx.addIssue({ code: "custom", message: "A modified click must be single." });
      if (
        s.op === "mark" &&
        ((s.kind === "note" && !s.label?.trim()) ||
          (["line", "rect", "platter"].includes(s.kind) && (!s.to || s.x == null)) ||
          (s.points && s.kind !== "stroke") ||
          (s.to && s.x == null) ||
          (s.sweep != null && s.kind !== "arc"))
      )
        ctx.addIssue({ code: "custom", message: "Invalid annotation geometry." });
      if (s.op === "mark" && s.kind === "stroke" && !s.points)
        ctx.addIssue({ code: "custom", message: "A stroke needs points." });
      if (
        (s.op === "click" || s.op === "point" || (s.op === "mark" && s.kind !== "stroke")) &&
        !s.index &&
        s.x == null
      )
        ctx.addIssue({ code: "custom", message: "A target is required." });
      if ((s.op === "set" || s.op === "secondary") && !s.index)
        ctx.addIssue({ code: "custom", message: "Index required." });
    });
  });
export type Plan = z.infer<typeof planSchema>;
// Only an already validated desktop drawing carries this presentation data.
// A JSON plan cannot supply the symbol or any of its fields.
const brush = Symbol("desktop stroke");
const vectorRadius = Symbol("desktop radius in picture pixels");
// A validated computer.inspect event refers only to the picture in its turn.
// Ordinary observations can still request pixels when none were supplied.
export const inspectionRequest = Symbol("inspect current picture");
export type Step = z.infer<typeof step> & {
  [brush]?: Mark["brush"];
  [vectorRadius]?: number;
  [inspectionRequest]?: true;
};
export function withVectorRadius(plan: Plan, radius: number): Plan {
  Object.defineProperty(plan.steps[0], vectorRadius, { value: radius });
  return plan;
}
export function withDesktopBrush(plan: Plan, value: NonNullable<Mark["brush"]>): Plan {
  Object.defineProperty(plan.steps[0], brush, { value });
  return plan;
}
export function isInput(s: { op: string }): boolean {
  return ["click", "type", "set", "key", "hotkey", "drag", "scroll", "secondary"].includes(s.op);
}

export function toPixel(point: Point, size: Point): Point {
  return point.map((v, i) => Math.min(size[i] - 1, Math.round((v * size[i]) / 1000))) as Point;
}

export function nativeArgs(step: Step, v: View): { name: string; args: Record<string, unknown> } {
  const common = { app: v.app, window_id: v.window, observation_id: v.observation };
  const target = () => {
    if ("index" in step && step.index != null) return { element_index: step.index };
    if ("x" in step && step.x != null && step.y != null) {
      if (!v.image || !v.imageSize.every((n) => n > 0)) throw new Error("no-pixels");
      const [x, y] = toPixel([step.x, step.y], v.imageSize);
      return { x, y };
    }
    return {};
  };
  switch (step.op) {
    case "click":
      return {
        name: "click",
        args: {
          ...common,
          ...target(),
          click_count: step.count ?? 1,
          mouse_button: step.button ?? "left",
          ...(step.modifiers ? { modifiers: step.modifiers } : {}),
          ...(step.hold ? { duration_ms: step.hold } : {}),
        },
      };
    case "hotkey":
      return { name: "press_key", args: { ...common, key: "system_shortcut", system_shortcut: step.name } };
    case "key":
      return {
        name: "press_key",
        args: { ...common, key: step.key, ...(step.hold ? { duration_ms: step.hold } : {}) },
      };
    case "type":
      return {
        name: "type_text",
        args: {
          ...common,
          ...target(),
          text: step.text,
          ...(step.method === "paste" ? { paste: true } : {}),
        },
      };
    case "set":
      return { name: "set_value", args: { ...common, ...target(), value: step.value } };
    case "secondary":
      return { name: "perform_secondary_action", args: { ...common, ...target(), action: step.action } };
    case "scroll":
      return {
        name: "scroll",
        args: {
          ...common,
          ...target(),
          direction: step.direction,
          ...(step.direction === "pixels" ? { dy: step.dy, dx: step.dx } : { pages: step.pages ?? 1 }),
          ...(step.modifiers ? { modifiers: step.modifiers } : {}),
        },
      };
    case "drag": {
      if (!v.image || !v.imageSize.every((n) => n > 0)) throw new Error("no-pixels");
      const [from_x, from_y] = toPixel(step.from, v.imageSize),
        [to_x, to_y] = toPixel(step.to, v.imageSize);
      return {
        name: "drag",
        args: {
          ...common, from_x, from_y, to_x, to_y,
          ...(step.via ? { via: step.via.map((p) => toPixel(p, v.imageSize)) } : {}),
          ...(step.button ? { mouse_button: step.button } : {}),
          ...(step.modifiers ? { modifiers: step.modifiers } : {}),
        },
      };
    }
    default:
      throw Error("unsupported-operation");
  }
}

export function sameWindow(a: Frame | undefined, b: Frame | undefined): boolean {
  return (
    !!a && !!b && a.pid === b.pid && a.window === b.window && a.rect.every((v, i) => Math.abs(v - b.rect[i]) < 1)
  );
}
export function sameFrame(a: Frame | undefined, b: Frame | undefined): boolean {
  return (
    !!a &&
    !!b &&
    sameWindow(a, b) &&
    a.generation === b.generation &&
    a.revision != null &&
    b.revision === a.revision &&
    (a.captureTime == null || (b.captureTime != null && b.captureTime >= a.captureTime && (b.retiredCaptureTime ?? 0) < a.captureTime)) &&
    b.time >= a.time &&
    a.capturedAt != null &&
    b.capturedAt != null &&
    b.capturedAt >= a.capturedAt
  );
}
export function marker(step: Step, v: Pick<View, "rect" | "imageSize" | "pictureSize" | "window" | "elements">, speed: SideDiveSpeed): Mark | undefined {
  const [left, top, w, h] = v.rect;
  const position = ([x, y]: Point): Point => [left + (w * x) / 1000, top + (h * y) / 1000];
  const index = "index" in step ? step.index : undefined;
  const frame = index && Object.hasOwn(v.elements, index) ? v.elements[index] : null;
  const at =
    "x" in step && step.x != null && step.y != null
      ? position([step.x, step.y])
      : step.op === "drag"
        ? position(step.to)
        : step.op === "mark" && step.points
          ? position(step.points[0])
          : null;
  const kind = step.op === "point" ? "point" : step.op === "mark" ? step.kind : "cursor";
  const label = "label" in step ? (step.label ?? "") : "";
  let rect: Box;
  let clip: Box[] | undefined;
  let points: Point[] | undefined;
  const vector = step[vectorRadius];
  if (frame) rect = [left + frame[0], top + frame[1], frame[2], frame[3]];
  else if (at) rect = [at[0] - 12, at[1] - 12, 24, 24];
  else return;
  if (step.op === "mark" && step.to && at) {
    const [x, y] = position(step.to);
    rect = [Math.min(at[0], x), Math.min(at[1], y), Math.abs(at[0] - x), Math.abs(at[1] - y)];
    points = [at, [x, y]];
  } else if (step.op === "mark" && (vector != null || (step.kind === "ring" && step.radius != null))) {
    const radius = vector ?? step.radius;
    const [pw, ph] = v.pictureSize ?? v.imageSize;
    if (radius == null || !Number.isInteger(radius) || radius <= 0 || !(pw > 0 && ph > 0)) return;
    const cx = rect[0] + rect[2] / 2;
    const cy = rect[1] + rect[3] / 2;
    const rx = (radius * w) / pw;
    const ry = (radius * h) / ph;
    if (cx - rx < left || cy - ry < top || cx + rx >= left + w || cy + ry >= top + h) {
      // A desktop vector is anchored by its validated centre. Keep the
      // original ellipse and mask only the part outside its target window.
      // Compact marks, control anchors and input points retain their bounds.
      if (vector == null || !at || cx < left || cy < top || cx >= left + w || cy >= top + h) return;
      clip = [[left, top, w, h]];
    }
    rect = [cx - rx, cy - ry, 2 * rx, 2 * ry];
    points = [
      [cx - rx, cy - ry],
      [cx + rx, cy + ry],
    ];
  }
  if (step.op === "drag") {
    // The helper receives integer screenshot pixels. Use the identical
    // anchors for its visible path, including the last pixel of a screen.
    const [pw, ph] = v.imageSize;
    points = [step.from, ...(step.via ?? []), step.to].map((point): Point => {
      if (!(pw > 0 && ph > 0)) return position(point);
      const [x, y] = toPixel(point, v.imageSize);
      return [left + (w * x) / pw, top + (h * y) / ph];
    });
    const [x, y] = points.at(-1)!;
    rect = [x - 12, y - 12, 24, 24];
  }
  if (step.op === "mark" && step.points) points = step.points.map(position);
  if (rect[0] + rect[2] < left || rect[1] + rect[3] < top || rect[0] > left + w || rect[1] > top + h) return;
  const options =
    step.op === "mark"
      ? {
          angle: step.angle,
          sweep: step.sweep,
          color: step.color,
          thickness: step.thickness,
          fill: step.fill,
          stroke: step.stroke,
          radius: step.radius,
          textStyle: step.textStyle,
          drawingId: step.drawingId,
          ...(step[brush] && { brush: step[brush] }),
        }
      : step.op === "point"
        ? { angle: step.angle }
        : {};
  return { kind, rect, label, speed, window: v.window, ...options, ...(clip && { clip }), ...(points && { points }),
    ...(step.op === "drag" && step.pauses && { pauses: step.pauses }) };
}
