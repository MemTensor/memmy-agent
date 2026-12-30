import type { PanelState } from "./contract.js";
import type { FeedbackEvent } from "./realtime-memory.js";
import { isDesktopReply, isReplyBackdrop, originalMark, type DisplayMark } from "./finished-marks.js";

type Reply = NonNullable<PanelState["reply"]>;
type Source = Reply["source"];

// This projection exists only for memory sessions. The active producer
// controls admission. Only the reader, dismissal or shutdown retires a card.
export class MemoryPresentation {
  private peer?: string;
  private task?: number;
  private turn = 0;
  // Native replies may precede the first task notice. After retirement,
  // wait for a fresh input or task assignment before accepting more.
  private active?: boolean;
  private speaking = false;
  private networkUnstable = false;
  private status?: "thinking" | "acting";
  private dismissed = false;
  private closedTasks = new Set<number>();
  private seen = new Set<string>();
  private lastNative?: Reply;
  private lastDesktop = 0;
  private stream = 0;
  private fresh = true;
  private shown?: Reply;
  private messages: { text: string; source: Source }[] = [];
  private readonly backdrops = new WeakSet<DisplayMark>();
  readonly suppressed = new Set<number>();

  constructor(private refresh: () => void,
    private record?: (stage: string, reason: string, metrics: Record<string, number>) => void) {}

  private append(text: string, source?: Source, drawing?: number, anchor?: Reply["anchor"], display?: number) {
    const value = text.trim();
    if (!value) return;
    const prev = this.messages.at(-1);
    if (this.fresh) {
      this.stream++;
      this.messages = [];
    } else if (source !== "progress" && prev?.source === "progress") {
      // A final answer replaces outstanding search updates. Earlier
      // independent answers stay in the transcript, even during a burst.
      while (this.messages.at(-1)?.source === "progress") this.messages.pop();
    } else if (prev?.text === value) return;
    const tail = this.messages.at(-1);
    if (tail && value.startsWith(tail.text)) this.messages.pop();
    this.messages.push({ text: value, source });
    this.shown = { text: this.messages.map(m => m.text).join("\n"), source, drawing, anchor, display,
      stream: this.stream, ...(source === "progress" && { pending: true, voiceTurn: this.turn }) };
    this.fresh = false;
  }

  private retire() {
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
    if (["registering", "peer_closed", "peer_error"].includes(e.stage)) this.networkUnstable = false;
    switch (e.stage) {
      case "network_quality":
        this.networkUnstable = e.reason === "show";
        break;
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
        this.append(e.progress, "progress", undefined, e.anchor, e.display);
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
      // Replacing/erasing the label must not uncover its old blank plate.
      // A new drawing with the same provider ID is independent.
      if (this.backdrops.has(originalMark(m))) this.suppressed.add(i);
      if (!isDesktopReply(m) || m.replyId == null) continue;
      this.suppressed.add(i);
      let prior = i - 1;
      while (prior >= 0 && marks[prior].display != null && marks[prior].display !== m.display) prior--;
      if (prior >= 0 && isReplyBackdrop(marks[prior], m)) {
        this.backdrops.add(originalMark(marks[prior]));
        this.suppressed.add(prior);
      }
      if (m.replyId > this.lastDesktop) {
        this.lastDesktop = m.replyId;
        if (this.active === false) continue;
        // marker() stores the projected label point at the centre of
        // its hit box, already in global desktop DIP.
        const [x, y, w, h] = m.rect;
        this.append(m.label, "desktop", m.replyId, [x + w / 2, y + h / 2], m.display);
      }
    }
    this.refresh();
  }

  unplacedLabel(text: string) {
    if (this.active === false) return false;
    this.append(text, "desktop");
    this.refresh();
    return true;
  }

  project(base: PanelState): PanelState {
    const native = base.reply;
    const permission = base.reviewId != null || base.controlPermissionId != null;
    if (native !== this.lastNative) {
      this.lastNative = native;
      if (native && !permission && this.active !== false)
        this.append(native.text, undefined, undefined, native.anchor, native.display);
    }
    if (permission) return base;
    const status = !this.speaking && !base.partial && !base.reconnecting && !base.repeatSpeech &&
      !base.canResume && !["waiting", "paused", "error"].includes(base.phase) ? this.status : undefined;
    const caption = status === "acting" ? (base.en ? "Working" : "正在操作") : (base.en ? "Thinking" : "正在思考");
    return { ...base, reply: this.shown, ...(this.networkUnstable && { networkUnstable: true }), ...(status && { memoryStatus: status, caption }) };
  }
}
