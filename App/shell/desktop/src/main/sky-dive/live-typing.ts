
import { z } from "zod";

// The desktop text command includes its ASCII prefix in the 8192-byte limit.
const limit = 8192 - Buffer.byteLength("text ");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// UTF-8 encoding would silently replace unpaired UTF-16 surrogates.
const text = z.string().max(limit).refine(s => !/[\uD800-\uDFFF]/u.test(s));
const command = z.literal("computer.text");
const envelope = z.object({
  command_id: z.string().min(1).max(256),
  input_video_capture_ntp_ms: z.number().int().safe().positive().optional(),
});
const begin = envelope.extend({ op: z.literal("begin"), command_type: command }).strict();
const update = z.discriminatedUnion("op", [
  envelope.extend({
    op: z.literal("delta"), command_type: command.optional(), field: z.literal("text"), append: text,
  }).strict(),
  envelope.extend({
    op: z.literal("ready"), command_type: command.optional(),
    command: z.object({ type: command, text }).strict(),
  }).strict(),
  envelope.extend({ op: z.literal("cancelled") }).strict(),
]);

// All values are local. Rotate target if the app, window, editable element
// or display generation changes. displayTime identifies the source picture.
export type TypingBinding = Readonly<{
  submissionID: string;
  revision: number;
  target: symbol;
  displayTime?: number;
}>;

export type TypingPart = Readonly<{
  commandID: string;
  sentBytes: number;
  text: string;
  partial: boolean;
}>;

type Receipt = "sent" | "not_sent" | "uncertain" | "unreported" | "interrupted" | "refused";
type Terminal = Receipt | "cancelled" | "invalid_command" | "truncated";

/**
 * One ordered computer.text command. Only feed complete, batch-validated
 * updates. No JSON tokens, submission authority or native calls live here.
 * A part is a candidate. The session still reviews, binds and dispatches it.
 */
export class LiveTyping {
  private readonly binding: TypingBinding;
  private readonly id: string;
  private readonly at?: number;
  private literal = "";
  private ready = false;
  private offset = 0;
  private pending?: TypingPart;
  private terminal?: Terminal;

  constructor(value: unknown, binding: TypingBinding) {
    const start = begin.safeParse(value);
    if (!start.success || typeof binding.submissionID !== "string" || !binding.submissionID ||
        typeof binding.target !== "symbol" ||
        !Number.isSafeInteger(binding.revision) || binding.revision < 0 ||
        (binding.displayTime != null && (!Number.isSafeInteger(binding.displayTime) || binding.displayTime <= 0)) ||
        (start.data.input_video_capture_ntp_ms != null && start.data.input_video_capture_ntp_ms !== binding.displayTime))
      throw Error("Invalid typing begin");
    this.id = start.data.command_id;
    this.at = start.data.input_video_capture_ntp_ms;
    this.binding = Object.freeze({ ...binding });
  }

  get status() {
    return this.terminal ?? (this.ready ? "ready" : "typing");
  }

  get sentBytes() {
    return this.offset;
  }

  private close(reason: Terminal) {
    this.terminal ??= reason;
    this.literal = "";
    this.pending = undefined;
  }

  interrupt() {
    this.close("interrupted");
  }

  // A clean end may precede the final native receipt. A missing ready can
  // never release the held grapheme, even on a clean transport end.
  end() {
    if (!this.ready) this.close("truncated");
  }

  accept(value: unknown) {
    if (this.terminal) return;
    const parsed = update.safeParse(value);
    if (!parsed.success || parsed.data.command_id !== this.id) return this.close("invalid_command");
    const u = parsed.data;
    if (u.op === "cancelled") return this.close("cancelled");
    const at = u.input_video_capture_ntp_ms;
    if (this.ready || (at != null && at !== this.at)) return this.close("invalid_command");
    if (u.op === "delta") {
      if (Buffer.byteLength(this.literal) + Buffer.byteLength(u.append) > limit)
        return this.close("invalid_command");
      this.literal += u.append;
      return;
    }
    if (at !== this.at || !this.literal || u.command.text !== this.literal)
      return this.close("invalid_command");
    this.ready = true;
  }

  private current(now: TypingBinding) {
    const original = this.binding;
    if (now.submissionID !== original.submissionID || now.revision !== original.revision ||
        now.target !== original.target || now.displayTime !== original.displayTime) this.interrupt();
    return !this.terminal;
  }

  take(now: TypingBinding, allowPartial = false): TypingPart | undefined {
    if (!this.current(now) || this.pending || !this.literal || (!this.ready && !allowPartial)) return;
    // A following combining mark, variation selector or joiner may change
    // the last grapheme. Hold that whole cluster until it has a successor.
    const end = this.ready
      ? this.literal.length
      : graphemes.segment(this.literal).containing(this.literal.length - 1)!.index;
    const bytes = Buffer.from(this.literal.slice(0, end));
    if (bytes.length <= this.offset) return;
    this.pending = Object.freeze({
      commandID: this.id, sentBytes: this.offset, text: bytes.toString("utf8", this.offset), partial: !this.ready,
    });
    return this.pending;
  }

  // Recheck this synchronously at the session's last native dispatch barrier.
  isCurrent(part: TypingPart, now: TypingBinding) {
    return this.pending !== undefined && this.pending === part && this.current(now);
  }

  // Only the exact outstanding part may advance the cursor. A terminal or
  // uncertain outcome never schedules a resend. "sent" is not task success.
  settle(part: TypingPart, receipt: Receipt, now: TypingBinding) {
    if (!this.isCurrent(part, now)) return;
    this.pending = undefined;
    if (receipt !== "sent") return this.close(receipt ?? "unreported");
    this.offset += Buffer.byteLength(part.text);
    if (!part.partial) this.close("sent");
  }
}
