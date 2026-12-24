import type { AppUpdate } from "./app-events.js";
import { sameWindow, type Receipt, type Step, type View } from "./contract.js";
import { LiveTyping, type TypingBinding, type TypingPart } from "./live-typing.js";

type Turn = { revision: number; submissionID: string };
export type Insertion = { stream: TypingStream; part: TypingPart; whole: Extract<Step, { op: "type" }> };

// Each stream is local to a single request. The receiver can keep accepting
// complete batches while the executor is validating an earlier insertion.
// Wake-ups are coalesced, so a slow editor never replays a growing prefix.
export class TypingStream {
  private readonly binding: TypingBinding;
  private readonly origin: Pick<View, "app" | "window" | "pid" | "frame" | "liveEditor">;
  private caret: number;
  private observation: string;
  private closed = false;
  private interrupted = false;
  private began?: string;
  private writer?: LiveTyping;
  private hasDelta = false;
  private committed = "";

  private constructor(turn: Turn, view: View) {
    this.binding = {
      revision: turn.revision, submissionID: turn.submissionID,
      target: Symbol(), displayTime: view.frame!.captureTime,
    };
    const { app, window, pid, liveEditor, frame } = view;
    this.origin = { app, window, pid, liveEditor, frame };
    this.caret = liveEditor!.start;
    this.observation = view.observation;
  }

  static open(turn: Turn, view?: View) {
    if (!view?.liveEditor || !view.frame?.captureTime || !view.frame.generation ||
        view.pid !== view.frame.pid || view.window !== view.frame.window) return;
    return new TypingStream(turn, view);
  }

  // Called only after AppEventQueue accepts the entire batch. A mixed batch
  // cannot turn a later input into a continuation of a previous command.
  accept(updates: readonly AppUpdate[]) {
    if (this.closed || !updates.length) return;
    const first = updates[0];
    if (!this.writer) {
      if (first.op !== "begin" || first.command_type !== "computer.text" ||
          first.input_video_capture_ntp_ms !== this.binding.displayTime || first.preview ||
          updates.some(u => u.command_id !== first.command_id)) {
        this.closed = true;
        return;
      }
      this.began = first.command_id;
      this.writer = new LiveTyping(first, this.binding);
    }
    let wake = false;
    for (const item of updates) {
      if (item.command_id !== this.began) {
        if (!this.hasDelta) {
          this.closed = true;
          return;
        }
        this.interrupt();
        throw Error("Unexpected command during insertion");
      }
      if (item.op === "begin") continue;
      if (item.op === "ready" && !this.hasDelta) {
        // An ordinary begin/ready pair remains a normal complete command.
        this.closed = true;
        return;
      }
      if (item.op === "delta") this.hasDelta = true;
      this.writer.accept(item);
      if (this.writer.status === "invalid_command") throw Error("Invalid editor update");
      if (this.writer.status === "cancelled") {
        this.closed = true;
        return;
      }
      if (item.op === "ready") this.closed = true;
      wake = true;
    }
    if (wake) return this.began;
  }

  private matches(turn: Turn, view: View) {
    const start = this.origin;
    return turn.revision === this.binding.revision && turn.submissionID === this.binding.submissionID &&
      view.app === start.app && view.pid === start.pid && view.window === start.window &&
      view.liveEditor?.token === start.liveEditor?.token && view.liveEditor?.start === this.caret &&
      sameWindow(start.frame, view.frame) && view.frame?.generation === start.frame?.generation &&
      (view.frame?.retiredCaptureTime ?? 0) < this.binding.displayTime!;
  }

  take(id: string, turn: Turn, view: View): Insertion | undefined {
    if (this.interrupted || this.writer?.status === "sent") return;
    if (!this.writer || id !== this.began || !this.matches(turn, view) || view.observation !== this.observation) {
      this.interrupt();
      throw Error("Editor changed during insertion");
    }
    const part = this.writer.take(this.binding, true);
    if (!part) return;
    return { stream: this, part, whole: { op: "type", text: this.committed + part.text } };
  }

  current(part: TypingPart, turn: Turn, view: View) {
    return !this.interrupted && this.matches(turn, view) && view.observation === this.observation &&
      this.writer?.isCurrent(part, this.binding) === true;
  }

  // Require an application receipt plus a new, still-bound editor observation
  // with exactly the expected caret movement. AX offsets are in UTF-16 units.
  settle(part: TypingPart, turn: Turn, receipt: Receipt, after?: View) {
    if ((this.interrupted && part.partial) || !this.writer?.isCurrent(part, this.binding)) return false;
    if (receipt.dispatch !== "sent" || receipt.text_effect !== "matched") {
      this.writer.settle(part, receipt.dispatch === "sent" ? "uncertain" : receipt.dispatch, this.binding);
      return false;
    }
    this.caret += part.text.length;
    if (part.partial && (!after || !this.matches(turn, after) || after.observation === this.observation)) {
      this.interrupt();
      return false;
    }
    this.writer.settle(part, "sent", this.binding);
    this.committed += part.text;
    if (after) this.observation = after.observation;
    return true;
  }

  get unfinished() { return !!this.committed && this.writer?.status !== "sent"; }
  interrupt(ids?: ReadonlySet<string>) {
    if (ids && (!this.began || !ids.has(this.began))) return;
    this.closed = this.interrupted = true;
    // Invalidate take() and the last dispatch check immediately. The exact
    // outstanding final part may already have been sent. Only its matched
    // native receipt can settle it after a late withdrawal or stream error.
    if (this.writer?.status !== "ready") this.writer?.interrupt();
  }
}
