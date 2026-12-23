import { z } from "zod";
import { parseTaskCommand } from "./tasks.js";
import { parseCanvasCommand } from "./canvas-protocol.js";
import { HeldGesture, type Released } from "./held.js";
import { ink, inkPoints, placement, pair, picturePoint, desktopDrawing, DesktopInkTools } from "./drawing.js";
import { inspectionRequest, systemShortcut, planSchema, type Plan, type View, type Point } from "./contract.js";

// These are wire names, including the computer. namespace. They differ
// from Swift case names. No packet can name a native executable or supply
// a Memmy observation ID.
const identifier = z.string().min(1).max(256);
const ticks = z.number().int().safe().positive();
const signedPixel = z.number().int().min(-2147483648).max(2147483647);
const pixel = z.number().int().min(0).max(32768);
const axis = z.union([
  z.object({ absolute: pixel }).strict(),
  z.object({ relative: z.number().int().min(-32768).max(32768) }).strict(),
]);
const start = z.object({ command_id: identifier, input_video_capture_ntp_ms: ticks.optional() });
const update = z.discriminatedUnion("op", [
  start
    .extend({
      op: z.literal("begin"),
      command_type: identifier.optional(),
      preview: z.union([placement, ink]).optional(),
    })
    .strict(),
  start
    .extend({
      op: z.literal("delta"),
      command_type: identifier.optional(),
      field: z.enum(["text", "points"]),
      append: z.union([z.string().max(16000), inkPoints]),
    })
    .strict(),
  start.extend({ op: z.literal("cancelled") }).strict(),
  start
    .extend({
      op: z.literal("ready"),
      command_type: identifier.optional(),
      command: z.record(z.string(), z.unknown()),
    })
    .strict(),
]);
export type AppUpdate = z.infer<typeof update>;
type ReadyUpdate = Extract<AppUpdate, { op: "ready" }>;
const batch = z
  .object({
    type: z.literal("computer.commands"),
    batch_seq: z.number().int().safe().nonnegative(),
    updates: z.array(update).max(128),
  })
  .strict();

export const computerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("computer.confirm"), ms: z.number(), at: pair, action: z.string() }).strict(),
  z.object({ type: z.literal("computer.confirm.cancel") }).strict(),
  z.object({ type: z.enum(["computer.clear", "computer.annotations.clear"]) }).strict(),
  z.object({ type: z.literal("computer.inspect") }).strict(),
  z
    .object({
      type: z.literal("computer.press"),
      key: identifier.optional(),
      character: z
        .string()
        .refine((c) => Array.from(c).length === 1 && !/[\p{Cc}\p{Cs}]/u.test(c))
        .optional(),
    })
    .strict(),
  z.object({ type: z.literal("computer.scroll"), dy: signedPixel, dx: signedPixel }).strict(),
  z.object({ type: z.literal("computer.hotkey"), name: systemShortcut }).strict(),
  z.object({ type: z.literal("computer.wait"), timestamp: z.number().finite().nonnegative() }).strict(),
  z.object({ type: z.literal("computer.text"), text: z.string().min(1).max(16000) }).strict(),
  z.object({ type: z.literal("computer.sleep"), ms: z.number().finite().nonnegative() }).strict(),
  z.object({ type: z.literal("computer.click"), button: z.enum(["left", "right", "middle"]) }).strict(),
  z.object({ type: z.literal("computer.move"), x: axis, y: axis }).strict(),
  z.object({ type: z.literal("computer.angle"), degrees: z.number().min(-360).max(360) }).strict(),
]);

type Entry = { type?: string; text: string; points: string[]; at?: number };
// The model sees pixels of the selected window only. A pointer on another
// screen or outside this window has no usable coordinates here.
export function pointerPixels(view: View | undefined, point: Point | undefined): Point | undefined {
  if (!view || !point || !view.image) return;
  const [left, top, w, h] = view.rect;
  const [x, y] = [point[0] - left, point[1] - top];
  if (!(x >= 0 && y >= 0 && x < w && y < h)) return;
  const [width, height] = view.pictureSize ?? view.imageSize;
  if (!(width > 0 && height > 0)) return;
  return [Math.floor((x * width) / w), Math.floor((y * height) / h)];
}

