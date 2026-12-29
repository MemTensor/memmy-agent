import type { Rectangle } from "electron";
import type { PanelState } from "./contract.js";
import type { FeedbackEvent } from "./realtime-memory.js";
import { isDesktopReply, isReplyBackdrop, type DisplayMark } from "./finished-marks.js";

type Reply = NonNullable<PanelState["reply"]>;
// Desktop coordinates are in DIP. Use the display hosting the launcher,
// including its work-area offset on screens to the left of the primary.
export function memoryReplyBounds(area: Rectangle, panel: Rectangle, surfaceBottom: number) {
  const margin = Math.min(20, Math.floor(Math.min(area.width, area.height) / 12));
  const width = Math.max(1, Math.min(420, area.width - 2 * margin));
  const bottom = area.y + area.height - margin;
  const y = Math.min(bottom - 1, Math.max(area.y + margin, Math.ceil(panel.y + surfaceBottom) + 14));
  return { x: Math.round(area.x + (area.width - width) / 2), y, width, height: Math.min(312, bottom - y) };
}


type Source = Reply["source"];

// This projection exists only for memory sessions. The active producer
// controls admission. Only the reader, dismissal or shutdown retires a card.
export class MemoryPresentation {
  private peer?: string;
  private task?: number;
  private turn = 0;
  private active = false;
  private speaking = false;
  private status?: "thinking" | "acting";
  private dismissed = false;
  private closedTasks = new Set<number>();
  private seen = new Set<string>();
  private lastNative?: Reply;
  private lastDesktop = 0;
  private stream = 0;
  private retain = 0;
  private fresh = true;
  private shown?: Reply;
  private messages: { text: string; source: Source }[] = [];
  private lastArrival = -Infinity;
  private batchTimer?: NodeJS.Timeout;
  private batch?: { started: number; received: number; reply: Reply };
  readonly suppressed = new Set<number>();

  constructor(private refresh: () => void,
    private record?: (stage: string, reason: string, metrics: Record<string, number>) => void) {}

  private discardBatch() {
    clearTimeout(this.batchTimer);
    this.batch = undefined;
  }

  private flush() {
    const group = this.batch;
    if (!group) return;
    this.discardBatch();
    this.shown = group.reply;
    this.record?.("reply_grouped", group.reply.source ?? "answer", {
      merged: group.received, retained: this.messages.length,
      durationMs: Math.round(performance.now() - group.started), drawingId: group.reply.drawing ?? 0,
    });
  }

  private append(text: string, source?: Source, drawing?: number) {
    const value = text.trim();
    if (!value) return;
    const prev = this.messages.at(-1);
    if (!this.fresh && prev?.text === value) return;
    const priority = !this.fresh && prev?.source === "progress" && source !== "progress";
    if (priority || this.fresh) {
      // The renderer knows which soft-wrapped lines have been read. Keep
      // earlier formal answers even when they are still off screen.
      if (priority) while (this.messages.at(-1)?.source === "progress") this.messages.pop();
      this.retain = priority ? this.messages.map(m => m.text).join("\n").length : 0;
      this.stream++;
      this.messages = [];
      this.discardBatch();
    } else if (prev && value.startsWith(prev.text)) this.messages.pop();
    this.messages.push({ text: value, source });
    const reply: Reply = { text: this.messages.map(m => m.text).join("\n"), source, drawing,
      stream: this.stream, retain: this.retain, ...(source === "progress" && { pending: true, voiceTurn: this.turn }) };
    const now = performance.now();
    const immediate = this.fresh || priority || now - this.lastArrival > 150;
    this.fresh = false;
    this.lastArrival = now;
    if (immediate) {
      this.discardBatch();
      this.shown = reply;
      return;
    }
    const group = this.batch ??= { started: now, received: 0, reply };
    group.reply = reply;
    group.received++;
    clearTimeout(this.batchTimer);
    this.batchTimer = setTimeout(() => {
      this.flush();
      this.refresh();
    }, Math.min(150, Math.max(0, group.started + 750 - now)));
    this.batchTimer.unref();
  }

  private retire() {
    if (this.batch?.reply.source !== "progress") this.flush();
    this.discardBatch();
    this.fresh = true;
    this.active = this.speaking = this.dismissed = false;
    this.task = this.status = undefined;
  }

  clear() {
    this.retire();
    this.closedTasks.clear();
    this.seen.clear();
    this.shown = undefined;
    this.messages = [];
  }

