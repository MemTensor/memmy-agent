import { AppEventQueue, type AppUpdate, type Ready } from "./app-events.js";
import { displayCommand, type DisplayCommand } from "./display-command.js";
import { pointerPixels, sameVideoDesktop } from "./desktop-picture.js";
import type { DesktopObservation } from "./desktop-vision.js";
import { shapes } from "./drawing.js";
import { ModelError } from "./model-protocol.js";
import type { Point } from "./contract.js";

type Entry = { ids: string[]; toolCallID?: string; command: DisplayCommand; created: number; inputRevision?: number;
  independent?: boolean; blocked?: boolean; combinedScope?: AbortSignal;
  origin?: { turn: number; task?: number } };
const ntpOffset = 2_208_988_800_000;
const proposalLifetimeMs = 10_000;

// Native updates carry absolute NTP milliseconds, occasionally zero before
// sender reports start. Never compare them to the helper's monotonic clock.
function timely(at: unknown, opened: number, now: number, inputFrom: number) {
  return at == null || at === 0 || (typeof at === "number" && Number.isSafeInteger(at) &&
    at - ntpOffset >= Math.max(opened - 1500, now - proposalLifetimeMs, inputFrom) && at - ntpOffset <= now + 1500);
}
// Diagnostic only. Unknown capture times must not look like fresh frames.
export function oldestCaptureAgeMs(updates: AppUpdate[], now = Date.now()) {
  let oldest: number | undefined;
  for (const { input_video_capture_ntp_ms: at } of updates) {
    if (at && Number.isSafeInteger(at) && (oldest == null || at < oldest)) oldest = at;
  }
  return oldest == null ? undefined : now - (oldest - ntpOffset);
}

function normalize(raw: AppUpdate, opened: number, now: number, inputFrom: number, expired?: Set<string>) {
  const { input_video_capture_ntp_ms: at, ...update } = raw;
  if (!timely(at, opened, now, inputFrom)) {
    // An old, otherwise valid observation from this peer is not a broken
    // stream. Consume its sequence and decline the whole dependent group.
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at - ntpOffset < opened - 1500 ||
        at - ntpOffset > now) throw new ModelError("format");
    expired?.add(update.command_id);
  }
  if (update.op === "ready" && update.command?.style && typeof update.command.style === "object") {
    const style = { ...update.command.style } as Record<string, unknown>;
    for (const key of ["fill", "color", "stroke"]) {
      if (style[key] === "primary") style[key] = "black";
      if (style[key] === "secondary") style[key] = "gray";
    }
    return { ...update, command: { ...update.command, style } };
  }
  return update;
}

// AppEventQueue owns order, cancellation, text prefixes, held buttons and
// grouped releases. Convert its normalized points back to the exact grid
// that the desktop executor knows how to re-check.
function action(item: Pick<Ready, "plan">, wire: unknown, [width, height]: Point): DisplayCommand {
  const step = item.plan.steps[0];
  const px = ([x, y]: Point) => [Math.round((x * width) / 1000), Math.round((y * height) / 1000)];
  const parse = (value: object) => displayCommand.parse(value);
  switch (step.op) {
    case "point":
    case "click":
    case "scroll": {
      if (step.x == null || step.y == null) break;
      const [x, y] = px([step.x, step.y]);
      if (step.op === "point") return parse({ op: "move", x, y });
      if (step.op === "click") return parse({ op: "click", x, y, button: step.button, modifiers: step.modifiers });
      return parse({ op: "scroll", x, y, dx: step.dx, dy: step.dy, modifiers: step.modifiers });
    }
    case "drag":
      return parse({
        op: "drag",
        from: px(step.from),
        to: px(step.to),
        button: step.button,
        modifiers: step.modifiers,
      });
    case "key":
      return parse({ op: "key", key: step.key });
    case "hotkey":
      return parse({ op: "hotkey", name: step.name });
    case "type":
      return parse({ op: "type", text: step.text, receiver: step.method === "keyboard" ? "keyboard" : undefined });
    case "observe":
      return { op: "inspect" };
    case "wait":
      return parse({ op: "wait", ms: Math.max(1, Math.ceil(step.ms ?? (step.until ?? 0) * 1000 - performance.now())) });
    case "clear":
      return { op: "clear" };
    case "canvas":
    case "canvasList":
      return { op: "nativeCanvas", step };
    case "mark":
      return { op: "mark", shape: shapes.parse(wire) };
  }
  throw new ModelError("format");
}

