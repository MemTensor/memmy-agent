import { chunks } from "../model-platform/chat-stream.js";
import type { SpeechChatConnection } from "./chat-speech.js";
import { sideDiveDiagnostic } from "./diagnostics.js";
import { decodeDisplayCommand, mapDisplayInput, nativeStep, observedTargetPresent, referencesObservation,
  type NativeStep } from "./display-command.js";
import type { DisplayPort, DisplayResult } from "./display-input.js";
import type { DesktopObservation } from "./desktop-vision.js";
import { firstChatMessages } from "./display-planner.js";
import type { LiveTurn } from "./live-session.js";
import type { Request } from "./model-protocol.js";

export type NavigationPort = {
  display: DisplayPort;
  acquire(id: string): { live: LiveTurn; retire(): void } | undefined;
};
type Reading = { text: string; prefix: string; current(): boolean };
type Job = { read: Reading; cancel: AbortController; admitted?: true };

// A repeated ASR prefix and a later clause are only a reason to ask.
// The same task model decides whether that clause actually stands alone.
function commonClause(before: string, text: string) {
  if (!before || text === before) return;
  const end = text.search(/[，。！？；,;!?\n]|\.(?:\s|$)/u);
  if (end <= 0 || !before.startsWith(text.slice(0, end))) return;
  // Require substantial new speech, not a dangling separator. This
  // bounds speculative work independently of the ASR packet rate.
  if ((text.slice(end + 1).match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 4) return;
  return text.slice(0, end).trim();
}

// One provisional native ticket per utterance. It has no separate task,
// history or completion. A late HTTP response cannot hold up the final.
export class ChatLead {
  private last = "";
  private extended = false;
  private attempted = false;
  private job?: Job;
  private closed = false;
  private dispatching?: Promise<void>;
  step?: NativeStep;
  constructor(private readonly id: string, private readonly port: NavigationPort,
      private readonly connection: () => SpeechChatConnection | undefined,
      private readonly context: (text: string, frame: DesktopObservation) => Request | undefined) {}

  update(text: string, current: () => boolean) {
    if (this.closed || this.step || this.job?.admitted || this.last === text) return;
    const prefix = commonClause(this.last, text);
    this.extended = !!prefix;
    this.last = text;
    // Never commit across an unreviewed suffix. The ordinary endpoint
    // read has its own budget and always takes priority over speculation.
    this.reset();
    if (!prefix || this.attempted || !current()) return;
    const job = this.job = { read: { text, prefix, current }, cancel: new AbortController() };
    void this.propose(job).catch(() => {
      if (this.job === job) sideDiveDiagnostic("voice.chat.lead.unavailable", undefined, this.id);
    }).finally(() => {
      job.cancel.abort();
      if (this.job === job) this.job = undefined;
    });
  }

  reset() {
    const job = this.job;
    if (!job || job.admitted) return;
    this.job = undefined;
    job.cancel.abort();
  }

  seal() {
    this.closed = true;
    this.reset();
  }

  get spent() { return !!this.step || !!this.job?.admitted; }
  get continuing() { return this.extended; }
  get settling() { return this.spent ? this.dispatching : undefined; }

  private async propose(job: Job) {
    const { text, prefix, current } = job.read;
    const chat = this.connection();
    if (!chat) return;
    const signal = AbortSignal.any([job.cancel.signal, AbortSignal.timeout(3000)]);
    const valid = () => this.job === job && !this.closed && !signal.aborted && this.connection() === chat &&
      current() && this.last === text;
    const frame = await this.port.display.next(signal, this.id);
    if (!frame || !valid()) return;
    const context = this.context(text, frame);
    if (!context) return;
    const packet = (query: Request) => JSON.stringify(firstChatMessages({ ...query, partialSpeech: true, speechPrefix: prefix }));
    const request = packet(context), fast = !context.preferences.thinkingEnabled;
    const unchanged = () => {
      if (!valid() || !frame.current()) return false;
      const fresh = this.context(text, frame);
      return !!fresh && fast === !fresh.preferences.thinkingEnabled && packet(fresh) === request;
    };
    const owner = chat.forSpeech?.(this.id, text) ?? chat;
    this.attempted = true;
    sideDiveDiagnostic("voice.chat.lead.start", { chars: text.length }, this.id);
    const response = await owner.completions(JSON.parse(request), fast, signal, "json_object");
    if (!response.ok || !valid()) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    let record = "", finished = false;
    for await (const part of chunks(response, signal, () => { finished = true; })) {
      record += part.text;
      if (record.length > 2048) return;
    }
    if (!finished || !unchanged()) return;
    const { independent, ...proposal } = JSON.parse(record);
    if (independent !== true) return;
    const command = decodeDisplayCommand(JSON.stringify(proposal), frame);
    sideDiveDiagnostic("voice.chat.lead.proposal", { command: command.op, current: valid() }, this.id);
    // Match the reversible navigation subset of the partial-speech
    // protocol. Batches and all other inputs belong to the sealed turn.
    if (command.op !== "click" && command.op !== "scroll" && command.op !== "move" && command.op !== "open_app") return;
    if (command.op === "click" && ((command.count ?? 1) !== 1 || (command.button ?? "left") !== "left")) return;
    if (command.confirm || command.verify || command.grid?.some((n, i) => n !== frame.layout.size[i]) ||
        ("modifiers" in command && command.modifiers?.length)) return;
    const mapped = mapDisplayInput(command, frame);
    if (!mapped || "peek" in mapped || !valid()) return;
    if (referencesObservation(command)) mapped.targetPresent = view => observedTargetPresent(command, view);
    const lease = this.port.acquire(this.id);
    if (!lease) return;
    // Return an unused reservation synchronously, even when a receiver
    // check ignores abort. Never retire an admitted input before receipt.
    const revoke = () => { if (!job.admitted) lease.retire(); };
    signal.addEventListener("abort", revoke, { once: true });
    const send = async () => {
      let result: DisplayResult | undefined;
      try {
        const live = lease.live;
        const active = AbortSignal.any([live.begin(), job.cancel.signal]);
        await live.dispatch(command.op, async authorize => {
          result = await this.port.display.execute({ ...mapped, fromPreview: true }, frame, active, this.id,
            async () => undefined, () => {
              if (!unchanged() || !authorize()) return false;
              job.admitted = true;
              return true;
            });
          return { text: "", error: result.dispatch !== "sent",
            receipt: { dispatch: result.dispatch, no_replay: result.dispatch === "uncertain" } };
        });
      } finally {
        signal.removeEventListener("abort", revoke);
        lease.retire();
        if (!result && job.admitted) result = { dispatch: "uncertain" };
        if (result && job.admitted) {
          this.step = nativeStep(command, frame, mapped, result);
          this.step.row.speechTarget = prefix;
          sideDiveDiagnostic("voice.chat.lead.result", { command: command.op, dispatch: result.dispatch,
            reason: result.reason }, this.id);
        }
      }
    };
    this.dispatching = send().catch(() => {});
    await this.dispatching;
  }
}
