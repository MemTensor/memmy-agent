import { z } from "zod";
import { planSchema, type Plan, type Point, type Step } from "./contract.js";

// An ordered set of ready events belongs to one picture and one turn.
// Keep both edges local until release. No modifier, button or partly
// decoded shortcut can remain pressed while waiting for another packet.
const button = z.enum(["left", "right", "middle"]);
const key = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^+\s\p{Cc}\p{Cf}]+$/u);
const keyOrCharacter = {
  key: key.optional(),
  character: z
    .string()
    .regex(/^[A-Za-z0-9]$/u)
    .optional(),
};
const pressed = z.object({ type: z.literal("computer.press"), ...keyOrCharacter }).strict();
const held = z.object({ type: z.literal("computer.hold"), ...keyOrCharacter }).strict();
const drag = z.object({ type: z.literal("computer.drag"), button }).strict();
const release = z.object({ type: z.literal("computer.release") }).strict();
const duration = z.object({ type: z.literal("computer.sleep"), ms: z.number().int().min(1).max(2000) }).strict();
type Modifier = "command" | "option" | "control" | "shift";
const mods = new Map<string, Modifier>([
  ["command", "command"],
  ["cmd", "command"],
  ["option", "option"],
  ["alt", "option"],
  ["control", "control"],
  ["ctrl", "control"],
  ["shift", "shift"],
]);
function name(c: z.infer<typeof pressed> | z.infer<typeof held>) {
  if ((c.key == null) === (c.character == null)) throw Error("Expected one physical key");
  return (c.key ?? c.character!).toLowerCase();
}

export type Released = { plan: Plan; groupIDs?: string[] };

export class HeldGesture {
  constructor(private readonly buttonEdges = false) {}
  private readonly modifiers = new Set<Modifier>();
  private readonly groupIDs: string[] = [];
  intersects(ids: ReadonlySet<string>) {
    return this.groupIDs.some(id => ids.has(id));
  }
  private key?: string;
  private mouse?: { from: Point; button: z.infer<typeof button>; path: Point[]; pauses: number[] };
  private action?: string;
  private pointer?: Extract<Step, { op: "click" | "scroll" }>;
  private ms?: number;

  // Mac key and button input is still handled by the existing targeted
  // executor, including its foreground checks, policy and up-event cleanup.
  append(
    c: Record<string, unknown>,
    id: string | undefined,
    cursor: () => Point,
    decode: () => Plan,
  ): Released | undefined {
    if (id != null) this.groupIDs.push(id);
    if (c.type === "computer.release") {
      release.parse(c);
      const plan = planSchema.parse({ steps: [this.finish()] });
      return this.groupIDs.length ? { plan, groupIDs: this.groupIDs.slice() } : { plan };
    }
    if (this.action || this.pointer || this.ms) throw Error("Expected release");
    if (c.type === "computer.sleep" && this.mouse) {
      const { path, pauses } = this.mouse;
      if (pauses[path.length]) throw Error("Duplicate pause at drag point");
      pauses[path.length] = duration.parse(c).ms;
      return;
    }
    if (c.type === "computer.sleep" && this.key) {
      this.ms = duration.parse(c).ms;
      return;
    }
    if (this.mouse) {
      // Every move updates the pointer. Keep the whole gesture atomic until release.
      if (c.type !== "computer.move" || this.mouse.path.length >= 129) throw Error("Invalid drag path");
      const end = decode().steps[0];
      if (end.op !== "point" || end.x == null || end.y == null) throw Error("Missing drag target");
      this.mouse.path.push([end.x, end.y]);
      return;
    }
    if (this.key) throw Error("Key already down");
    if (c.type === "computer.hold") {
      const k = name(held.parse(c));
      const m: Modifier | undefined = mods.get(k);
      if (!m) this.key = k;
      else if (this.modifiers.has(m)) throw Error("Modifier already held");
      else this.modifiers.add(m);
    } else if (c.type === "computer.drag") {
      this.mouse = { from: cursor(), button: drag.parse(c).button, path: [], pauses: [] };
    } else if (c.type === "computer.press") {
      this.action = name(pressed.parse(c));
      if (mods.has(this.action)) throw Error("Expected a main key");
    } else if (c.type === "computer.click" || c.type === "computer.scroll") {
      // Bind the wheel to the observed pointer now. Deliver a single flagged
      // event on release, without pressing a physical modifier between packets.
      const step = decode().steps[0];
      if (step.op !== "click" && (step.op !== "scroll" || step.direction !== "pixels"))
        throw Error("Missing pointer action");
      this.pointer = step;
    } else throw Error("Use release before another operation");
  }
  private finish() {
    const modifiers = [...this.modifiers];
    if (this.mouse) {
      const { from, path, button, pauses } = this.mouse;
      const to = path.at(-1);
      if (to) {
        return {
          op: "drag", from, to,
          ...(path.length > 1 ? { via: path.slice(0, -1) } : {}),
          ...(pauses.length ? { pauses: Array.from({ length: path.length + 1 }, (_, i) => pauses[i] ?? 0) } : {}),
          ...(button !== "left" ? { button } : {}),
          ...(modifiers.length ? { modifiers } : {}),
        };
      }
      // The native wire sends button down and up separately. A release
      // at the same position is a click. A planned drag still needs a path.
      if (!pauses[0] && !this.buttonEdges) throw Error("Incomplete drag");
      return { op: "click", x: from[0], y: from[1], button, hold: pauses[0], modifiers };
    }
    if (this.pointer) return { ...this.pointer, modifiers };
    const k = this.action ?? this.key;
    if (!k) throw Error("No action before release");
    return { op: "key", key: [...modifiers, k].join("+"), hold: this.ms };
  }
}
