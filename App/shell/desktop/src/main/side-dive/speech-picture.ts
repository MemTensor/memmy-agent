import { randomUUID } from "node:crypto";
import { samePointerContact } from "./desktop-picture.js";
import type { VoiceItem, VoiceDraft } from "../model-platform/qwen-live.js";
import type { DesktopObservation } from "./desktop-vision.js";
import type { ScopePreview } from "./task-brief.js";
import type { DisplayPort, ReceiverIdentity } from "./display-input.js";
import { displayConfirmation, mapDisplayInput, type NativeStep } from "./display-command.js";
import type { Planner, Request, StreamItem } from "./model-protocol.js";
import { sideDiveDiagnostic } from "./diagnostics.js";

export type DraftMatch = { words: string; origin?: readonly [number, number]; result: StreamItem };
export type FirstContact = { action: "move"; x: number; y: number };
type ContactReader = (read: () => Buffer | undefined, signal: AbortSignal) => Promise<FirstContact | undefined>;
export type PicturePlanner = Planner & {
  match?(text: string, signal: AbortSignal): Promise<DraftMatch | undefined>;
};
export type PreparePicture = (frame: DesktopObservation, id: string, signal: AbortSignal,
  offer?: (reader: ContactReader) => void) => Promise<PicturePlanner | undefined>;

const sentence = (words: string) => words.replace(/[。.]$/u, "").trimEnd();

type Options = {
  prefix: string;
  action: "observe" | "move" | "drag" | "click" | "find";
  item: Readonly<VoiceItem>;
  life: AbortSignal;
  available(): boolean;
  // No input port, receiver access, history writer or task lease.
  next: DisplayPort["next"];
  plan: PreparePicture;
  context(): Pick<Request, "preferences" | "conversation" | "en" | "directReview">;
};

function idle(view: DesktopObservation) {
  return !view.inspection && view.current() && view.boundary?.inputRevision != null &&
    view.boundary.buttonsDown === false && view.boundary.keysDown === false;
}

// One replaceable, read-only proposal per utterance. There is deliberately
// no delivery path here. Even a complete reply must go through the normal
// display port with a separately authorized request and fresh input grant.
export class SpeechPicture {
  private readonly cancel = new AbortController();
  private readonly trace = randomUUID();
  private readonly signal: AbortSignal;
  private frame?: DesktopObservation;
  private readonly prepared: Promise<PicturePlanner | undefined>;
  private partial?: { text: string; cancel: AbortController; match?: DraftMatch; pending?: Promise<void> };
  private reply?: Promise<StreamItem | undefined>;
  private settled = false;
  private located = false;
  private nomination?: Exclude<Options["action"], "observe">;
  words?: string;
  private expiry?: NodeJS.Timeout;
  constructor(private readonly o: Options) {
    this.signal = AbortSignal.any([o.life, this.cancel.signal]);
    this.prepared = this.upload().catch(() => undefined).then(plan => {
      if (!plan && this.observing) this.stop();
      return plan;
    });
  }