export type Ready = Released & { id: string; batch: number; capturedAt?: number };
export type Withdraw = (ids: ReadonlySet<string>) => void;
const stop = z.object({ type: z.enum(["computer.stop", "computer.hangup"]) }).strict();

// A new decoder belongs to one inbound stream and its immutable picture.
// No terminal ID, uncommitted text or cursor is reused after a new turn.
export class AppEventQueue {
  private nextBatch: number;
  private terminalCommands = new Map<string, "ready" | "cancelled">();
  private cursorID?: string;
  private dependents = new Map<string, string[]>();
  private link(source?: string, child?: string) {
    if (!source || !child || source === child) return;
    const ids = this.dependents.get(source) ?? [];
    ids.push(child);
    this.dependents.set(source, ids);
  }
  private cursorFor(id?: string) {
    if (!this.cursor) throw Error("No current cursor");
    this.link(this.cursorID, id);
    return this.cursor;
  }
  private cancelled = false;
  get sawCancellation() {
    return this.cancelled;
  }
  private pending = new Map<string, Entry>();
  private inkTools = new DesktopInkTools();
  private typing?: string;
  private cursor?: Point;
  private angle?: number;
  constructor(
    private readonly view?: Pick<View, "imageSize" | "pictureSize" | "rect"> & Partial<Pick<View, "window" | "app">>,
    private readonly captureTime?: number,
    cursor?: Point,
    replay?: { nextBatch: number },
    private readonly buttonEdges = false,
  ) {
    // A new response starts at one, even when its conversation continues.
    // A replay boundary is supplied by the caller, never by an incoming packet.
    this.nextBatch = replay ? batch.shape.batch_seq.positive().parse(replay.nextBatch) : 1;
    this.cursor = cursor;
  }

