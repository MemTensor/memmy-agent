import { randomUUID } from "node:crypto";
import { ChatLead, type NavigationPort } from "./chat-lead.js";
import type { ManagedChatConnection } from "../model-platform/managed-model.js";
import type { DesktopObservation } from "./desktop-vision.js";
import { sideDiveDiagnostic } from "./diagnostics.js";
import { matchPendingControls } from "./display-command.js";
import { sameVideoDesktop } from "./desktop-picture.js";
import { byControl } from "./display-journal.js";
import { firstChatMessages } from "./display-planner.js";
import { transcriptInput, type SpeechInput } from "./live-input.js";
import type { Request } from "./model-protocol.js";
import type { VisibleLine } from "./watch.js";

// Only the SideDive speech adapter needs a tentative utterance scope.
export interface SpeechChatConnection extends ManagedChatConnection {
  forSpeech?(id: string, draft: string): ManagedChatConnection;
}

type Options = {
  navigation?: NavigationPort;
  connection(): SpeechChatConnection | undefined;
  next(signal: AbortSignal, id: string): Promise<DesktopObservation | undefined>;
  context(text: string, desktop: DesktopObservation): Request;
};

export type PreparedChat = (model: ManagedChatConnection, payload: unknown[], fast: boolean,
  signal: AbortSignal) => Promise<Response> | undefined;

function idle(view: DesktopObservation) {
  return !view.inspection && !!view.image && view.current() && view.boundary?.inputRevision != null &&
    view.boundary.keysDown === false && view.boundary.buttonsDown === false;
}

// Predict only a possible ASR endpoint. Never change the submitted words or
// loosen equality: even a different terminal mark invalidates the whole read.
function forecast(text: string) {
  return /\p{Script=Han}$/u.test(text) ? text + "。" : text;
}

type Candidate = {
  controller: AbortController;
  timer?: NodeJS.Timeout;
  take?: (view: DesktopObservation) => PreparedChat | undefined;
  claimed?: boolean;
};

// An utterance owns at most one ordinary endpoint read. A changed hypothesis after
// a pause can replace it once. Each read owns its own timer, body and
// controller, including when the provider ignores cancellation.
// The body stays unopened
// until the regular planner presents the exact same request after seal().
// Only the independent live-clause reader can request a navigation ticket.
export class ChatSpeech implements SpeechInput {
  readonly transcriptOnly = true;
  readonly id = randomUUID();
  private readonly binding = transcriptInput();
  private pending?: Candidate;
  private attempts = 0;
  private closed = false;
  private waiting = false;
  private onset?: {
    chat: SpeechChatConnection;
    lifetime: AbortController;
    view?: DesktopObservation;
    lines?: readonly VisibleLine[];
  };
  private text?: string;
  private sealed?: string;

  readonly lead?: ChatLead;
  constructor(private readonly o: Options) {
    if (o.navigation) this.lead = new ChatLead(this.id, o.navigation, () => {
      const chat = this.onset?.chat;
      return chat && !this.waiting && !this.closed && o.connection() === chat ? chat : undefined;
    }, (text, view) => {
      if (this.sameSurface(view)?.image !== view.image) return;
      const request = o.context(text, view);
      request.controlWords = this.controlWords(view) ?? request.controlWords;
      return request;
    });
  }
  // This adapter never consumes audio. The first confirmed microphone
  // packet starts local perception only. It cannot start an HTTP read,
  // register a task or publish the image to history.
  push() {
    if (this.closed || this.onset) return;
    const chat = this.o.connection();
    if (!chat) return;
    const lifetime = new AbortController();
    this.onset = { chat, lifetime };
    void this.readOnset(this.onset).catch(() => {});
  }
  private async readOnset(onset: NonNullable<ChatSpeech["onset"]>) {
    const { signal } = onset.lifetime;
    const view = await this.o.next(signal, this.id);
    if (signal.aborted || !view || !idle(view) || onset.chat !== this.o.connection()) return;
    onset.view = view;
    if (!view.controlHints?.length || !view.readVisible) return;
    const lines = await view.readVisible();
    if (!signal.aborted && view.current()) onset.lines = lines;
  }
  private sameSurface(view: DesktopObservation) {
    const onset = this.onset, source = onset?.view;
    if (!source || !idle(view) || !source.current() || !!source.hostWindowIncluded !== !!view.hostWindowIncluded ||
        source.boundary?.inputRevision !== view.boundary?.inputRevision ||
        source.layout.generation !== view.layout.generation ||
        source.layout.activeDisplayID !== view.layout.activeDisplayID || !sameVideoDesktop(source.layout, view.layout))
      return;
    return source;
  }
  controlWords(view: DesktopObservation) {
    const lines = this.onset?.lines;
    if (!lines?.length || this.sameSurface(view)?.image !== view.image) return;
    // Use the current control geometry even on byte-identical images.
    return byControl(view, lines);
  }
  private differentPicture(view: DesktopObservation) {
    const before = this.sameSurface(view);
    return before && before.image !== view.image ? { image: before.image } : undefined;
  }
  // Never give the planner a live handle, layout, pointer or input
  // revision for a previous screen. Release the capture on handoff.
  takePicture(view: DesktopObservation) {
    if (!this.sealed) return;
    const picture = this.differentPicture(view);
    this.onset = undefined;
    return picture;
  }
  liveTranscript(text: string, current: () => boolean) {
    if (!this.closed && !this.waiting && this.onset?.chat === this.o.connection())
      this.lead?.update(text, current);
  }
  get preparingSequence() { return this.lead?.continuing === true; }
  get ownsDelivery() { return this.lead?.spent === true; }
  resume() {
    if (this.closed) return;
    this.lead?.reset();
    this.cancel("speech");
  }
  awaitingTranscript(pending: boolean) {
    this.waiting = pending;
    if (pending) this.resume();
  }