  get item() { return this.o.item; }
  get action() { return this.nomination ?? this.o.action; }
  get observing() { return this.o.action === "observe"; }
  get ready() { return this.located && !this.expired; }
  // Object locations have no utterance prefix. Only a model can nominate
  // an action. A later, more specific nomination can narrow a visual search.
  nominate(action: Exclude<Options["action"], "observe">) {
    if (!this.observing || this.expired || (this.words != null && this.action !== action)) return false;
    if (action !== "find" || !this.nomination) this.nomination = action;
    return true;
  }
  get lifetime() { return this.signal; }
  get expired() { return this.signal.aborted; }
  matches(item: Readonly<VoiceItem>, text: string) {
    return item === this.item && (this.words != null ? this.words === text : text.startsWith(this.o.prefix));
  }
  // One replaceable hypothesis, with no access to the action path. A
  // revision supersedes it even if the first model replies out of order.
  private hearing = false;
  private skippedPartial = false;
  draft(text: string, stable?: number) {
    if (this.partial?.text === text && !(this.skippedPartial && (!this.hearing || stable))) return;
    this.skippedPartial = false;
    if (this.partial && this.words == null) this.nomination = undefined;
    this.partial?.cancel.abort();
    this.partial = undefined;
    if (!this.observing || !this.item.offersScope || this.words != null || this.expired ||
        this.item.stoppedAtMs != null || !sentence(text)) return;
    const cancel = new AbortController();
    this.partial = { text, cancel };
    const signal = AbortSignal.any([this.signal, cancel.signal]);
    // Collapse the provider's burst of rewritten tokens into one snapshot.
    const timer = setTimeout(() => {
      const partial = this.partial;
      if (!partial || partial.cancel !== cancel || signal.aborted) return;
      partial.pending = this.prepared.then(async plan => {
        const { item } = this;
        // Don't race a second, text-only lookup of a wholly rewritable
        // fragment against the same frame and a newer acoustic prefix.
        if (this.hearing && stable === 0 && !this.nomination && !this.words) {
          this.skippedPartial = true;
          return;
        }
        if (!plan?.match || signal.aborted || this.words != null || item.stoppedAtMs != null ||
            !this.o.available() || !this.frame || !idle(this.frame)) return;
        sideDiveDiagnostic("voice.match.start", { utterance: item.utterance, chars: text.length }, this.trace);
        const match = await plan.match(text, signal);
        if (signal.aborted || this.partial?.cancel !== cancel || item.failed || item.withdrawn) return;
        const command = match?.result.displayCommand;
        if (match && match.words === sentence(text) &&
            (command ? !match.origin && !displayConfirmation(command) &&
              (command.op === "click" || command.op === "move" || command.op === "drag") : !!match.origin))
          this.partial.match = match;
        // A matching answer can arrive between the final transcript and
        // handoff. Only prepare a view while there is still a consumer.
        const words = this.words;
        const matched = words != null && !!this.exact(words);
        sideDiveDiagnostic("voice.match.result", { utterance: item.utterance, chars: text.length,
          command: this.partial.match ? command?.op ?? "origin" : "defer", transcribed: !!item.transcript,
          matched: words == null ? undefined : matched }, this.trace);
        if (words && matched && !this.settled && !item.singleInput && this.preview?.waiting)
          void this.refresh(words).catch(() => undefined);
      }).catch(() => {
        if (!signal.aborted) sideDiveDiagnostic("voice.match.unavailable", { utterance: this.item.utterance }, this.trace);
      });
    }, 85);
    timer.unref?.();
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }
  private exact(words: string) {
    const match = this.partial?.match;
    const command = match?.result.displayCommand;
    if (match && command && this.item.transcript === words &&
        match.words === sentence(words) &&
        (this.action === "observe" || this.action === "find" || this.action === command.op)) return match.result;
  }
  stop() {
    this.refreshed = undefined;
    clearTimeout(this.expiry);
    this.cancel.abort();
  }

  private offer?: (reader: ContactReader) => void;
  private async upload() {
    const { available } = this.o;
    if (this.signal.aborted || !available()) return;
    const desktop = await this.o.next(this.signal, this.trace);
    if (!desktop || this.signal.aborted || !available() || !idle(desktop)) return;
    this.frame = desktop;
    // Bound the lifetime of an unclaimed frame, even if VAD never ends.
    this.expiry = setTimeout(() => this.stop(), 6000);
    this.expiry.unref?.();
    const plan = await (this.offer ? this.o.plan(desktop, this.trace, this.signal, this.offer)
      : this.o.plan(desktop, this.trace, this.signal));
    this.located = !!plan;
    return plan;
  }
  // The final wording can arrive while the voice tool is still streaming
  // its arguments. Prepare only the local planning image. No receiver
  // lookup, input grant, OCR or model submission is permitted here.
  private refreshed?: { view: DesktopObservation; started: number };
  private async refresh(words: string) {
    const started = performance.now();
    const { item } = this;
    if (this.positioned || this.expired || item.failed || item.withdrawn || item.outcome || item.stoppedAtMs == null) return;
    sideDiveDiagnostic("voice.picture.refresh", { utterance: item.utterance }, this.trace);
    const view = await this.o.next(this.signal, this.trace);
    if (this.expired || item.failed || item.withdrawn || item.outcome || !this.preview?.waiting ||
        this.words !== words || !this.exact(words) || !view || !idle(view)) return;
    this.refreshed = { view, started };
    sideDiveDiagnostic("voice.picture.refreshed", { utterance: item.utterance,
      elapsedMs: Math.round(performance.now() - started) }, this.trace);
  }