  private held?: HeldGesture;
  private stopped = false;
  private hangup = false;
  get requestedHangup() {
    return this.hangup;
  }
  get ended() {
    return this.stopped;
  }
  get complete() {
    return !this.pending.size && !this.held;
  }
  // A decoded move advances the proposed cursor immediately. When its
  // batch is dropped, only a measured position may seed relative input.
  rebasePointer(position?: Point) {
    if (this.stopped || !this.complete) throw Error("Unfinished gesture");
    this.cursor = position;
    this.cursorID = undefined;
    this.angle = undefined;
  }
  private halt() {
    this.pending.clear();
    this.inkTools.clear();
    this.held = undefined;
    this.typing = undefined;
    this.stopped = true;
    this.cancelled = true;
  }
  submit(c: Record<string, unknown>, id?: string): Released | undefined {
    if (this.stopped) throw Error("Stream stopped");
    if (c.type === "computer.stop" || c.type === "computer.hangup") {
      const command = stop.parse(c);
      this.hangup = command.type === "computer.hangup";
      this.halt();
      return;
    }
    if (!this.held && (c.type === "computer.hold" || c.type === "computer.drag")) this.held = new HeldGesture(this.buttonEdges);
    if (this.held) {
      const result = this.held.append(
        c,
        id,
        () => this.point(this.cursorFor(id)),
        () => this.command(c, id),
      );
      if (result) this.held = undefined;
      return result;
    }
    return { plan: this.command(c, id) };
  }
  private point(p: Point) {
    return picturePoint(this.view, p);
  }
  command(value: unknown, id?: string): Plan {
    if (value && typeof value === "object" && "type" in value && typeof value.type === "string") {
      if (value.type.startsWith("computer.task.")) return { steps: [parseTaskCommand(value)] };
      if (value.type === "computer.canvas" || value.type === "computer.canvas.list")
        return { steps: [parseCanvasCommand(value)] };
    }
    const candidate = computerEvent.safeParse(value);
    if (!candidate.success) return desktopDrawing(this.view, value, this.inkTools);
    const c = candidate.data;
    const one = (s: unknown) => planSchema.parse({ steps: [s] });
    switch (c.type) {
      case "computer.confirm":
        return one({ op: "confirm", at: c.at, ms: c.ms, action: c.action });
      case "computer.confirm.cancel":
        return one({ op: "cancelConfirmation" });
      case "computer.inspect": {
        const plan = one({ op: "observe", app: this.view?.app, window: this.view?.window, image: true });
        Object.defineProperty(plan.steps[0], inspectionRequest, { value: true });
        return plan;
      }
      case "computer.clear":
      case "computer.annotations.clear":
        this.inkTools.clear();
        return one({ op: "clear" });
      case "computer.press":
        if ((c.key == null) === (c.character == null)) throw Error("Ambiguous press");
        return c.key != null
          ? one({ op: "key", key: c.key })
          : one({ op: "type", method: "keyboard", text: c.character });
      case "computer.hotkey":
        return one({ op: "hotkey", name: c.name });
      case "computer.wait":
        return one({ op: "wait", until: c.timestamp });
      case "computer.scroll": {
        const [x, y] = this.point(this.cursorFor(id));
        return one({ op: "scroll", x, y, direction: "pixels", dx: c.dx, dy: c.dy });
      }
      case "computer.text":
        return one({ op: "type", text: c.text });
      case "computer.sleep":
        return one({ op: "wait", ms: c.ms });
      case "computer.move": {
        const resolve = (a: z.infer<typeof axis>, i: number) => {
          if ("absolute" in a) return a.absolute;
          return this.cursorFor(id)[i] + a.relative;
        };
        const next: Point = [resolve(c.x, 0), resolve(c.y, 1)];
        const [x, y] = this.point(next);
        this.cursor = next;
        this.cursorID = id;
        return one({ op: "point", x, y, angle: this.angle });
      }
      case "computer.angle":
      case "computer.click": {
        const [x, y] = this.point(this.cursorFor(id));
        if (c.type === "computer.click") return one({ op: "click", x, y, button: c.button });
        this.angle = c.degrees;
        return one({ op: "point", x, y, angle: this.angle });
      }
    }
  }
  // During microphone startup there is no request yet. Consume wire
  // sequence numbers but do not let a pre-roll cursor, text or gesture
  // become the source of the first actual instruction.
  declineBeforeInput(value: unknown) {
    const { batch_seq: seq, updates } = batch.parse(value);
    if (seq !== this.nextBatch || this.stopped || !this.complete) throw Error("Unexpected initial batch");
    this.nextBatch++;
    const ids = new Set<string>();
    for (const u of updates) {
      if (u.op === "ready" && !this.terminalCommands.has(u.command_id)) ids.add(u.command_id);
    }
    for (const u of updates) this.terminalCommands.set(u.command_id, "cancelled");
    return [...ids];
  }
  accept(value: unknown, withdraw?: Withdraw, accepted?: (updates: readonly AppUpdate[]) => void,
    declineReady?: (group: readonly ReadyUpdate[], preview: AppEventQueue) => boolean,
    finishTask?: (id: string) => void): Ready[] {
    if (this.stopped) throw Error("Stream stopped");
    const { batch_seq: seq, updates } = batch.parse(value);
    if (seq !== this.nextBatch) throw Error("Unexpected batch sequence");
    this.nextBatch = seq + 1;
    // Validate a complete group against a private cursor and shared ink
    // origins. Never partially commit a move followed by an invalid action.
    // Sequence, cancellation and streamed edits still use the strict path.
    if (declineReady && this.complete && updates.length &&
        updates.every((u): u is ReadyUpdate => u.op === "ready" && !this.terminalCommands.has(u.command_id) &&
          u.input_video_capture_ntp_ms == null && (!u.command_type || u.command_type === u.command.type)) &&
        new Set(updates.map(u => u.command_id)).size === updates.length) {
      const preview = new AppEventQueue(this.view, undefined, this.cursor);
      preview.angle = this.angle;
      preview.inkTools = this.inkTools.fork();
      if (declineReady(updates, preview)) {
        for (const u of updates) this.terminalCommands.set(u.command_id, "cancelled");
        return [];
      }
    }
    const ready: Ready[] = [];
    const withdrawn = new Set<string>();
    const admitted: AppUpdate[] = [];
    for (const u of updates) {
      const id = u.command_id;
      // Ready prevents duplicate decoding. It can still be withdrawn while
      // waiting for the executor to accept it.
      const previous = this.terminalCommands.get(id);
      if (previous && (previous === "cancelled" || u.op !== "cancelled")) continue;
      const open = this.pending.get(id);
      if (u.op === "cancelled") {
        if (this.held && !previous) {
          this.halt();
          return [];
        }
        this.cancelled = true;
        this.pending.delete(id);
        if (this.typing === id) this.typing = undefined;
        this.terminalCommands.set(id, "cancelled");
        withdrawn.add(id);
        continue;
      }
      // The editor must consume the same sequence as the command queue.
      // In particular, a repeated terminal record is not another delta.
      if (accepted) admitted.push(u);
      const time = u.input_video_capture_ntp_ms ?? open?.at;
      if (time != null && ((open?.at != null && time !== open.at) || time !== this.captureTime))
        throw Error("Stale input picture");
      if (u.command_type && open?.type && open.type !== u.command_type) throw Error("Inconsistent command");
      if (u.op === "begin") {
        if (open) throw Error("Duplicate begin");
        if (u.command_type === "computer.text") {
          if (this.typing) throw Error("Overlapping typing command");
          this.typing = id;
        }
        this.pending.set(id, { type: u.command_type, text: "", points: [], at: time });
        continue;
      }
      if (u.op === "delta") {
        if (!open) throw Error("Missing begin");
        if (u.field === "text") {
          if (this.typing !== id || typeof u.append !== "string" || open.text.length + u.append.length > 16000)
            throw Error("Invalid typing delta");
          open.text += u.append;
        } else {
          if (
            open.type !== "computer.ink" ||
            !Array.isArray(u.append) ||
            open.points.length + u.append.length > 2048
          )
            throw Error("Invalid point delta");
          open.points.push(...u.append);
        }
        continue;
      }
      if (this.typing && this.typing !== id) throw Error("Command before typing completed");
      if ((open?.type && open.type !== u.command.type) || (u.command_type && u.command_type !== u.command.type))
        throw Error("Changed command type");
      if (open?.text && (typeof u.command.text !== "string" || !u.command.text.startsWith(open.text)))
        throw Error("Changed typing prefix");
      const path = u.command.points;
      if (open?.points.length && (!Array.isArray(path) || open.points.some((p, i) => path[i] !== p)))
        throw Error("Changed ink path");
      // A continuous conversation can finish an idle task without
      // terminating the stream. Preserve both sequence and replay checks.
      // A stop during a gesture still takes the normal cancellation path.
      if (finishTask && updates.length === 1 && this.complete && u.command.type === "computer.stop") {
        stop.parse(u.command);
        this.terminalCommands.set(id, "ready");
        this.inkTools.clear();
        finishTask(id);
        return [];
      }
      const result = this.submit(u.command, id);
      if (this.stopped) return [];
      if (this.typing === id) this.typing = undefined;
      this.pending.delete(id);
      this.terminalCommands.set(id, "ready");
      // A held gesture is atomic. Its release and each edge depend on one
      // another, even if the release occurs in a different network record.
      for (const member of result?.groupIDs ?? []) {
        this.link(id, member);
        this.link(member, id);
      }
      if (result) ready.push({ id, batch: seq, capturedAt: time, ...result });
    }
    if (!withdrawn.size) {
      accepted?.(admitted);
      return ready;
    }
    // Only publish withdrawals after the entire batch passed validation.
    // Set iteration visits newly added dependents once and terminates on cycles.
    for (const id of withdrawn) {
      this.terminalCommands.set(id, "cancelled");
      for (const child of this.dependents.get(id) ?? []) withdrawn.add(child);
    }
    if (this.held?.intersects(withdrawn)) {
      this.halt();
      return [];
    }
    if (this.cursorID && withdrawn.has(this.cursorID)) this.cursor = this.cursorID = undefined;
    withdraw?.(withdrawn);
    accepted?.(admitted.filter(update => !withdrawn.has(update.command_id)));
    return ready.filter(item => !withdrawn.has(item.id));
  }
}