  prepareTranscript(text: string, phase: "quiet" | "final" | "update") {
    if (this.closed || this.waiting) return;
    if (phase !== "update") this.lead?.reset();
    if (this.lead?.spent) return;
    const draft = phase === "final" ? text : forecast(text);
    if (this.text === draft) return;
    this.cancel("transcript");
    if (phase === "update" || !draft || this.attempts >= 2) return;
    this.text = draft;
    this.attempts++;
    const read: Candidate = { controller: new AbortController() };
    this.pending = read;
    read.timer = setTimeout(() => this.cancel("expired", read), 3000);
    read.timer.unref?.();
    void this.start(read, draft, phase).catch(() => this.cancel("unavailable", read));
  }

  private async start(read: Candidate, text: string, phase: string) {
    const { controller } = read, { signal } = controller;
    const chat = this.o.connection();
    if (!chat) return this.cancel("unavailable", read);
    const frame = await this.o.next(signal, this.id);
    if (signal.aborted || this.closed || !frame || !idle(frame) || this.o.connection() !== chat)
      return this.cancel("unavailable", read);
    if (this.onset && this.onset.chat !== chat) this.onset = undefined;
    // A changing screen needs temporal evidence. Only the confirmed
    // request may include the older image, so skip the single-image draft.
    if (this.differentPicture(frame)) return this.cancel("motion", read);
    const query = this.o.context(text, frame);
    query.controlWords = this.controlWords(frame) ?? query.controlWords;
    const fast = !query.preferences.thinkingEnabled;
    // Freeze any late-bound context (e.g. approved preferences). The
    // fingerprint must describe exactly what goes onto the wire.
    const expected = JSON.stringify(firstChatMessages(query));
    const started = performance.now();
    const scoped = chat.forSpeech?.(this.id, text) ?? chat;
    const response = scoped.completions(JSON.parse(expected), fast, signal, "json_object");
    sideDiveDiagnostic("voice.chat.start", { phase, attempt: this.attempts }, this.id);
    void response.then(value => {
      if (read.claimed) return;
      const release = () => { void value.body?.cancel().catch(() => {}); };
      if (signal.aborted) release();
      else signal.addEventListener("abort", release, { once: true });
    }, () => this.cancel("unavailable", read));
    read.take = view => {
      if (!idle(view) || !frame.current() || frame.image !== view.image ||
          view.boundary?.inputRevision !== frame.boundary?.inputRevision ||
          view.layout.generation !== frame.layout.generation ||
          view.layout.topology !== frame.layout.topology ||
          view.layout.activeDisplayID !== frame.layout.activeDisplayID) return this.cancel("screen", read);
      matchPendingControls(frame, view);
      return (model, payload, mode, active) => {
        if (read.claimed || active.aborted || signal.aborted) return;
        if (chat !== model || fast !== mode || !idle(view) || JSON.stringify(payload) !== expected)
          return this.cancel("request", read);
        read.claimed = true;
        clearTimeout(read.timer);
        this.pending = undefined;
        active.addEventListener("abort", () => controller.abort(), { once: true });
        sideDiveDiagnostic("voice.chat.reuse", { overlapMs: Math.round(performance.now() - started) }, this.id);
        return response;
      };
    };
  }

  seal(final?: string) {
    if (this.closed) return;
    this.closed = true;
    this.lead?.seal();
    this.onset?.lifetime.abort();
    if (this.onset && this.o.connection() !== this.onset.chat) this.onset = undefined;
    this.sealed = this.binding.seal(final);
    if (!this.sealed || final !== this.text || !this.pending?.take || !this.o.connection()) this.cancel("unconfirmed");
    return this.sealed;
  }
  owns(id?: string) {
    return !!id && id === this.sealed;
  }
  offer(view: DesktopObservation) {
    return this.sealed ? this.pending?.take?.(view) : undefined;
  }
  private cancel(reason: string, read = this.pending): undefined {
    if (!read || read !== this.pending) return;
    this.pending = undefined;
    clearTimeout(read.timer);
    read.controller.abort();
    if (read.take) sideDiveDiagnostic("voice.chat.discard", { reason }, this.id);
  }
  discard() {
    this.closed = true;
    this.sealed = undefined;
    this.lead?.seal();
    this.onset?.lifetime.abort();
    this.onset = undefined;
    this.binding.discard();
    this.cancel("discarded");
  }
}