  // Consume at most once. Never queue the desktop behind a speculative
  // capture. The authorized receiver still requires a separate fresh image.
  planningFrame(words: string, preview?: ScopePreview) {
    if (this.positioned) return;
    const saved = this.refreshed;
    this.refreshed = undefined;
    if (!saved || this.expired || !this.frame || !idle(this.frame) || !this.item.singleInput ||
        !preview?.waiting || preview !== this.preview || preview.words !== words || this.words !== words ||
        this.item.failed || this.item.withdrawn || (this.item.outcome && this.item.outcome !== "delegate") ||
        this.exact(words)?.displayCommand?.op !== this.item.singleInput) return;
    const { view, started } = saved;
    const layout = view.currentLayout();
    // Same local freshness budget as the post-navigation arrival image,
    // including time spent capturing. Fail closed on dropped input state.
    if (performance.now() - started > 500 || !layout || !idle(view) ||
        layout.revision !== view.layout.revision || layout.generation !== view.layout.generation ||
        layout.activeDisplayID !== view.layout.activeDisplayID ||
        view.layout.generation !== this.frame.layout.generation ||
        view.layout.activeDisplayID !== this.frame.layout.activeDisplayID ||
        view.boundary?.inputRevision !== this.frame.boundary?.inputRevision) return;
    return view;
  }

  // A separate voice decision can request a move to the first contact
  // point. A location or a read-only look never initiates this operation.
  private positioned?: { step: NativeStep; action: "click" | "drag" | "move"; receiver: ReceiverIdentity };
  get placement() { return this.positioned; }

  // Observe the live microphone independently of the text hypotheses.
  // A response describes only the first point. It cannot be claimed by
  // exact(), candidate() or take() as a click, drag, or final task.
  async listen(draft: VoiceDraft, version: () => number) {
    if (!draft.prefixAudio || !this.observing || draft.item !== this.item || !this.item.offersScope ||
        draft.previous?.length || draft.preceding?.length) return;
    const signal = AbortSignal.any([draft.signal, this.signal]);
    // listen() is registered in the same turn as capture, before next()
    // settles. The reader can start on the image alone. A locator that
    // supplies no reader (or fails) must not leave a pending listener.
    if (signal.aborted || this.offer || this.located) return;
    const contact = await new Promise<ContactReader | undefined>(resolve => {
      this.offer = resolve;
      const done = () => resolve(undefined);
      signal.addEventListener("abort", done, { once: true });
      void this.prepared.then(() => {
        signal.removeEventListener("abort", done);
        done();
      });
    });
    const desktop = this.frame;
    if (!desktop || !contact) return;
    let revision: number | undefined, acoustic: number | undefined;
    const current = () => !signal.aborted && this.o.available() && !this.positioned && !this.words &&
      this.item.stoppedAtMs == null && !this.item.failed && !this.item.withdrawn && !this.item.outcome &&
      !this.item.transcript && idle(desktop);
    if (!current()) return;
    this.hearing = true;
    let point: FirstContact | undefined;
    try {
      point = await contact(() => {
        if (!current()) return;
        revision = version();
        acoustic = draft.onset?.current();
        return draft.prefixAudio?.();
      }, signal);
    } finally {
      this.hearing = false;
      // Keep the newest text fallback if the optional acoustic reader
      // was unavailable or declined. No failed hypothesis is reused.
      if (this.skippedPartial && this.partial && current()) this.draft(this.partial.text);
    }
    const sameAudio = () => acoustic === draft.onset?.current();
    if (!point || revision == null || version() !== revision || !sameAudio() || !current()) return;
    const { action, x, y } = point;
    return { action, desktop, command: { op: "move" as const, x, y },
      current: () => version() === revision && sameAudio() && current(),
      record: (step: NativeStep, receiver: ReceiverIdentity) => {
        this.refreshed = undefined;
        this.positioned = { step, action, receiver };
      } };
  }