export class NativeCommands {
  private readonly queue: AppEventQueue;
  private readonly size: Point;
  private pending: Entry[] = [];
  private fragment?: Pick<Entry, "created" | "inputRevision" | "blocked">;
  private lastProgress?: number;
  private stale?: "user_input_changed" | "stale_observation";
  private refreshAfter?: number;
  private confirmation?: { ids: string[]; action: string };
  private withdrawn = new Set<string>();
  private readonly calls = new Set<string>();
  private readonly opened = Date.now();
  private inputFrom = 0;
  private readonly origin;
  private fence?: { capture: number; revision: number };
  private actionFrom = 0;
  constructor(view: DesktopObservation, private readonly separateInput = false) {
    const { layout } = view;
    const cursor = pointerPixels(view);
    this.origin = layout;
    this.size = [...layout.size];
    this.queue = new AppEventQueue(
      { imageSize: this.size, rect: [0, 0, ...this.size] },
      undefined,
      cursor ? [cursor.x, cursor.y] : undefined,
      undefined, true,
    );
  }
  // A retry from before physical takeover can still be in flight when
  // the user speaks again. Its source image belongs to the previous turn.
  resumeAfterTakeover() {
    this.inputFrom = Date.now();
  }
  // A failed proposal is never held for later delivery. A new physical
  // proposal needs a released frame sent after the conflicting input.
  get needsPicture() { return !!this.fence; }
  requirePicture(view: DesktopObservation, revision = 0) {
    if (!this.separateInput || this.ended) return;
    this.fence = { capture: view.layout.captureTime, revision: Math.max(revision, this.fence?.revision ?? 0) };
    if (this.fragment) this.fragment.blocked = true;
    for (const entry of this.pending) if (!entry.independent) entry.blocked = true;
  }
  published(view: DesktopObservation, sentAt: number) {
    const edge = view.boundary;
    if (!this.fence || !this.complete || this.ended || this.stale || this.pending.some(e => !e.independent) ||
        view.layout.captureTime <= this.fence.capture || edge?.inputRevision == null ||
        edge.inputRevision < this.fence.revision || edge.keysDown !== false || edge.buttonsDown !== false) return;
    const cursor = pointerPixels(view);
    this.queue.rebasePointer(cursor && [cursor.x, cursor.y]);
    this.actionFrom = sentAt;
    this.fence = undefined;
  }
  private blocked(view: DesktopObservation) {
    return this.separateInput && (!!this.fence || !!view.boundary?.buttonsDown || !!view.boundary?.keysDown);
  }
  private updates(packet: { updates: AppUpdate[] }, now: number, expired?: Set<string>) {
    if (!Array.isArray(packet.updates) || packet.updates.length > 128) throw new ModelError("format");
    return packet.updates.map((u) => normalize(u, this.opened, now, this.inputFrom, expired));
  }
  declineBeforeInput(packet: { type: string; batch_seq: number; updates: AppUpdate[] }) {
    return this.queue.declineBeforeInput({ type: packet.type, batch_seq: packet.batch_seq,
      updates: this.updates(packet, Date.now()) });
  }
  get available() {
    return !!this.pending.length;
  }
  // A later speech turn may start while these actions are still queued.
  bindOrigin(turn: number, task?: number) {
    for (let i = this.pending.length - 1; i >= 0 && !this.pending[i].origin; i--)
      this.pending[i].origin = { turn, task };
  }
  get pendingCount() { return this.pending.length; }
  get first() {
    return this.pending[0];
  }
  get ended() {
    return this.queue.ended;
  }
  get complete() {
    return this.queue.complete && !this.confirmation;
  }
  // An incomplete command with no more deltas must not stall every future
  // utterance. Silence between complete commands has no time limit.
  get stalled() {
    return !this.complete && !this.ended && this.lastProgress != null &&
      Date.now() - this.lastProgress > proposalLifetimeMs;
  }
  check(view: DesktopObservation) {
    if (
      !view.current() ||
      !sameVideoDesktop(this.origin, view.layout)
    )
      throw new ModelError("connection");
  }
  accept(packet: { type: string; batch_seq: number; updates: AppUpdate[] }, view: DesktopObservation, grid?: Point,
    canDecline = false, finishTask?: (id: string) => void) {
    // Keep cancellations and ordered updates flowing while the new
    // capture is warming up. take() still requires a live view and the
    // original physical input revision before releasing any command.
    if (view.layout.topology == null) this.check(view);
    else if (!sameVideoDesktop(this.origin, view.layout)) throw new ModelError("connection");
    if (grid && grid.some((n, i) => Math.abs(n - this.size[i]) > 1)) throw new ModelError("size");
    const now = Date.now();
    const expired = new Set<string>();
    const normalized = this.updates(packet, now, expired);
    const wire = new Map<string, unknown>();
    const updates = normalized.map(u => {
      if (u.op !== "ready") return u;
      wire.set(u.command_id, u.command);
      if (this.separateInput && u.command?.type === "computer.label") {
        const shape = shapes.safeParse(u.command).data;
        // The queue validates a geometric plan, but the executor receives
        // the original label from wire. Never project it onto a made-up tile.
        if (shape?.type === "computer.label" && shape.at.some((p, i) => p >= this.size[i]))
          return { ...u, command: { ...u.command, at: [0, 0] } };
      }
      return u;
    });
    const olderFrame = this.actionFrom > 0 && packet.updates.some(u =>
      !!u.input_video_capture_ntp_ms && u.input_video_capture_ntp_ms - ntpOffset < this.actionFrom);
    let declined: { ids: string[]; invalid: string } | undefined;
    const items = this.queue.accept({ type: packet.type, batch_seq: packet.batch_seq, updates }, (ids) => {
      for (const id of ids) this.withdrawn.add(id);
      if (this.confirmation?.ids.some((id) => ids.has(id))) throw new ModelError("format");
      this.pending = this.pending.filter((e) => !e.ids.some((id) => ids.has(id)));
    }, accepted => {
      // Pre-roll, cancellations and duplicate terminal records must not
      // invalidate an unrelated proposal or extend a stalled fragment.
      if (accepted.length) this.lastProgress = now;
      if (accepted.some(update => expired.has(update.command_id))) this.stale ??= "stale_observation";
    }, !canDecline || this.pending.length || this.confirmation || this.stale ? undefined : (group, preview) => {
      // Session controls, confirmations and incomplete gestures can never
      // be skipped. A failed command in a complete group with no outstanding
      // input invalidates every dependent action, including a trailing click.
      if (group.some(({ command: { type } }) => typeof type !== "string" ||
          !/^computer\.[a-z][a-z0-9_.]*$/u.test(type) ||
          ["computer.hold", "computer.drag", "computer.release", "computer.stop", "computer.hangup",
           "computer.confirm", "computer.confirm.cancel"].includes(type))) return false;
      for (const { command_id, command } of group) {
        try {
          action({ plan: preview.command(command) }, command, this.size);
        } catch {
          if (group.some(u => u.command.type === "computer.move")) this.queue.rebasePointer();
          declined = { ids: group.map(u => u.command_id), invalid: command_id };
          return true;
        }
      }
      return false;
    }, finishTask && this.complete && !this.available && !this.stale ? id => {
      const cursor = pointerPixels(view);
      this.queue.rebasePointer(cursor && [cursor.x, cursor.y]);
      finishTask(id);
    } : undefined);
    if (declined) return declined;
    if (this.queue.ended) {
      this.stale = this.fragment = undefined;
      this.pending = [{ command: { op: this.queue.requestedHangup ? "hangup" : "stop" }, ids: [], created: now }];
      return;
    }
    // Hold, text and drawing updates can cross several network records.
    // Completing a gesture cannot grant it a newer user-input boundary.
    const origin = this.fragment ?? { created: now, inputRevision: view.boundary?.inputRevision };
    if (this.blocked(view) || olderFrame) origin.blocked = true;
    if (this.pending.length + items.length > 256) throw new ModelError("size");
    const independent = this.separateInput && this.complete && items.every(item =>
      ["mark", "clear", "observe", "wait"].includes(item.plan.steps[0].op));
    for (const item of items) {
      const step = item.plan.steps[0];
      const ids = item.groupIDs ?? [item.id];
      if (step.op === "confirm") {
        if (this.confirmation) throw new ModelError("format");
        this.confirmation = { ids, action: step.action };
        continue;
      }
      if (step.op === "cancelConfirmation") {
        this.stale = undefined;
        this.confirmation = undefined;
        this.pending = [];
        this.pending.push({ command: { op: "stop" }, ids: [], created: now });
        break;
      }
      const command = action(item, wire.get(item.id), this.size);
      if (this.confirmation && ["click", "scroll", "drag", "key", "hotkey", "type"].includes(command.op)) {
        command.confirm = this.confirmation.action;
        ids.unshift(...this.confirmation.ids);
        this.confirmation = undefined;
      }
      this.pending.push({ command, ids, ...origin, ...(independent && { independent: true }) });
    }
    this.fragment = this.complete ? undefined : origin;
  }
  // Read-only calls and desktop actions share a call ID space, but only
  // actions belong in the ordered gesture queue.
  reserveTool(id: unknown, admitted: boolean) {
    if (typeof id !== "string" || !id || id.length > 256) throw new ModelError("format");
    if (this.calls.has(id)) return "duplicate";
    if (this.calls.size >= 8192 || this.pending.length >= 256) throw new ModelError("size");
    this.calls.add(id);
    if (!admitted) return "before_input";
  }
  acceptTool(packet: { call_id: string; name: unknown; arguments: unknown; input_video_capture_ntp_ms?: unknown },
    view: DesktopObservation, admitted: boolean, openApp: boolean) {
    const id = packet.call_id;
    const reason = this.reserveTool(id, admitted);
    if (reason) return reason;
    if (!openApp || packet.name !== "open_app") return "unsupported_tool";
    return this.enqueueApplication(id, packet.arguments, packet.input_video_capture_ntp_ms, view);
  }
  // The caller has already reserved this ID. Only the application arguments
  // enter the gesture queue, even for a combined tool call.
  enqueueApplication(id: string, args: unknown, capture: unknown, view: DesktopObservation, combinedScope?: AbortSignal) {
    if (this.ended || !this.complete) return "unfinished_gesture";
    const now = Date.now();
    if (this.blocked(view)) return "user_input_changed";
    if (!view.current() || !sameVideoDesktop(this.origin, view.layout) ||
        !timely(capture, this.opened, now, Math.max(this.actionFrom, this.inputFrom))) return "stale_observation";
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1 ||
        !("name" in args)) return "invalid_arguments";
    const result = displayCommand.safeParse({ op: "open_app", name: args.name });
    if (!result.success) return "invalid_arguments";
    this.pending.push({ ids: [], toolCallID: id, command: result.data, created: now, combinedScope,
      inputRevision: view.boundary?.inputRevision });
  }
  // A target lookup can outlive the same deadline as a queued proposal.
  // Keep delivery receipts independent of whether a new grant is still valid.
  tooOld(entry: Entry, now = Date.now()) {
    return (!!entry.ids.length || !!entry.toolCallID) && now - entry.created > proposalLifetimeMs;
  }
  current(entry: Entry) {
    if (entry.toolCallID) return !this.ended;
    return !entry.ids.length || (!this.queue.ended && !entry.ids.some((id) => this.withdrawn.has(id)));
  }
  // The operator may have pipelined a whole sequence before the first
  // result. No part of that speculative tail can execute after a miss.
  // Retain terminal IDs and the sequence number across the new picture.
  discardFollowing(entry: Entry, view: DesktopObservation, publishedAt?: number) {
    if (!this.current(entry) || !this.complete || this.ended ||
        this.pending.some(e => !e.ids.length && !e.toolCallID) || !view.current() ||
        !sameVideoDesktop(this.origin, view.layout) || entry.inputRevision == null ||
        view.boundary?.inputRevision !== entry.inputRevision ||
        view.boundary.keysDown !== false || view.boundary.buttonsDown !== false) return;
    const cursor = pointerPixels(view);
    this.queue.rebasePointer(cursor && [cursor.x, cursor.y]);
    if (publishedAt != null) this.actionFrom = Math.max(this.actionFrom, publishedAt);
    return this.pending.splice(0);
  }
  get awaitingBoundary() { return !!this.stale; }
  // A complete, standalone overlay does not inherit pointer dependencies.
  // Partial gestures still consume their ordered deltas before rejection.
  conflict(view: DesktopObservation) {
    this.requirePicture(view);
    if (!this.complete || this.ended) {
      this.invalidate("user_input_changed", view.layout.captureTime);
      return [];
    }
    this.queue.rebasePointer();
    this.stale = this.refreshAfter = undefined;
    const rejected = this.pending.filter(e => !e.independent && (e.ids.length || e.toolCallID));
    this.pending = this.pending.filter(e => e.independent || (!e.ids.length && !e.toolCallID));
    return rejected;
  }
  invalidate(reason: "user_input_changed" | "stale_observation", after?: number) {
    if (this.ended) return;
    if (reason === "user_input_changed" || !this.stale) this.stale = reason;
    if (after != null) this.refreshAfter = after;
  }
  // Keep consuming deltas and cancellations of a fragmented gesture.
  // Memory peers can fail the complete group before the user releases
  // the device. The subsequent physical action still needs a fresh frame.
  expired(view: DesktopObservation, now = Date.now()) {
    this.check(view);
    const entry = this.first;
    const boundary = view.boundary;
    if (this.ended || (entry && !entry.ids.length && !entry.toolCallID)) {
      this.stale = undefined;
      this.refreshAfter = undefined;
      return;
    }
    if (entry && !entry.independent && (entry.blocked || entry.inputRevision !== boundary?.inputRevision ||
        boundary?.buttonsDown || boundary?.keysDown))
      this.invalidate("user_input_changed");
    if (entry && this.tooOld(entry, now)) this.stale ??= "stale_observation";
    const reason = this.stale;
    if (!reason) return;
    if (this.separateInput && reason === "user_input_changed" && this.complete)
      return { reason, entries: this.conflict(view) };
    if (!this.complete || (this.refreshAfter != null && view.layout.captureTime <= this.refreshAfter) ||
        boundary?.inputRevision == null ||
        boundary.buttonsDown !== false || boundary.keysDown !== false) return;
    const cursor = pointerPixels(view);
    this.queue.rebasePointer(cursor && [cursor.x, cursor.y]);
    this.stale = undefined;
    this.refreshAfter = undefined;
    return { reason, entries: this.pending.splice(0) };
  }
  take(view: DesktopObservation, now = Date.now()) {
    this.check(view);
    const entry = this.first;
    if (
      entry &&
      (entry.ids.length || entry.toolCallID) &&
      (this.stale || this.tooOld(entry, now) || (!entry.independent && (entry.blocked ||
        entry.inputRevision !== view.boundary?.inputRevision || view.boundary?.buttonsDown || view.boundary?.keysDown)))
    )
      throw new Error("Expired desktop input");
    return this.pending.shift();
  }
}
