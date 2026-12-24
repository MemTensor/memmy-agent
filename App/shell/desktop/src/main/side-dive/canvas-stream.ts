import { z } from "zod";
import type { CanvasPage, CanvasPoint, CanvasPreview, Drawing } from "./canvas.js";
import type { InkSelection } from "./canvas-selection.js";
import {
  DesktopInkTools,
  ink,
  inkCommand,
  inkPoints,
  type Ink,
  type InkEffect,
  type InkStroke,
} from "./drawing.js";

// Only ink can cross this boundary. A drawing stream never carries a
// desktop capture timestamp, an input command or a native clipboard handle.
const entry = z.object({
  command_id: z.string().min(1).max(256),
  command_type: z.literal("computer.ink").optional(),
});
const update = z.discriminatedUnion("op", [
  entry.extend({ op: z.literal("begin"), preview: ink.optional() }).strict(),
  entry
    .extend({
      op: z.literal("delta"),
      field: z.enum(["points", "text"]),
      append: z.union([
        inkPoints,
        z
          .string()
          .max(16000)
          .regex(/^[^\r\n]*$/u),
      ]),
    })
    .strict(),
  entry.extend({ op: z.literal("ready"), command: inkCommand }).strict(),
  z.object({ op: z.literal("cancelled"), command_id: entry.shape.command_id }).strict(),
]);
export const canvasBatch = z
  .object({
    type: z.literal("computer.commands"),
    // Reject zero in accept() as a sequence error, before any edit. Treating it
    // as malformed JSON here would ask the model to generate a new drawing.
    batch_seq: z.number().int().safe().nonnegative(),
    updates: z.array(update).max(128),
  })
  .strict();

type Open = { preview?: Ink; points: string[]; text: string };
const size: CanvasPoint = [1000, 625];

function drawing(s: InkStroke): Drawing {
  const text = s.tool === "text1";
  return {
    op: "ink",
    id: 0,
    kind: text ? "text" : "path",
    color: s.color,
    points: s.points,
    ...(text
      ? { size: s.size, text: s.text, background: s.background, inkLabel: true }
      : { width: s.size, speed: s.speed, marker: s.tool === "bg" }),
  };
}

// Per-turn state. Only a ready record changes the page, and a subsequent
// hold or lift replaces its own stroke without changing the layer order.
export class CanvasInkPlayback {
  private tools = new DesktopInkTools();
  private open = new Map<string, Open>();
  private terminal = new Set<string>();
  private nextBatch: number;
  private active = new Map<string, number>();
  private clipboard?: InkSelection;
  private outline?: CanvasPoint[];
  private displayed = false;
  constructor(
    private page: CanvasPage,
    private group: symbol,
    replay?: { nextBatch: number },
  ) {
    // A drawing starts its own stream. Only a local replay can start later.
    this.nextBatch = replay ? canvasBatch.shape.batch_seq.positive().parse(replay.nextBatch) : 1;
  }

  get complete() {
    return !this.open.size;
  }
  private commit(effect: InkEffect): boolean {
    if (effect.op === "position") return true;
    if (effect.op === "copy" || effect.op === "cut") {
      const copy = this.page.copySelection(effect.op === "cut", this.group);
      if (!copy) return false;
      this.clipboard = copy;
      return true;
    }
    if (effect.op === "paste")
      return !!this.clipboard && this.page.pasteSelection(this.clipboard, effect.at, this.group);
    if (effect.op !== "draw") return false;
    const s = effect.stroke;
    if (s.tool === "selection") {
      this.outline = s.held ? s.points : undefined;
      return s.held || this.page.apply({ op: "select", points: s.points }, this.group);
    }
    if (s.tool === "eraser")
      return this.page.apply({ op: "scrub", points: s.points, width: s.size }, this.group);
    const replace = s.drawingId && s.continued ? this.active.get(s.drawingId) : undefined;
    const { id: _, ...body } = drawing(s);
    if (!this.page.apply({ ...body, replace }, this.group)) return false;
    if (s.drawingId) {
      if (s.held) this.active.set(s.drawingId, replace ?? this.page.strokes.at(-1)!.id);
      else this.active.delete(s.drawingId);
    }
    return true;
  }
  private refresh() {
    const working: CanvasPreview = { strokes: [], trace: this.outline };
    for (const { preview, points, text } of this.open.values()) {
      if (!preview || !points.length || (!text && preview.tool === "text1")) continue;
      if (preview.tool === "bg" && preview.gesture !== "move") continue;
      this.tools.apply(
        { ...preview, points, text: text || undefined },
        size,
        (effect) => {
          if (effect.op !== "draw") return;
          const s = effect.stroke;
          if (s.tool === "selection") working.trace = s.points;
          else if (s.tool !== "eraser") working.strokes.push(drawing(s));
        },
        true,
      );
    }
    this.displayed = !!(working.trace || working.strokes.length);
    this.page.preview(this.group, this.displayed ? working : undefined);
  }
  apply(command: Ink) {
    this.tools.apply(command, size, (effect) => {
      if (!this.commit(effect)) throw Error("Invalid ink edit");
    });
    this.refresh();
  }
  accept(batch: z.infer<typeof canvasBatch>) {
    if (batch.batch_seq !== this.nextBatch) throw Error("Invalid canvas batch sequence");
    this.nextBatch = batch.batch_seq + 1;
    const ready: Ink[] = [];
    for (const u of batch.updates) {
      const id = u.command_id;
      // A replay can share a batch with new strokes. Skip only the finished ID.
      if (this.terminal.has(id)) continue;
      const current = this.open.get(id);
      if (u.op === "begin") {
        if (current) throw Error("Duplicate ink begin");
        this.open.set(id, {
          preview: u.preview,
          points: [...(u.preview?.points ?? [])],
          text: u.preview?.text ?? "",
        });
      } else if (u.op === "delta") {
        if (!current) throw Error("Missing ink begin");
        if (u.field === "points") {
          if (!Array.isArray(u.append) || current.points.length + u.append.length > 2048)
            throw Error("Invalid ink points");
          current.points.push(...u.append);
        } else {
          if (
            typeof u.append !== "string" ||
            (current.preview && current.preview.tool !== "text1") ||
            current.text.length + u.append.length > 16000
          )
            throw Error("Invalid ink text");
          current.text += u.append;
        }
      } else {
        if (u.op === "ready") {
          const command = u.command;
          if (
            (current?.preview && current.preview.tool !== command.tool) ||
            current?.points.some((p, i) => command.points[i] !== p) ||
            (current?.text && !command.text?.startsWith(current.text))
          )
            throw Error("Changed ink preview");
          ready.push(command);
        }
        this.open.delete(id);
        this.terminal.add(id);
      }
    }
    for (const c of ready) this.apply(c);
    if (!ready.length) this.refresh();
    return ready.length;
  }
  dispose() {
    this.tools.clear();
    this.clipboard = undefined;
    this.open.clear();
    this.active.clear();
    return this.displayed && this.page.preview(this.group);
  }
}