  async approach(text: string, action: "click" | "drag") {
    const partial = this.partial;
    if (!partial || partial.text !== text || !this.observing || !this.item.offersScope) return;
    if (!partial.match) await partial.pending;
    const match = partial.match;
    const command = match?.result.displayCommand;
    const desktop = this.frame;
    if (!desktop || !match) return;
    let point: readonly [number, number];
    if (action === "drag" && match.origin && !command) point = match.origin;
    else {
      if (command?.op !== action || command.cursor) return;
      point = command.op === "drag" ? command.from : [command.x, command.y];
    }
    const current = () => this.partial === partial && !partial.cancel.signal.aborted && !this.expired &&
      !this.positioned && !this.item.failed && !this.item.withdrawn && !this.item.outcome &&
      this.o.available() && idle(desktop) && (!this.item.transcript || this.exact(this.item.transcript) === match.result) &&
      (!this.reply || !this.settled);
    if (!current()) return;
    const [x, y] = point;
    return { desktop, command: { op: "move" as const, x, y }, current,
      record: (step: NativeStep, receiver: ReceiverIdentity) => {
        this.refreshed = undefined;
        this.positioned = { step, action, receiver };
      } };
  }

  private preview?: ScopePreview;
  start(words: string, preview?: ScopePreview) {
    if (this.words != null || this.signal.aborted || !words.startsWith(this.o.prefix)) return;
    this.words = words;
    this.preview = preview;
    if (this.partial && this.item.transcript === words) {
      const { text } = this.partial;
      const stem = sentence(text);
      // Lengths and terminator class only. Do not persist draft contents.
      sideDiveDiagnostic("voice.match.final", { utterance: this.item.utterance, chars: text.length,
        prefixChars: words.startsWith(stem) ? stem.length : 0,
        ending: text.endsWith("。") ? "ideographic" : text.endsWith(".") ? "period" : "none",
        matched: !!this.exact(words) }, this.trace);
      if (!words.startsWith(stem)) this.partial.cancel.abort();
    }
    // Do not queue another resolve for an already exact choice. A missing
    // or incompatible delegation still gets the full reader in take().
    if (preview?.waiting && this.exact(words)) {
      void this.refresh(words).catch(() => undefined);
      this.settled = true;
      return;
    }
    this.reply = this.read(words).catch(() => undefined).then(reply => {
      // A declined match cannot use a future voice hint. Start ordinary
      // interpretation immediately, while routing may still be in flight.
      if (!reply?.displayCommand && !this.signal.aborted) preview?.start();
      this.settled = true;
      return reply;
    });
  }
  private async read(words: string, delegated?: Request) {
    const plan = await this.prepared;
    const { item, available } = this.o;
    const action = this.action;
    const desktop = this.frame;
    if (!plan || !desktop || this.signal.aborted || !idle(desktop) || (!delegated && !available())) return;
    sideDiveDiagnostic("voice.picture.start", { channel: item.channel, utterance: item.utterance,
      action, speaking: item.stoppedAtMs == null, transcribed: !!item.transcript }, this.trace);
    let proposal: StreamItem | undefined;
    let tokens = 0;
    const request: Request = delegated ? { ...delegated, desktop, submissionID: this.trace, freshVisual: true } : {
      ...this.o.context(), instruction: words, voiceTranscript: words, fromVoice: true,
      submissionID: this.trace, guideOnly: false, desktop, displayHistory: [], freshVisual: true,
    };
    for await (const result of plan(request, this.signal)) {
      if (this.signal.aborted || !desktop.current()) return;
      tokens += result.tokens ?? 0;
      const command = result.displayCommand;
      if (!command) continue;
      if (proposal || (action !== "find" && action !== "observe" && command.op !== action) || displayConfirmation(command)) return;
      proposal = result;
    }
    if (proposal) {
      sideDiveDiagnostic("voice.picture.ready_action", { utterance: item.utterance, command: proposal.displayCommand?.op,
        speaking: item.stoppedAtMs == null, routed: !!item.outcome }, this.trace);
      return { ...proposal, tokens };
    }
  }