  dismiss(automatic = false) {
    this.discardBatch();
    if (!automatic && !this.fresh && this.shown?.source === "progress") {
      this.dismissed = true;
      if (this.task != null) this.closedTasks.add(this.task);
    }
    this.shown = undefined;
    this.messages = [];
    this.fresh = true;
  }

  receive(e: FeedbackEvent) {
    if (e.stage === "registering" || this.peer == null) this.peer = e.peer;
    if (e.peer && this.peer !== e.peer) return;
    switch (e.stage) {
      case "new_history": case "invalidated":
        this.clear();
        break;
      case "cancel": case "registering": case "takeover": case "peer_closed": case "peer_error":
        this.retire();
        break;
      case "correction": case "ambiguous":
        if (e.stage === "correction" && this.task != null) this.closedTasks.delete(this.task);
        this.retire();
        this.task = e.stage === "correction" ? e.task : undefined;
        this.active = true;
        break;
      case "resuming":
        this.turn = e.turn ?? 0;
        this.active = true;
        break;
      case "task_queued": case "task_finished": case "task_done": case "task_hidden": case "task_inactive": case "task_removed":
        if (e.task != null && this.task != null && e.task !== this.task) return;
        if (this.speaking) {
          this.retire();
          this.active = this.speaking = true;
        } else this.retire();
        break;
      case "voice": case "typing":
        this.turn = e.turn ?? this.turn + 1;
        this.active = true;
        this.speaking = e.stage === "voice";
        this.status = this.speaking ? undefined : "thinking";
        break;
      case "voice_quiet":
        if (!this.active) return;
        this.speaking = false;
        this.status = "thinking";
        break;
      case "task_active":
        if (!this.active && e.reason !== "assigned") return;
        if (this.task != null && this.task !== e.task) this.retire();
        this.active = true;
        this.task = e.task;
        if (this.task != null) this.dismissed ||= this.closedTasks.has(this.task);
        break;
      case "lookup": {
        if (!e.progress) return;
        const key = e.peer + "/" + e.call;
        const reason = !this.active || (e.turn != null && e.turn !== this.turn) ||
          (e.task != null && e.task !== this.task) ? "inactive" :
          this.dismissed ? "dismissed" : e.call && this.seen.has(key) ? "duplicate" : undefined;
        if (reason) {
          this.record?.("progress_suppressed", reason, {});
          return;
        }
        if (e.call) this.seen.add(key);
        this.append(e.progress, "progress");
        this.record?.("progress_ready", "received", { retained: this.messages.length });
        break;
      }
      case "command_offered":
        if (!this.active || ["wait", "mark", "move"].includes(e.reason ?? "")) return;
        this.status = "acting";
        break;
      case "action_dispatched":
        if (!["wait", "mark", "move"].includes(e.reason ?? "")) this.status = undefined;
        break;
      default: return;
    }
    this.refresh();
  }

  // FinishedMarks supplies a stable, monotonically allocated replyId even
  // without a provider drawing ID. Keep original slots for hit testing.
  draw(marks: readonly DisplayMark[]) {
    this.suppressed.clear();
    for (const [i, m] of marks.entries()) {
      if (!isDesktopReply(m) || m.replyId == null) continue;
      this.suppressed.add(i);
      let prior = i - 1;
      while (prior >= 0 && marks[prior].display != null && marks[prior].display !== m.display) prior--;
      if (prior >= 0 && isReplyBackdrop(marks[prior], m)) this.suppressed.add(prior);
      if (m.replyId > this.lastDesktop) {
        this.lastDesktop = m.replyId;
        this.append(m.label, "desktop", m.replyId);
      }
    }
    this.refresh();
  }

  unplacedLabel(text: string) {
    this.append(text, "desktop");
    this.refresh();
  }

  project(base: PanelState): PanelState {
    const native = base.reply;
    const permission = base.reviewId != null || base.controlPermissionId != null;
    if (native !== this.lastNative) {
      this.lastNative = native;
      if (native && !permission) this.append(native.text);
    }
    if (permission) return base;
    const status = !this.speaking && !base.partial && !base.reconnecting && !base.repeatSpeech &&
      !base.canResume && !["waiting", "paused", "error"].includes(base.phase) ? this.status : undefined;
    const caption = status === "acting" ? (base.en ? "Working" : "正在操作") : (base.en ? "Thinking" : "正在思考");
    return { ...base, reply: this.shown, ...(status && { memoryStatus: status, caption }) };
  }
}