  // Observe the same proposal without claiming or cancelling it. If routing
  // wins, take() can still consume it through the regular desktop turn.
  async candidate(words: string) {
    if (words !== this.words || !this.reply) return;
    const command = (await this.reply)?.displayCommand;
    const desktop = this.frame;
    if (!this.expired && this.o.available() && desktop && idle(desktop) && command &&
        command.op === this.action && (command.op === "drag" || command.op === "click"))
      return { desktop, command, current: () => !this.expired && idle(desktop) };
  }

  // Claim at most once. A changing display is ordinary, including during
  // delegation. Never wait on a reply if the capture is already unusable.
  async take(request: Request, life: AbortSignal, handoff?: ScopePreview) {
    const before = this.frame, now = request.desktop;
    const placement = this.positioned;
    // An unfinished optional read must not serialize the ordinary planner.
    if (this.observing && (request.preferences.instructions.trim() || !this.ready || (!this.reply && !this.exact(request.instruction)) || !this.item.transcript ||
        this.item.transcript !== request.instruction || this.item.withdrawn)) {
      this.stop();
      return;
    }
    // The authenticated handoff precedes the router's turn-done event.
    // Recheck for withdrawal after the model reply, as for a normal read.
    clearTimeout(this.expiry);
    if (this.observing) {
      // The caller has now supplied a fresh frame and a task. Limit the
      // remaining match independently of how long the speaker talked.
      this.expiry = setTimeout(() => this.stop(), 1500);
      this.expiry.unref?.();
    }
    const finish = () => this.stop();
    life.addEventListener("abort", finish, { once: true });
    let adopted = false;
    const started = performance.now();
    let phase = "context";
    try {
      if (life.aborted || this.signal.aborted || !before || !now || !idle(before) || !idle(now) ||
          before.boundary?.inputRevision !== now.boundary?.inputRevision ||
          before.layout.generation !== now.layout.generation || before.layout.activeDisplayID !== now.layout.activeDisplayID ||
          !before.layout.size.every((n, i) => n === now.layout.size[i]) ||
          !this.matches(this.item, request.instruction) || (request.voiceTranscript != null &&
            request.voiceTranscript !== request.instruction) ||
          request.audioReading || request.precedingSpeech?.length || request.taskGuidance?.length ||
          (placement ? request.displayHistory?.length !== 1 || request.displayHistory[0] !== placement.step.row :
            !!request.displayHistory?.length || !!request.feedback) || request.displayReview || request.displayRecall ||
          request.canvasState?.selected?.visible || request.shortcuts?.length) return;
      // A visual search can start with typing. A preview has no authority
      // over the focused editor. Use a ready pointer if available, but
      // never queue a fresh editor decision behind an outstanding search.
      if ((this.action === "find" || this.action === "observe") && now.keyboardFocus?.kind === "editor" && !this.settled) {
        sideDiveDiagnostic("voice.picture.fresh_editor", { utterance: this.item.utterance }, request.submissionID);
        return;
      }
      // Only an authenticated, verbatim, single-action handoff can claim
      // a draft match. Never wait for a prediction. If the normal reader
      // already finished, its answer (including a refusal) takes priority.
      const canClaim = () => handoff?.waiting && handoff === this.preview && handoff.words === request.instruction &&
        request.voiceTranscript === request.instruction && (!this.reply || !this.settled) &&
        !this.signal.aborted && !this.item.failed && !this.item.withdrawn && !!this.item.singleInput;
      let candidate = canClaim() ? this.exact(request.instruction) : undefined;
      // The full reader is already running. A matching draft can finish
      // while we await it. Never start or wait for an extra prediction,
      // and always honour a completed full read, including a refusal.
      const partial = this.partial;
      if (!candidate && canClaim() && this.reply && partial?.pending && !partial.match && !partial.cancel.signal.aborted) {
        await Promise.race([this.reply, partial.pending]);
        if (this.partial === partial && !partial.cancel.signal.aborted && canClaim())
          candidate = this.exact(request.instruction);
      }
      phase = "reply";
      const fromDraft = candidate && candidate.displayCommand?.op === this.item.singleInput;
      const reply = fromDraft ? candidate :
        await (this.reply ?? this.read(request.instruction, request).catch(() => undefined));
      if (!reply?.displayCommand || this.signal.aborted || !idle(before) || !idle(now)) return;
      const command = reply.displayCommand;
      if (command.op !== "move" && command.op !== "click" && command.op !== "drag" && command.op !== "scroll") return;
      // Only accept the microphone's own explicit scope when the separate
      // visual reader independently selected exactly the same operation
      // and the selection covers the complete words. Recheck the live surface below.
      phase = "scope";
      if (this.observing && this.item.singleInput && this.item.singleInput !== command.op) return;
      const agreed = this.observing && handoff?.waiting && handoff === this.preview &&
        handoff.words === request.instruction && this.item.singleInput === command.op &&
        request.voiceTranscript === request.instruction;
      if (fromDraft && !agreed) return;
      if (this.observing && !agreed) {
        this.preview?.start();
        const scope = await Promise.race([this.preview?.scope, new Promise<undefined>(resolve => {
          if (this.signal.aborted) resolve(undefined);
          else this.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        })]);
        if (!scope || (scope.recipient && scope.recipient !== "assistant") ||
            scope.visualCondition || scope.singleInput !== command.op ||
            this.signal.aborted || !idle(before) || !idle(now)) return;
      }
      if (this.item.failed || this.item.withdrawn || (this.item.outcome && this.item.outcome !== "delegate") ||
          this.item.transcript && this.item.transcript !== request.instruction) return;
      phase = "view";
      const mapped = mapDisplayInput(command, before);
      if (!mapped || "peek" in mapped || !before.unchanged?.(now, mapped.points)) return;
      if (mapped.sampledPointer && (now.layout.cursorDisplayID !== before.layout.cursorDisplayID ||
          !mapped.sampledPointer.every((n, i) => n === now.layout.cursorPosition?.[i]))) return;
      // A movement receipt only identifies the initial contact. Use a
      // post-move observation and the same input epoch. Independently
      // map and authorize the new action, including its destination.
      if (placement) {
        const { step, action } = placement;
        const previous = step.row.command;
        phase = "placement";
        if (!agreed || (action !== "move" && command.op !== action) || previous.op !== "move" || step.row.result !== "sent" ||
            step.afterMs == null || (now.layout.displays.find(d => d.role === "main")?.captureTime ?? 0) <= step.afterMs) return;
        phase = "contact";
        const origin = [previous.x, previous.y] as const;
        const first = mapped.points[0];
        if (!first || !samePointerContact(before, now, origin, first)) return;
        if ((first[0] !== previous.x || first[1] !== previous.y) && !before.unchanged?.(now, [origin])) return;
      }
      if (agreed) {
        if (!handoff.waiting) return;
        handoff.start(command.op);
        if (fromDraft) sideDiveDiagnostic("voice.match.claim", { command: command.op,
          utterance: this.item.utterance }, request.submissionID);
        sideDiveDiagnostic("voice.scope.reused", { command: command.op, utterance: this.item.utterance }, request.submissionID);
      }
      adopted = true;
      return reply;
    } finally {
      life.removeEventListener("abort", finish);
      this.stop();
      if (before) sideDiveDiagnostic("voice.picture.claim", { adopted, ...(!adopted && { phase }),
        elapsedMs: Math.round(performance.now() - started), utterance: this.item.utterance }, request.submissionID);
    }
  }
}
