import { addDisplayMarks, displayMarks } from "./display-marks.js";
import { sameVideoDesktop } from "./desktop-picture.js";
import { ScreenChanges } from "./screen-changes.js";
import { nextBatchInput, type PendingBatch } from "./display-batch.js";
import { transcriptInput, type ListeningFailure, type SpokenWindow } from "./live-input.js";
import { Changed } from "./live-session.js";
import { randomUUID } from "node:crypto";
import { waitForTranscripts, type VoiceDraft, type VoiceItem } from "../model-platform/qwen-live.js";
import type { desktopInterpretation, SpokenRequest } from "./voice-interpretation.js";
import { chatSteering, SpeechGate, type ReadSteering, type Steering } from "./voice-steering.js";
import { TaskBrief, prepareScope, type ScopePreview, type ScopeReader } from "./task-brief.js";
import { SpeechPicture } from "./speech-picture.js";
import { ChatSpeech, type SpeechChatConnection } from "./chat-speech.js";
import { dialogueLimit } from "./preferences.js";
import { SpeechLead, gestureWords } from "./speech-lead.js";
import { setTimeout as delay } from "node:timers/promises";
import { scrollPanePixels } from "./desktop-picture.js";
import type { DesktopObservation } from "./desktop-vision.js";
import { dialoguePage, priorDialogue } from "./display-context.js";
import { hasInputBoundary, inputHeld, inputScope } from "./input-boundary.js";
import { DisplayJournal, type RecalledFrame } from "./display-journal.js";
import { reviewSource, nativeStep, type NativeStep, type ScrollPane, displayObservation, displayProof, displayConfirmation, mapDisplayInput,
  commandScreen, pointSource, wheelDirection, wheelFeedback, commandGrid, referencesObservation, observedTargetPresent,
  type DisplayCommand, type DisplayHistory } from "./display-command.js";
import type { DisplayPort, DisplayResult, EditorMark, ReceiverIdentity } from "./display-input.js";
import { InterruptedDisplayRead, ModelError, type Request, type StreamItem } from "./model-protocol.js";
import type { FrameNotice } from "./watch.js";
import { sideDiveDiagnostic, sideDiveErrorFields, voiceRequestTrace, voiceEvidence } from "./diagnostics.js";

import { Halt, pauseTime, PanelSession, type PanelOptions, type PanelOwner, type PanelRun as Run } from "./panel-session.js";

export interface SessionOptions extends PanelOptions {
  display: DisplayPort;
  submitted?(id: string, text: string): void;
  speechChat?(): SpeechChatConnection | undefined;
  steerSpeech?: ReadSteering;
  scopeReader?: ScopeReader;
  locateScene?: import("./speech-picture.js").PreparePicture;
  planSpeechPicture?: import("./speech-picture.js").PreparePicture;
  chooseNavigation?: import("./voice-navigation.js").ChooseNavigation;
  reviewDisplayResult?: boolean;
  prepareReview?(submissionID: string, source: ReturnType<typeof reviewSource>): void;
  interpretDesktop?: Pick<ReturnType<typeof desktopInterpretation>, "reconcile"> &
    Partial<Pick<ReturnType<typeof desktopInterpretation>, "source">>;
}

type PaneObservation = ScrollPane & { view: DesktopObservation };

// A detailed inspection can replace the pixel grid without any new input.
// Show only an area for reorientation, never a point or an adjusted command.
// Retire it if the display, physical input or sampled pane pixels changed.
function inspectedPane(previous: PaneObservation, now: DesktopObservation) {
  const { view } = previous;
  const before = view.layout, after = now.layout;
  if (!now.inspection || !view.current() || !now.current() ||
      before.activeDisplayID !== after.activeDisplayID || before.generation !== after.generation ||
      before.size.every((value, i) => value === after.size[i]) ||
      view.boundary?.inputRevision == null || view.boundary.inputRevision !== now.boundary?.inputRevision ||
      now.boundary.buttonsDown !== false || now.boundary.keysDown !== false) return;
  const area = scrollPanePixels(after, previous.bounds, previous.point);
  if (!area) return;
  const [left, top, right, bottom] = area;
  const samples = [0.25, 0.5, 0.75].map(t =>
    [Math.round(left + t * (right - left)), Math.round(top + t * (bottom - top))] as const);
  if (view.unchanged?.(now, samples, { compareResolutions: true })) return area;
}

type Arrival = {
  item: Readonly<VoiceItem>;
  step: NativeStep;
  read: Promise<DesktopObservation | undefined>;
  cancel: AbortController;
  signal: AbortSignal;
};

// The live host has a single model-directed desktop protocol. No app,
// content, wording, model outage or unavailable frame selects another one.
export class SideDiveSession extends PanelSession<SessionOptions, PanelOwner> {
  private readonly evidence = new DisplayJournal();
  private readonly editors = new Map<string, EditorMark>();
  protected get journal() { return this.evidence; }

  private readonly leads = new WeakMap<VoiceItem, SpeechLead>();
  private leading?: SpeechLead;
  private intent?: { item: Readonly<VoiceItem>; preview: ScopePreview };
  private intentTimer?: NodeJS.Timeout;

  private arrival?: Arrival;
  private picture?: SpeechPicture;
  private chatSpeech?: ChatSpeech;
  private readonly guidance = new WeakMap<Run, { controller: AbortController; spoken: string }>();
  private readonly pausedReads = new WeakMap<Run, AbortController>();

  // An existing chat task can still receive a correction or a question
  // while paused. Finishing recognition must not authorize dispatch.
  get hasChatVoiceTask() {
    const r = this.run;
    return !!r && this.activeSpeech.has(r) && !this.o.steerSpeech &&
      !r.draft && !this.editingMenu && !this.review;
  }

  // Until the recognizer has words, hold input without invalidating the
  // current plan or a pending interpretation of earlier speech.
  get canDeferVoiceInterruption() {
    const r = this.run;
    return !!r && this.hasChatVoiceTask && !r.pending && (!r.speech || this.guidance.has(r));
  }

  protected override pauseForSpeech(r: Run) {
    // Both an onset and a transcript can be the first evidence of new
    // speech. A final can arrive alone. Keep the prior sealed words for
    // the next read, but revoke its decision before the submission delay.
    this.guidance.get(r)?.controller.abort();
    const gate = this.activeSpeech.get(r);
    if (gate?.recognizing) return;
    // Keep an ordinary read in flight until we know if the user is
    // changing the task. Reserved and admitted operations, reviews and
    // real-time sessions retain their original interruption boundaries.
    if (gate && this.canDeferVoiceInterruption && !r.speech && !r.dirty && !r.actionScope &&
        !r.countdown && !r.canvas && !r.live.awaitingAuthorization) {
      gate.recognize(true);
      sideDiveDiagnostic("session.speech_hold", {}, r.submissionID);
      return;
    }
    super.pauseForSpeech(r);
  }

  protected override pauseUntilResumed(r: Run) {
    // A lost microphone hold or a manual pause invalidates any earlier
    // decision that could resume or replace this run.
    this.guidance.get(r)?.controller.abort();
    super.pauseUntilResumed(r);
  }

  private retireGuidance(withdrawn = false, keepPausedReads = false) {
    const r = this.run;
    if (!r) return;
    if (!keepPausedReads) {
      this.pausedReads.get(r)?.abort();
      this.pausedReads.delete(r);
    }
    const pending = this.guidance.get(r);
    const gate = this.activeSpeech.get(r);
    if (gate?.recognizing) {
      // Only a true withdrawal with no earlier unclassified words can
      // release the plan. A lost recognizer or takeover stays paused.
      if (!withdrawn || pending) this.pauseUntilResumed(r);
      gate.recognize(false);
    }
    if (!pending) return;
    this.guidance.delete(r);
    pending.controller.abort();
    if (r.speech === "recognizing") super.partial("", "replaced");
  }

  override partial(text: string, state: boolean | "replaced" | "unclear" = false) {
    // An abandoned continuation must not release an unclassified correction.
    const ended = !text.trim() && state !== true;
    const r = this.run;
    const sealed = ended && state !== "replaced" && r ? this.guidance.get(r) : undefined;
    if (ended) this.retireGuidance(state === false, state !== "replaced");
    super.partial(text, state);
    // A later burst can invalidate a read without ever supplying a new
    // final. Keep the pause. Classify only the earlier sealed words once
    // against the paused task, without replaying any audio or submission.
    if (!sealed || !r || r !== this.run || r.speech !== "manual" ||
        !this.hasChatVoiceTask || !this.panel.listening || this.closed) return;
    const gate = this.activeSpeech.get(r)!;
    // Another noisy segment cannot cancel this read or join the old
    // words to a later, independent resume. Takeover still retires both.
    const controller = this.pausedReads.get(r) ?? new AbortController();
    this.pausedReads.set(r, controller);
    const signal = AbortSignal.any([r.controller.signal, controller.signal]);
    void gate.route(() => this.steer(r, gate, { instruction: sealed.spoken }, signal, undefined, true));
  }

  override resume(discardUnfinishedSpeech?: () => void) {
    if (this.run && !this.editingMenu && !this.run.draft && !this.panel.partial &&
        this.activeSpeech.get(this.run)?.recognizing) this.retireGuidance();
    super.resume(() => {
      this.retireGuidance();
      discardUnfinishedSpeech?.();
    });
  }

  override draft(hasText: boolean, text = "") {
    if (hasText) this.retireGuidance();
    super.draft(hasText, text);
  }

  private discardSpeechRead() {
    this.retireGuidance();
    this.chatSpeech?.discard();
    this.chatSpeech = undefined;
    clearTimeout(this.intentTimer);
    this.picture?.stop();
    this.picture = undefined;
    this.intent?.preview.cancel();
    this.intent = undefined;
  }

  override menu(open: boolean) {
    if (open) {
      this.leading?.seal();
      this.leading = undefined;
      this.heard = undefined;
      this.discardSpeechRead();
    }
    super.menu(open);
  }

  override input(kind: keyof typeof pauseTime, notice = this.o.feed.input) {
    // A confirmed utterance is independent of the speculative picture.
    // Keep only its meaning across plain movement. The normal input
    // barrier still sees every event and invalidates stale actions.
    if (kind !== "motion" || notice?.kind !== kind || !hasInputBoundary(notice) ||
        notice.motionAt == null || notice.motionAt !== notice.inputAt || inputHeld(notice))
      this.retireGuidance();
    this.chatSpeech?.discard();
    this.chatSpeech = undefined;
    super.input(kind, notice);
  }

  override listening(enabled: boolean, reason?: ListeningFailure) {
    if (!enabled) {
      this.leading?.seal();
      this.leading = undefined;
      this.heard = undefined;
      this.discardSpeechRead();
      this.dropArrival();
    }
    super.listening(enabled, reason);
  }

  private readScope(item: Readonly<VoiceItem>, words: string, signal: AbortSignal, draftOnly = false) {
    const classify = this.o.scopeReader?.classify;
    if (!classify || !words.trim() || item.outcome || item.failed || signal.aborted) return;
    if (this.intent?.item !== item || this.intent.preview.words !== words) {
      this.intent?.preview.cancel();
      const waitForHandoff = !draftOnly && item.offersScope && item.transcript === words &&
        this.picture?.observing && this.picture.item === item && this.picture.ready;
      this.intent = { item, preview: prepareScope(classify, words, signal, waitForHandoff) };
      sideDiveDiagnostic("voice.scope.prepare", { utterance: item.utterance, chars: words.length,
        duringSpeech: item.stoppedAtMs == null, pending: !!waitForHandoff }, item.channel);
    }
    const picture = this.picture;
    if (!draftOnly && picture?.matches(item, words))
      picture.start(words, this.intent.preview);
  }

  private dropArrival() {
    this.arrival?.cancel.abort();
    this.arrival = undefined;
  }

  // VAD stopped after a completed navigation. Read the resulting desktop
  // locally while audio routing and final transcription are settling.
  // Never start on a candidate, a failed event or a mere mention. No picture
  // leaves this reader until the corresponding task is actually delegated.
  private readArrival(item: Readonly<VoiceItem>, life: AbortSignal) {
    if (this.arrival && (this.arrival.item !== item || item.failed ||
        item.outcome && item.outcome !== "delegate")) this.dropArrival();
    if (item.outcome || item.failed || item.stoppedAtMs == null || life.aborted || this.run || this.closed ||
        !this.panel.listening || this.panel.canResume || this.editingMenu || this.review || this.o.current?.() === false) return;
    const lead = this.leads.get(item);
    const step = lead?.steps.at(-1);
    if (!lead || !step || step.row.result !== "sent" || step.afterMs == null || this.arrival?.step === step) return;
    this.dropArrival();
    const cancel = new AbortController();
    const signal = AbortSignal.any([life, cancel.signal]);
    const read = this.o.display.next(signal, lead.trace, undefined, false, undefined, step.afterMs).then(view => {
      if (signal.aborted || !view?.current() || view.inspection ||
          (view.layout.displays.find(d => d.role === "main")?.captureTime ?? 0) <= step.afterMs!) return;
      // Start the same per-observation read used by the journal. This
      // promise is deliberately off the critical path of the handoff.
      void this.journal.currentText(view, signal).catch(() => {});
      return view;
    }).catch(() => undefined);
    this.arrival = { item, step, read, cancel, signal };
    // Do not keep a stale snapshot through a slow or missing delegation.
    // One normal voice sampling interval, measured after capture.
    void read.then(() => {
      if (this.arrival?.read !== read) return;
      setTimeout(() => { if (this.arrival?.read === read) this.dropArrival(); }, 500).unref?.();
    });
  }

  prepareSpeech(item: Readonly<VoiceItem>, signal: AbortSignal) {
    const reader = this.leads.get(item);
    if (item.withdrawn) {
      reader?.seal();
      if (reader && reader === this.leading) {
        this.leading = undefined;
        this.heard = undefined;
      }
      if (this.picture?.item === item || this.intent?.item === item) this.discardSpeechRead();
      if (this.arrival?.item === item) this.dropArrival();
      return;
    }
    // A scene reader has its own transport. Overlap the empty display
    // handshake with the last part of routing, without sampling the screen
    // again, sending a draft, or waiting for a speculative decision.
    if (reader && reader === this.leading && !reader.locating && item.stoppedAtMs != null &&
        item.transcript && !item.failed && !item.outcome && !this.run && !this.closed &&
        !signal.aborted && this.panel.listening && !this.panel.canResume && !this.review && !this.editingMenu &&
        this.picture?.observing && this.picture.item === item)
      this.o.prepareRealtime?.("handoff");
    if (item.stoppedAtMs != null && !item.transcript && !item.failed && !item.outcome &&
        this.picture?.observing && this.picture.item === item && !this.picture.expired && !this.intent)
      this.o.scopeReader?.warmScope?.(this.picture.lifetime);
    if (this.run && item.stoppedAtMs != null && item.transcript && !item.failed && !item.outcome &&
        !signal.aborted && !this.closed && this.panel.listening)
      this.o.steerSpeech?.warmSteering?.(AbortSignal.any([signal, this.run.controller.signal]));
    this.readArrival(item, signal);
    const newSpeech = !reader && !item.failed && !item.outcome && !item.transcript && item.stoppedAtMs == null;
    if (this.leading && (newSpeech || (reader === this.leading && (item.failed || item.outcome)))) {
      this.leading.seal();
      this.leading = undefined;
      this.heard = undefined;
    } else if (reader && item.transcript) reader.transcribed();
    if (this.picture && (this.picture.item !== item || item.failed ||
        item.outcome && item.outcome !== "delegate" || item.transcript && !this.picture.matches(item, item.transcript)))
      this.discardSpeechRead();
    const current = this.intent;
    if (item.outcome) {
      if (current?.item === item && item.outcome !== "delegate") this.discardSpeechRead();
      return;
    }
    // The endpoint may arrive before the final ASR. Keep a pending
    // read until the text is known, without treating it as a request.
    if (current?.item === item && !item.failed &&
        (!item.transcript || current.preview.words === item.transcript)) {
      if (item.transcript && item.stoppedAtMs != null && this.picture?.matches(item, item.transcript))
        this.picture.start(item.transcript, current.preview);
      return;
    }
    current?.preview.cancel();
    this.intent = undefined;
    if (item.failed || !item.transcript || item.stoppedAtMs == null || !this.o.scopeReader?.classify || signal.aborted ||
        this.run || this.closed || !this.panel.listening || this.panel.canResume ||
        this.editingMenu || this.review || this.o.current?.() === false) return;
    this.readScope(item, item.transcript, signal);
  }
  private heard?: AbortSignal;
  private ingress = 0;
  private readonly activeSpeech = new WeakMap<Run, SpeechGate>();
  get ownsVoiceTask() { return !!this.o.steerSpeech; }

  override voiceStatus(attention = false, source?: "task_question") {
    const r = this.run;
    const gate = !attention && r && this.activeSpeech.get(r);
    if (gate) {
      const progress = gate.progress(this.o.en);
      if (this.voiceReply(progress, source) === "during_task") {
        sideDiveDiagnostic("voice.status", { activeTask: true, outcome: "running",
          nativeReceipts: r.displayReceipts }, r.submissionID);
        return progress;
      }
    }
    return super.voiceStatus(attention);
  }

  private async steer(r: Run, gate: SpeechGate, spoken: SpokenRequest, signal: AbortSignal, microphone?: VoiceItem,
      rechecking = false) {
    const current = () => this.run === r && !signal.aborted && !microphone?.withdrawn && !this.closed &&
      this.panel.listening && this.o.current?.() !== false;
    if (!current()) return;
    const start = performance.now();
    let mode: Steering = "unclear";
    let reply: string | undefined;
    try {
      const decision = await gate.read({
        ...gate.taskContext(this.o.steerSpeech ? r.instruction : undefined),
        ...(!this.o.steerSpeech && { recent: [] }),
        spoken: spoken.instruction, alternative: spoken.audioReading, ...gate.evidence(),
        paused: !(this.guidance.has(r) && r.speech === "recognizing") && (!!r.speech || this.panel.phase === "paused"),
        provisional: false,
      }, signal);
      mode = typeof decision === "string" ? decision : decision.mode;
      if (typeof decision !== "string") reply = decision.answer;
    } catch (error) {
      if (current()) sideDiveDiagnostic("session.guidance_unavailable", sideDiveErrorFields(error), r.submissionID);
    }
    // Resuming or changing owners could bypass a second utterance's
    // input barrier. New words revoke the read, an empty endpoint releases it.
    if (!rechecking && (mode === "resume" || mode === "replace") && this.guidance.has(r) && r.voiceInput)
      await gate.waitForInput(signal);
    if (!current()) return;
    // A transcript temporarily paused the operator. The gate still owns
    // dispatch while we apply this decision. Never release a manual pause.
    if (!rechecking && this.guidance.delete(r)) {
      gate.recognize(false);
      if (r.speech === "recognizing") {
        super.partial("");
        if (mode === "progress" || mode === "attention" || mode === "encouragement")
          this.update({ phase: "looking", caption: this.words.lookingAtScreen, canResume: false });
      }
    }
    sideDiveDiagnostic("session.guidance", {
      mode, elapsedMs: Math.round(performance.now() - start), nativeReceipts: r.displayReceipts,
      ...(rechecking && { rechecking: true }),
      ...(reply && { hasAnswer: true }),
    }, r.submissionID);
    // A read recovered from before an interruption can answer a question
    // or preserve an edit. It cannot authorize a new task or lift the pause.
    if (rechecking && mode !== "progress" && mode !== "attention" && mode !== "amend") return;
    switch (mode) {
      case "replace": return "replace" as const;
      case "background": return;
      case "progress":
        if (!reply) this.voiceStatus(false, "task_question");
        else if (this.voiceReply(reply, "task_question") === "during_task") gate.answered(spoken.instruction, reply);
        return;
      case "attention": this.voiceStatus(true); return;
      case "encouragement":
        if (r.speech || this.panel.phase === "paused") {
          this.voiceStatus();
        } else {
          this.voiceReply(this.o.en ? "I hear you. I’m still working." : "听得见，正在继续处理");
        }
        return;
      case "pause": case "resume": case "stop": case "hangup":
        this.voiceControl(mode);
        return;
      case "unclear":
        // An unclear correction cannot authorize the pending input.
        this.pauseUntilResumed(r);
        if (this.run === r) this.update({ caption: this.o.en ? "Please repeat your last instruction" : "没听清刚才的要求，请再说一遍" });
        return;
      case "amend":
        // Keep the task, its delivered operations and their observation
        // IDs. Retire only unsent proposals. A dispatched native event
        // must finish and be journalled before the next decision.
        gate.amend(spoken.instruction, spoken.audioReading);
        r.instruction += "\n" + spoken.instruction;
        this.note("user", spoken.instruction);
        if (!r.pending && !r.actionScope && !r.dirty && !r.speech && !r.canvas && !this.review) {
          r.dirty = true;
          r.revision++;
          r.live.invalidate();
        }
        return;
    }
  }

  voiceDraft(value: VoiceDraft, signal: AbortSignal) {
    if (value.item.withdrawn || value.signal.aborted || signal.aborted || this.closed || !this.panel.listening ||
        this.editingMenu || this.review || this.o.current?.() === false) return;
    clearTimeout(this.intentTimer);
    // A provisional task reading has no authority to lock the scene.
    // Replace it on any rewrite, including an appended negation.
    if (this.intent && (this.intent.item !== value.item || this.intent.preview.words !== value.text ||
        value.previous?.length || value.preceding?.length)) {
      this.intent.preview.cancel();
      this.intent = undefined;
    }
    if (this.picture && (value.previous?.length || !this.picture.matches(value.item, value.text)))
      this.discardSpeechRead();
    if (this.arrival && this.arrival.item !== value.item) this.dropArrival();
    if (this.heard !== value.signal) {
      this.heard = value.signal;
      this.leading?.seal();
      this.leading = undefined;
      value.signal.addEventListener("abort", () => {
        if (this.heard !== value.signal) return;
        clearTimeout(this.intentTimer);
        if (value.item.stoppedAtMs != null && this.leading && this.o.planSpeechPicture &&
            !signal.aborted && !value.item.failed && !value.item.outcome) {
          this.leading.endpoint();
        } else {
          this.heard = undefined;
          if (value.item.stoppedAtMs == null && this.picture?.item === value.item) this.discardSpeechRead();
          this.leading?.seal();
          this.leading = undefined;
        }
        if (this.panel.heard) this.update({ heard: undefined });
      }, { once: true });
    }
    this.update({ heard: value.text || undefined, repeatSpeech: undefined });
    if (this.run) {
      this.activeSpeech.get(this.run)?.preview(value, this.run.instruction);
      return;
    }
    const available = () => this.heard === value.signal && !signal.aborted && !this.run &&
      !this.closed && this.panel.listening && !this.panel.canResume && !this.review &&
      !this.editingMenu && this.o.current?.() !== false;
    if (!available() || !this.o.chooseNavigation) return;
    // Provider VAD segments are not task boundaries. Join only the
    // unresolved tail of this speech chain. If the recognizer has not
    // finished a prior clause yet, it might contain the governing request.
    const previous = value.previous ?? [];
    let offset = previous.length;
    while (offset && !this.leads.get(previous[offset - 1])?.consumed) offset--;
    const unhandled = previous.slice(offset);
    if (unhandled.some(item => !item.transcript)) return;
    const prior = unhandled.map(item => item.transcript).join("\n");
    let lead = this.leads.get(value.item);
    const observe = (plan: NonNullable<SessionOptions["planSpeechPicture"]>,
        action: SpeechPicture["action"], prefix: string) => new SpeechPicture({
      item: value.item, prefix, action, life: signal, plan,
      available: () => available() && !value.item.failed && !value.item.withdrawn && !value.item.outcome &&
        !lead?.consumed && !lead?.locating && !this.o.canvases?.state?.()?.selected?.visible,
      next: (...args) => this.o.display.next(...args),
      context: () => ({ conversation: this.history.slice(), preferences: this.o.preferences(),
        en: this.o.en, directReview: this.o.reviewDisplayResult }),
    });
    if (!lead) {
      const locate = !this.o.preferences().instructions.trim() && (value.prefixAudio || value.text.trim()) && !previous.length &&
        !value.preceding?.length && !value.item.failed && !value.item.withdrawn && !value.item.outcome &&
        value.item.stoppedAtMs == null && !this.o.canvases?.state?.()?.selected?.visible && this.o.locateScene;
      // A live visual reader replaces the empty display connection.
      // Do not reserve two provider sessions for the same observation.
      if (!locate) this.o.prepareRealtime?.("voice");
      lead = new SpeechLead({
        signal, current: available, choose: this.o.chooseNavigation, display: this.o.display, plan: (...args) => this.o.plan(...args),
        context: () => ({ preferences: this.o.preferences(), en: this.o.en, conversation: this.history.slice() }),
        acquire: trace => available() ? this.runtime.acquireNavigation(trace) : undefined,
        approach: async (draft, action) => {
          const picture = this.picture;
          const same = () => available() && this.picture === picture && !this.o.preferences().instructions.trim() &&
            !this.o.canvases?.state?.()?.selected?.visible;
          if (!same() || !picture || picture.item !== draft.item || !picture.observing) return;
          const position = await picture.approach(draft.text, action);
          if (position && same()) return { ...position, current: () => same() && position.current() };
        },
        candidate: async (draft, action) => {
          const picture = this.picture;
          if (!available() || !picture || picture.action !== action || !picture.matches(draft.item, draft.text) ||
              this.o.canvases?.state?.()?.selected?.visible || draft.item.failed || draft.item.outcome) return;
          // An unstable navigation reply cannot spend the one full
          // visual read or replace a newer draft's object selection.
          if (picture.observing && draft.item.offersScope &&
              (draft.item.transcript ? draft.item.transcript !== draft.text :
                draft.stable < gestureWords(draft.text).length || this.panel.heard !== draft.text)) return;
          this.readScope(draft.item, draft.text, signal);
          const preview = this.intent?.preview;
          if (!preview || preview.words !== draft.text) return;
          preview.start();
          const [scope, result] = await Promise.all([preview.scope, picture.candidate(draft.text)]);
          // Scope can veto incompatible work, but can never authorize an input.
          if (!scope || (scope.recipient && scope.recipient !== "assistant") || scope.singleInput !== action || scope.visualCondition ||
              !result || !available() || this.picture !== picture || this.intent?.preview !== preview) return;
          return { ...result, current: () => result.current() && this.picture === picture &&
            this.intent?.preview === preview && !this.o.canvases?.state?.()?.selected?.visible };
        },
        look: (draft, intent) => {
          if (!this.o.planSpeechPicture || !available() || draft.previous?.length ||
              draft.preceding?.length || draft.item.outcome || draft.item.failed) return;
          // Only a terminal ASR full stop can be provisional here.
          // A prefix can schedule a read, never authorize a gesture.
          const words = gestureWords(draft.text);
          const final = draft.item.transcript;
          if (!words || (final && !final.startsWith(words))) return;
          if (draft.item.offersScope && this.picture?.observing &&
              (final ? final !== draft.text : this.panel.heard !== draft.text)) return;
          const start = () => {
            if (final && draft.item.stoppedAtMs != null) this.readScope(draft.item, final, signal);
            else if (intent.complete && this.panel.heard === draft.text)
              this.readScope(draft.item, draft.text, signal, draft.stable < words.length);
          };
          const picture = this.picture;
          // A read-only hint from a partial transcript can arrive after
          // the final transcript has already started matching this frame.
          // Keep that exact read and its checks. A hint cannot replace it.
          if (final && picture?.observing && picture.item === draft.item &&
              picture.ready && picture.words === final) {
            sideDiveDiagnostic("voice.picture.late_look", { utterance: draft.item.utterance }, draft.item.channel);
            return;
          }
          if (picture && picture.item === draft.item && !picture.expired &&
              (!picture.observing || picture.ready || (!final && !intent.complete)) &&
              (picture.action === intent.action || picture.nominate(intent.action))) {
            sideDiveDiagnostic("voice.picture.authorized", { utterance: draft.item.utterance,
              action: intent.action, complete: intent.complete, reused: true }, draft.item.channel);
            return start();
          }
          picture?.stop();
          if (locate) this.o.prepareRealtime?.("voice");
          this.picture = observe(this.o.planSpeechPicture, intent.action, words);
          sideDiveDiagnostic("voice.picture.authorized", { utterance: draft.item.utterance,
            action: intent.action, complete: intent.complete }, draft.item.channel);
          start();
        },
      });
      this.leads.set(value.item, lead);
      this.leading = lead;
      // At most one observation on actual speech in an active desktop
      // session. No periodic sampling during silence, history or fragments.
      if (locate) {
        this.picture?.stop();
        this.picture = observe(locate, "observe", "");
        sideDiveDiagnostic("voice.scene.start", { utterance: value.item.utterance }, value.item.channel);
        const frame = this.picture;
        lead.listen(value, frame, () => available() && this.picture === frame &&
          !this.o.preferences().instructions.trim() && !this.o.canvases?.state?.()?.selected?.visible);
      }
    }
    if (!previous.length && !value.preceding?.length && this.picture?.item === value.item &&
        !this.o.preferences().instructions.trim() && !this.o.canvases?.state?.()?.selected?.visible)
      this.picture.draft(value.text, value.stable);
    // Classify a subsequent task only after an actual navigation has started.
    const navigating = value.stable > 0 && (lead.consumed || lead.locating);
    if (this.o.scopeReader?.classify && !previous.length && navigating) {
      this.intentTimer = setTimeout(() => {
        if (!available() || value.signal.aborted || value.item.outcome || value.item.failed) return;
        if (this.intent?.item === value.item && this.intent.preview.words === value.text) return;
        this.readScope(value.item, value.text, signal);
      }, 40);
      this.intentTimer.unref?.();
    }
    lead.update(prior ? {
      ...value, text: prior + "\n" + value.text, stable: prior.length + 1 + value.stable,
      preceding: offset ? value.preceding?.slice(0, offset) : undefined,
    } : value);
  }

  override stop(scope: "task" | "session" = "session") {
    this.editors.clear();
    this.ingress++;
    this.dropArrival();
    this.leading?.seal();
    this.leading = undefined;
    this.discardSpeechRead();
    super.stop(scope);
  }

  prime() { /* The host owns and primes the desktop capture stream. */ }
  frameChanged(latest?: FrameNotice) { this.run?.live.notice(latest); }

  openSpeech(source: "microphone" | "transcript" = "microphone") {
    if (this.closed || !this.panel.listening || this.o.current?.() === false ||
        this.editingMenu || this.review || this.run?.draft || this.run?.speech === "manual") return;
    const prefs = this.o.preferences();
    if (prefs.connection === "chat" && this.o.speechChat && !this.o.nativeSession && !this.run) {
      this.chatSpeech?.discard();
      const available = () => !this.run && !this.closed && this.panel.listening &&
        !this.panel.canResume && !this.review && !this.editingMenu && this.o.current?.() !== false &&
        this.o.preferences().connection === "chat" && !this.o.canvases?.state?.()?.selected?.visible;
      if (this.runtime.pendingReceipt) return;
      return this.chatSpeech = new ChatSpeech({
        navigation: source === "microphone" && this.o.reviewDisplayResult ? {
          display: this.o.display, acquire: id => available() ? this.runtime.acquireNavigation(id) : undefined,
        } : undefined,
        connection: () => available() ? this.o.speechChat?.() : undefined,
        next: (signal, id) => this.o.display.next(signal, id),
        context: (instruction, desktop) => ({
          instruction, voiceTranscript: instruction, fromVoice: true, desktop,
          conversation: priorDialogue(this.history).slice(1 - dialogueLimit),
          preferences: this.o.preferences(), en: this.o.en, guideOnly: false,
          taskID: this.tasks.nextTaskID, displayHistory: [], displayBatch: true,
          displayReceipts: {}, displayNotes: { current: [] }, directReview: this.o.reviewDisplayResult,
          displayCanvas: !!this.o.canvases, canvasState: this.o.canvases?.state?.(),
          readMemory: this.o.memory?.readyPreferences, ...this.journal.previewTask(),
        }),
      });
    }
    return source === "microphone" && prefs.connection === "realtime" && prefs.realtimeAudio
      ? this.runtime.openSpeech() : transcriptInput();
  }

  private activateDisplay(input?: { instruction: string; fromVoice: boolean; speechID?: string }, submissionID: string = randomUUID()) {
    this.suspended = undefined;
    return this.runtime.activate({
      controller: new AbortController(), submissionID, taskID: input && this.tasks.submit(submissionID),
      instruction: input?.instruction ?? "", fromVoice: input?.fromVoice ?? true, speechID: input?.speechID,
      hangup: this.o.captureHangup?.(),
      guideOnly: false, revision: 0, blockedUntil: 0, motionUntil: 0, dirty: false, draft: false,
      sent: new Map(), responses: new Map(), recentCommands: [], pending: false,
    } satisfies Omit<Run, "live">);
  }

  // The peer received audio directly. A command batch can span a partial
  // utterance or arrive several times for one utterance. It has no transcript.
  async acceptNativeCommands(source: import("./native-session.js").NativeSession, life: AbortSignal) {
    if (this.closed || !this.panel.listening || this.o.current?.() === false ||
        this.o.nativeSession !== source || !source.ownsVoice(life)) return;
    this.ingress++;
    this.leading?.seal();
    this.leading = undefined;
    this.dropArrival();
    this.discardSpeechRead();
    this.voiceOutcome = undefined;
    this.cancel(true, false, "replaced");
    if (!source.ownsVoice(life)) return;
    const r = this.activateDisplay();
    sideDiveDiagnostic("session.native_commands", { route: "display" }, r.submissionID);
    return this.runSubmission(r, life, () => false,
      () => this.executeDisplay(r, this.o.display, [], () => ({ instruction: r.instruction }), undefined));
  }

  async submit(raw: string, fromVoice = false, speechID?: string, _origin?: SpokenWindow, requestSignal?: AbortSignal) {
    let text = raw.trim();
    const voiceFields = fromVoice && requestSignal ? voiceRequestTrace.get(requestSignal) : undefined;
    if (!text || this.closed || requestSignal?.aborted) {
      sideDiveDiagnostic("session.submission_blocked", {
        fromVoice, ...voiceFields,
        reason: !text ? "empty" : this.closed ? "closed" : "request_aborted",
      });
      return;
    }
    const ingress = ++this.ingress;
    this.leading?.seal();
    const voice = fromVoice && requestSignal ? voiceEvidence.get(requestSignal) : undefined;
    // LiveVoice submits the final recognizer text directly on the chat
    // path. Only duplex delegates have a separate voiceEvidence object.
    const asrTranscript = fromVoice && !voice && this.o.preferences().connection === "chat";
    // Only a withdrawal of this request invalidates both the prepared
    // proposal and ordinary planning. A new VAD segment is not a veto.
    const microphone = voice?.items?.at(-1);
    if (microphone?.withdrawn && requestSignal) {
      this.prepareSpeech(microphone, requestSignal);
      return;
    }
    // VAD pauses split a single request into ordered fragments. Keep the
    // speaker's sequence visible as one task in the history and in every
    // proposal and review. Only the model resolves corrections and scope.
    const spokenRequest = () => {
      const precedingSpeech = voice?.preceding;
      const voiceTranscript = voice?.transcript ?? (asrTranscript ? text : undefined);
      if (!precedingSpeech?.length) return voiceTranscript && voiceTranscript !== text
        ? { instruction: voiceTranscript, audioReading: text } : { instruction: text, voiceTranscript };
      // Audio understanding often restores syllables clipped at a VAD
      // boundary. Keep the two readings of one request separate, because
      // the audio model can rephrase all the segments or just the last one.
      const instruction = [...precedingSpeech.map(piece => piece.transcript), voiceTranscript || text].join("\n");
      return { instruction, precedingSpeech, voiceTranscript,
        ...(voiceTranscript && voiceTranscript !== text && { audioReading: text }) };
    };
    const owner = this.run;
    const active = owner && this.activeSpeech.get(owner);
    const transcript = asrTranscript && this.o.speechChat && this.panel.listening && !this.review &&
      !this.editingMenu && !owner?.draft && !!(owner?.speech || active?.recognizing);
    if (owner && active && fromVoice && ((voice && requestSignal) || transcript)) {
      const guidance = transcript ? new AbortController() : undefined;
      if (guidance) {
        const previous = this.guidance.get(owner);
        if (previous) {
          previous.controller.abort();
          text = previous.spoken + "\n" + text;
        }
        this.guidance.set(owner, { controller: guidance, spoken: text });
        this.partial("", true);
      }
      const signal = AbortSignal.any([owner.controller.signal, ...(requestSignal ? [requestSignal] : []),
        ...(guidance ? [guidance.signal] : [])]);
      const pending = voice?.items && waitForTranscripts(voice.items, signal);
      const replacing = await active.route(async () => {
        // Reserve the input barrier immediately. Read the live getters only
        // after any missing ASR finals, then classify this utterance once.
        if (pending) {
          this.o.steerSpeech?.warmSteering?.(signal);
          await pending;
        }
        const decision = await this.steer(owner, active, spokenRequest(), signal, microphone);
        if (decision !== "replace" || microphone?.withdrawn || this.run !== owner || signal.aborted || this.closed ||
            ingress !== this.ingress) return false;
        // Retire the previous owner BEFORE releasing the speech barrier.
        // Otherwise its suspended proposal can win the following microtask.
        this.cancel(true, false, "replaced");
        return true;
      });
      if (!replacing || this.run || requestSignal?.aborted || guidance?.signal.aborted || this.closed || ingress !== this.ingress) return;
    }
    const prepared: NativeStep[] = [];
    for (const item of voice?.items ?? []) {
      const lead = this.leads.get(item);
      if (!lead) continue;
      this.leads.delete(item);
      const settling = lead.seal();
      if (settling) await settling;
      if (ingress !== this.ingress || this.closed || requestSignal?.aborted) return;
      prepared.push(...lead.steps);
    }
    if (microphone?.withdrawn) return;
    const partial = !owner && asrTranscript && this.chatSpeech?.owns(speechID) ? this.chatSpeech : undefined;
    const lead = partial?.lead;
    if (lead?.settling) {
      await lead.settling;
      if (ingress !== this.ingress || this.closed || requestSignal?.aborted || partial !== this.chatSpeech ||
          !partial?.owns(speechID)) return;
      if (lead.step) prepared.push(lead.step);
    }
    this.voiceOutcome = undefined;
    const display = this.o.display;
    const prior = this.run;
    if (prior || !active) this.cancel(true, false, "replaced");
    const chat = this.chatSpeech;
    this.chatSpeech = undefined;
    const read = !owner && !prior && asrTranscript && chat?.owns(speechID) ? chat : undefined;
    if (!read) chat?.discard();
    const r = this.activateDisplay({ instruction: spokenRequest().instruction, fromVoice, speechID }, read?.id);
    const { submissionID } = r;
    this.o.submitted?.(submissionID, text);
    sideDiveDiagnostic("session.submission_ingested", {
      fromVoice, ...voiceFields, route: "display", interrupted: !!prior || !!owner, guideOnly: false,
    }, submissionID);
    const reader = this.o.steerSpeech ?? (this.o.speechChat && !this.o.nativeSession &&
      this.o.preferences().connection === "chat"
      ? chatSteering(this.o.speechChat, r.submissionID, priorDialogue(this.history).slice(1 - dialogueLimit))
      : undefined);
    const gate = reader && new SpeechGate(r, reader);
    if (gate) this.activeSpeech.set(r, gate);
    const liveRequest = () => {
      const base = spokenRequest();
      const edits = gate?.amendments;
      return gate && edits?.length
        ? { instruction: gate.context(base.instruction), taskGuidance: edits, originalRequest: base.instruction,
          ...(asrTranscript && { voiceTranscript: base.voiceTranscript }),
          ...(base.audioReading && { audioReading: base.audioReading }),
          amendmentReadings: gate.amendmentReadings } : base;
    };
    const arrival = this.arrival;
    this.arrival = undefined;
    const first = arrival && !prior && !owner && voice?.items?.length === 1 &&
      voice.items[0] === arrival.item && !arrival.item.failed && !!voice.transcript &&
      voice.transcript === arrival.item.transcript && arrival.step === prepared.at(-1) ? arrival : undefined;
    if (!first) arrival?.cancel.abort();
    const candidate = this.intent;
    this.intent = undefined;
    const preview = candidate && voice?.items?.length === 1 && candidate.item === voice.items[0] &&
      candidate.preview.words === voice.transcript
      ? candidate.preview : undefined;
    if (!preview) candidate?.preview.cancel();
    const picture = this.picture;
    this.picture = undefined;
    const positioned = prepared.length === 1 && picture?.placement?.step === prepared[0];
    const early = !prior && !owner && (!prepared.length || positioned) && !voice?.preceding?.length &&
      picture && voice?.items?.length === 1 && picture.matches(voice.items[0], text) && !picture.item.failed &&
      (!picture.item.outcome || picture.item.outcome === "delegate") &&
      (!voice.transcript || voice.transcript === text) ? picture : undefined;
    if (!early) picture?.stop();
    if (!early?.observing || !early.ready || !early.item.singleInput || early.words !== text ||
        early.item.withdrawn || early.item.transcript !== text) preview?.start();
    try {
      return await this.runSubmission(r, requestSignal, () => false,
        () => this.executeDisplay(r, display, prepared, liveRequest, microphone, preview, first, early, read));
    } finally { read?.discard(); early?.stop(); if (preview?.waiting) preview.cancel(); }
  }

  // An image is the coordinate authority for exactly one proposal. A native
  // receipt describes delivery only. Each subsequent proposal (including
  // completion) is based on a new desktop capture after that receipt.
  private async executeDisplay(r: Run, display: DisplayPort, prepared: readonly NativeStep[],
    spokenRequest: () => SpokenRequest, liveSpeech: Readonly<VoiceItem> | undefined, preview?: ScopePreview, first?: Arrival, early?: SpeechPicture,
    chat?: ChatSpeech) {
    const memory = this.o.memory;
    const memoryLife = memory?.lifetime;
    const native = this.o.nativeSession;
    const canvasGroup = Symbol();
    const userText = (request: SpokenRequest) => request.taskGuidance?.length
      ? [request.originalRequest, ...request.taskGuidance].join("\n") : request.instruction;
    let searched: string | undefined, readMemory: Request["readMemory"];
    const lookup = (request: SpokenRequest) => {
      if (native || !memory || memoryLife?.aborted || liveSpeech?.withdrawn || liveSpeech?.failed) return;
      const text = userText(request);
      if (searched !== text) {
        searched = text;
        readMemory = memory.lookup(text, r.controller.signal);
      }
    };
    lookup(spokenRequest());
    const history: DisplayHistory[] = [];
    // Preserve a record of delivered text beyond the short pointer history.
    const written = () => history.flatMap(row =>
      row.result === "sent" && row.command.op === "type" ? [row.command.text] : []);
    const brief = this.o.scopeReader && new TaskBrief(this.o.scopeReader, r.controller.signal, r.submissionID, preview);
    // Keep the same observation and receipt checks within an incoming batch.
    // Its working pictures must not spend the user's retained task budget.
    const journal = r.taskID == null ? new DisplayJournal() : this.journal;
    const { current: turn, previous } = r.taskID == null
      ? journal.begin(r.instruction, r.submissionID, new Set())
      : journal.beginTask(r.instruction, r.submissionID, r.taskID);
    // Indices survive new speech and the live dialogue ring rolling over.
    const displayDialogue = priorDialogue(this.history, r.submissionID);
    const { observations: notes, operations: receiptsByOp } = turn;
    let recall: RecalledFrame[] | undefined;
    let batch: PendingBatch | undefined;
    let historyPage: Request["historyPage"];
    // Retain only for the current sequence of read-only questions. The
    // next live decision always samples the desktop again, even if this
    // observation is still current according to the capture service.
    let archiveView: DesktopObservation | undefined;
    let evidenceSource: Request["evidenceSource"];
    let review: NonNullable<Request["displayReview"]>["proposal"] | undefined;
    let pendingFrame: Pick<NativeStep, "row" | "pane"> | undefined;
    let feedback: string | undefined, peek: number | undefined, afterMs: number | undefined;
    // A wait is a running command. Pausing suspends its timer, so resuming
    // cannot turn an interrupted sleep into a completed receipt.
    let waiting: { command: Extract<DisplayCommand, { op: "wait" }>; displayID: number; remaining: number } | undefined;
    let observedHistoryLength = 0;
    let calls = 0;
    let inspection: { displayID: number; generation: number; capturedAt: number; expectedTitle?: string } | undefined;
    let pendingInspection = false;
    let previousPane: PaneObservation | undefined;
    let reconnects = 0, freshVisual: true | undefined;
    let reading: { source: string; audio?: string; spans: Request["speechSpans"] } | undefined;
    const interpretation = this.o.interpretDesktop;
    const chooseSource = this.o.reviewDisplayResult && previous.some(item => item.before != null)
      ? interpretation?.source : undefined;
    brief?.update(spokenRequest(), chooseSource && !prepared.length ? previous : undefined);
    let resolved: SpokenRequest | undefined;
    const sameSpeech = (request: SpokenRequest) => {
      if (liveSpeech?.withdrawn) return false;
      const latest = spokenRequest();
      return latest.instruction === request.instruction && latest.audioReading === request.audioReading &&
        (latest.voiceTranscript ?? latest.instruction) === (request.voiceTranscript ?? request.instruction);
    };
    const gate = this.activeSpeech.get(r);
    let applied = 0;
    // Only names that were actually matched may be queried again within
    // this task. Never store or reuse a key, a receiver or an authorization.
    const matchedNames = new Set<string>();
    let openRequirements: string[] | undefined;
    let speechPicture: Request["speechPicture"];
    const changes = new ScreenChanges();
    let omitOptionalImages = false;
    let reviewedQuestion: { image: string; request: SpokenRequest; revision: number; history: number } | undefined;
    const blocked = (progress: boolean) => gate ? gate.blocked(progress) : !!r.voiceInput;
    const awaitVoice = async (revision: number, progress: boolean) => {
      if (gate) return gate.wait(progress, () => this.barrier(r, revision));
      while (r.voiceInput) {
        await r.voiceInput.wait;
        this.barrier(r, revision);
      }
    };
    r.displayReceipts = 0;
    // Attempt numbers order both delivered and missed inputs in this task.
    // Only the native sent receipt can identify a delivery.
    let attempt = 0;
    for (const step of prepared) {
      const { row } = step;
      row.attempt = ++attempt;
      if (row.result === "uncertain") throw new Halt(this.words.pending);
      if (row.result === "not_sent") await this.checkControlRefusal(r, row.reason);
      if (row.result === "sent") {
        afterMs = step.afterMs;
        pendingFrame = { row, pane: step.pane };
        row.receipt = ++r.displayReceipts;
        receiptsByOp[row.command.op] = (receiptsByOp[row.command.op] ?? 0) + 1;
        journal.observe(turn, step.before);
        journal.sent(turn, row, step.before);
      }
      history.push(row);
      gate?.record(row);
    }
    if (prepared.length) {
      feedback = "Navigation during speech is in previous. speechTarget records the intended destination. " +
        "Verify the effect against the current picture and the full request.";
      // Verify an already delivered gesture on a later frame before any
      // further proposal. Never convert the receipt itself into success.
      if (chat?.lead?.step) {
        feedback = "speechTarget quotes a provisional first clause. Follow the final request, including corrections and " +
          "cancellation. Check actual receipts and the new picture. Do not repeat delivered work. Batch remaining independent inputs.";
      } else if (this.o.reviewDisplayResult && prepared.some(({ row }) => row.result === "sent" &&
          (row.command.op === "drag" || row.command.op === "click"))) {
        review = { op: "verify" };
        freshVisual = true;
        this.o.prepareReview?.(r.submissionID, reviewSource(this.history, r.submissionID));
      }
      sideDiveDiagnostic("session.lead_handoff", { steps: prepared.length, nativeReceipts: r.displayReceipts }, r.submissionID);
    }
    if (r.live.pendingReceipt && !await r.live.settled()) throw new Halt(this.words.pending);
    for await (const { resumed, revision } of r.live.cycles("display")) {
      calls++;
      this.check(r);
      if (liveSpeech?.withdrawn) { this.finish(this.words.stop, false); return; }
      const guided = (gate?.amendments.length ?? 0) !== applied;
      // Consume the reservation before any await. Cancellation, another
      // iteration or a missing receipt can never replay its suffix.
      const pending = batch;
      batch = undefined;
      if (resumed || guided) {
        this.tasks.resume(r.submissionID);
        matchedNames.clear();
        peek = undefined;
        historyPage = undefined;
        evidenceSource = undefined;
        recall = undefined;
        review = undefined;
        pendingFrame = undefined;
        previousPane = undefined;
        inspection = undefined;
        pendingInspection = false;
        feedback = "User took control. Recheck the desktop and preserve manual changes. Do not replay.";
        openRequirements = undefined;
        speechPicture = undefined;
        changes.clear();
        reviewedQuestion = undefined;
        if (guided) {
          brief?.update(spokenRequest());
          applied = gate!.amendments.length;
          waiting = undefined;
          freshVisual = true;
          resolved = undefined;
          feedback = "The user has updated this same task. Apply the latest change, preserve other requirements, " +
            "respect any manual changes and continue from observed results. Do not repeat delivered input.";
        }
      }
      const signal = r.live.begin();
      let releaseControl: (() => void) | undefined;
      try {
        this.update({ phase: "looking", caption: this.words.lookingAtScreen, canResume: false });
        if (waiting) {
          const timer = waiting;
          changes.watch(signal, true);
          while (timer.remaining > 0) {
            const start = performance.now();
            try {
              // Node resets an overflowing setTimeout to 1 ms. Split only
              // at its signed 32-bit timer boundary, preserving the duration.
              await delay(Math.min(2_147_483_647, Math.ceil(timer.remaining)), undefined, { signal });
            } finally {
              timer.remaining = Math.max(0, timer.remaining - (performance.now() - start));
              sideDiveDiagnostic("session.display_wait", {
                requestedMs: timer.command.ms, remainingMs: Math.ceil(timer.remaining), interrupted: signal.aborted,
              }, r.submissionID);
            }
            this.barrier(r, revision);
          }
          changes.suspend();
          if (this.o.nativeSession) await this.o.nativeSession.receipt(timer.command, true);
          history.push({ command: timer.command, result: "elapsed", displayID: timer.displayID });
          waiting = undefined;
        }
        // A read-only capture and proposal can run while the speaker is
        // talking. Revalidate the instruction and hold again at dispatch.
        if (!this.o.steerSpeech && blocked(false)) await awaitVoice(revision, false);
        const started = performance.now();
        // Start the independent evidence decision alongside the first capture.
        // It sees earlier requests and actual receivers, never suggestions
        // from the live picture. A changed utterance needs its own decision.
        const pendingRequest = spokenRequest();
        lookup(pendingRequest);
        brief?.update(pendingRequest, chooseSource && !history.length && !review && !recall && !resumed ? previous : undefined);
        // A committed task may warm an empty display transport alongside
        // capture. No trial action, text, image or audio leaves this path.
        // A pending visual read may still fall back to the regular
        // planner, including after a move during speech. Establish its
        // empty connection now, without starting another generation.
        if (calls === 1 && !review && !recall)
          this.o.prepareRealtime?.("display");
        // Annotate confirmed fragments concurrently with the independent
        // source decision. Never retain results across an ASR revision.
        const annotations = interpretation && pendingRequest.precedingSpeech?.length &&
          (reading?.source !== pendingRequest.instruction || reading.audio !== pendingRequest.audioReading)
          ? interpretation.reconcile(pendingRequest, signal).then(spans => ({ spans }), error => ({ error }))
          : undefined;
        if (resolved && !sameSpeech(resolved)) {
          resolved = undefined;
          historyPage = undefined;
          evidenceSource = undefined;
          recall = undefined;
          if (review?.op === "history") review = undefined;
        }
        // A committed brief may already contain the evidence choice for
        // this exact request. Reuse only a matching, completed reading.
        const choosing = chooseSource && !history.length && !review && !recall && !resolved && !resumed
          ? (async () => {
              const shared = brief?.evidenceSource;
              if (shared) {
                const result = await shared;
                if (result || signal.aborted || !sameSpeech(pendingRequest)) return result;
              }
              return chooseSource(pendingRequest, previous, signal);
            })().catch(error => {
              if (!signal.aborted) sideDiveDiagnostic("session.source_unavailable", sideDiveErrorFields(error), r.submissionID);
              return undefined;
            }) : undefined;
        const title = pendingInspection ? inspection?.expectedTitle : undefined;
        const archived: DesktopObservation | undefined = !resumed && !guided && !pendingFrame && !inspection && peek == null &&
          (review?.op === "history" || recall?.length) && archiveView?.current() ? archiveView : undefined;
        archiveView = undefined;
        let desktop: DesktopObservation | undefined = archived;
        let scrollRegion: ReturnType<typeof scrollPanePixels>;
        if (first) {
          const candidate = first;
          first = undefined;
          if (!resumed && !guided && !inspection && peek == null && !candidate.signal.aborted) {
            const ready = await candidate.read;
            this.barrier(r, revision);
            const current = ready?.currentLayout();
            if (ready && current && !candidate.signal.aborted && ready.current() &&
                current.revision === ready.layout.revision && current.generation === ready.layout.generation &&
                current.activeDisplayID === ready.layout.activeDisplayID && sameSpeech(pendingRequest) &&
                ready.boundary?.inputRevision != null && ready.boundary.keysDown === false &&
                ready.boundary.buttonsDown === false) desktop = ready;
          }
          if (!desktop) candidate.cancel.abort();
          sideDiveDiagnostic("session.navigation_picture", { adopted: !!desktop }, r.submissionID);
        }
        if (!desktop && early && calls === 1 && !resumed && !guided && !inspection && peek == null &&
            !history.length && !review && !recall && !gate?.amendments.length &&
            pendingRequest.voiceTranscript === pendingRequest.instruction &&
            !this.o.preferences().instructions.trim() && !this.o.canvases?.state?.()?.selected?.visible) {
          const preparedView = early.planningFrame(pendingRequest.instruction, preview);
          const input = this.o.feed.input;
          if (preparedView && (!input || (input.inputRevision === preparedView.boundary?.inputRevision &&
              input.buttonsDown === false && input.keysDown === false))) desktop = preparedView;
          if (desktop) sideDiveDiagnostic("session.voice_picture", {
            adopted: true, utterance: early.item.utterance,
          }, r.submissionID);
        }
        // A sent command establishes a time boundary, not a prediction
        // about the next pixels. Accept the first fresh main picture.
        desktop ??= await display.next(signal, r.submissionID, peek, !!inspection, title,
          pendingFrame ? afterMs : undefined);
        this.barrier(r, revision);
        const rescale = previousPane;
        previousPane = undefined;
        sideDiveDiagnostic(archived ? "session.history_reuse" : peek == null ? "capture.desktop_for_plan" : "capture.peek", {
          elapsedMs: Math.round(performance.now() - started), available: !!desktop,
          displayID: desktop?.layout.activeDisplayID, generation: desktop?.layout.generation,
          revision: desktop?.layout.revision, captureTime: desktop?.layout.captureTime,
          mainCaptureTime: desktop?.layout.displays.find(d => d.role === "main")?.captureTime,
          imageWidth: desktop?.layout.size[0], imageHeight: desktop?.layout.size[1],
          inspection: desktop?.inspection === true, requestedInspection: !!inspection,
          launcherCount: desktop?.launcherItems?.length, hostWindowIncluded: desktop?.hostWindowIncluded === true,
          screens: desktop?.layout.displays.filter(d => d.role !== "thumbnail" && d.available).length,
          topology: desktop?.layout.topology,
          thumbnails: desktop?.layout.displays.filter(d => d.role === "thumbnail" && d.available).length,
        }, r.submissionID);
        if (!desktop || (peek != null && desktop.layout.activeDisplayID !== peek))
          throw new Halt(afterMs != null ? this.words.pending : this.desktopFailure);
        peek = undefined;
        let { activeDisplayID: displayID, displays } = desktop.layout;
        if (inspection) {
          const capturedAt = displays.find(d => d.role === "main")?.captureTime ?? 0;
          const same = inspection.displayID === displayID && inspection.generation === desktop.layout.generation;
          const detailed = same && desktop.inspection && capturedAt > inspection.capturedAt;
          if (pendingInspection || !detailed) {
            sideDiveDiagnostic("session.inspect_result", {
              displayID, sameDisplay: same, detailed: !!detailed, modelTurn: calls,
              titleRequested: !!title, titleCount: desktop.titleMatches?.centers.length,
              width: desktop.layout.size[0], height: desktop.layout.size[1],
            }, r.submissionID);
            feedback = [feedback, detailed
              ? "Fresh inspection of the same display. Previous coordinates may use a different scale. Locate the target in this picture."
              : "No matching higher-detail picture. Re-evaluate this current desktop. Never reuse prior coordinates."].filter(Boolean).join(" ");
            pendingInspection = false;
          }
          if (!detailed) inspection = undefined;
        }
        if (afterMs != null && (displays.find(d => d.role === "main")?.captureTime ?? 0) <= afterMs)
          throw new Halt(this.words.pending);
        if (!desktop.current()) continue;
        const receipt = pendingFrame;
        pendingFrame = undefined;
        const pane = receipt?.pane;
        if (pane && afterMs != null && desktop.layout.generation === pane.generation &&
            displayID === receipt.row.displayID) {
          scrollRegion = scrollPanePixels(desktop.layout, pane.bounds, pane.point);
          const bar = receipt.row.scrollPosition;
          if (scrollRegion && bar && bar.before === bar.after) previousPane = { ...pane, view: desktop };
          if (scrollRegion) feedback = [feedback, "The last scroll pane was at [left,top,right,bottom] = [" +
            scrollRegion.join(",") + "] in this picture."].filter(Boolean).join(" ");
        }
        if (calls === 1 && early?.placement && (desktop.boundary?.inputRevision == null ||
            desktop.boundary.inputRevision !== early.placement.step.before.boundary?.inputRevision ||
            desktop.boundary.buttonsDown !== false || desktop.boundary.keysDown !== false))
          throw new Halt(this.words.pending);
        const prior = history.at(-1);
        // Observations can reveal new information even with zero native
        // input. Keep the result of each requested observation once.
        const op = history.length > observedHistoryLength ? prior?.command.op : undefined;
        if (!archived) journal.observe(turn, desktop,
          op === "inspect" || op === "observe" || op === "wait" || op === "peek" ? op : resumed ? "resume" : undefined, scrollRegion);
        observedHistoryLength = history.length;
        if (rescale && (prior?.command.op === "inspect" ||
            (prior?.command.op === "scroll" && prior.reason === "stale_coordinates"))) {
          const area = inspectedPane(rescale, desktop);
          if (area) {
            feedback = [feedback, "On this new grid, the previously observed scroll pane spans [left,top,right,bottom] = [" +
              area.join(",") + "]."].filter(Boolean).join(" ");
            if (prior.command.op === "inspect") previousPane = rescale;
          }
        }
        this.update({ phase: "thinking", caption: this.words.thinking });
        r.attempted = true;
        let command: DisplayCommand | undefined;
        let reached: ReceiverIdentity | undefined;
        let fromPreview = false;
        let remainder: readonly DisplayCommand[] | undefined;
        let continuingBatch = false;
        // Reconcile the full utterance once per revision. A late transcript
        // invalidates any unsent proposal derived from an earlier reading.
        const request = spokenRequest();
        lookup(request);
        brief?.update(request);
        let extraPictures = false;
        const snapshot = readMemory;
        let sampled = false, included: string | undefined;
        try {
          if (interpretation && request.precedingSpeech?.length &&
              (reading?.source !== request.instruction || reading.audio !== request.audioReading)) {
            const priorRead = annotations && sameSpeech(pendingRequest) ? await annotations : undefined;
            if (priorRead && "error" in priorRead) throw priorRead.error;
            const spans = priorRead?.spans ?? await interpretation.reconcile(request, signal);
            this.barrier(r, revision);
            if (!sameSpeech(request)) continue;
            reading = { source: request.instruction, audio: request.audioReading, spans };
            sideDiveDiagnostic("session.speech_interpreted", {
              fragments: request.precedingSpeech.length + 1, excerpts: spans.length,
            }, r.submissionID);
            if (!desktop.current()) continue;
          }
          if (choosing) {
            const decision = await choosing;
            this.barrier(r, revision);
            if (!sameSpeech(pendingRequest) || !sameSpeech(request) || !desktop.current()) continue;
            resolved = pendingRequest;
            const source = typeof decision === "string" ? decision : decision?.source;
            evidenceSource = source;
            historyPage = typeof decision === "object" ? await journal.readPage(decision, signal, undefined, true) : undefined;
            this.barrier(r, revision);
            if (!sameSpeech(request) || !desktop.current()) continue;
            if (source === "history") {
              // The read-only reviewer may answer, request evidence or
              // return work to the executor. It cannot send desktop input.
              review = { op: "history" };
              freshVisual = true;
            }
            sideDiveDiagnostic("session.evidence_source", {
              source: source ?? "unspecified", selected: !!historyPage, priorTurns: previous.length,
            }, r.submissionID);
          }
          if (review?.op === "history" || recall?.length) archiveView = desktop;
          const initial = review && review.op !== "history" ? journal.initialForReview(desktop) : undefined;
          const readingStarted = performance.now();
          if (initial || (review && review.op !== "history" && (receiptsByOp.type || receiptsByOp.scroll))) {
            await journal.settleReading(desktop, signal);
            this.barrier(r, revision);
            if (!sameSpeech(request) || !desktop.current()) continue;
          }
          const currentReading = review && review.op !== "history" ? journal.matchingReading(desktop) : undefined;
          if (initial) sideDiveDiagnostic("session.review_evidence", {
            elapsedMs: Math.round(performance.now() - readingStarted), currentReading: !!currentReading,
          }, r.submissionID);
          const names = new Set([...(brief?.menuTitles ?? []), ...matchedNames]);
          const hints = !review && !recall && names.size && desktop.shortcuts
            ? desktop.shortcuts([...names], signal).catch(() => undefined) : undefined;
          // Overlap the optional text observation with other readers.
          // On fresh editor/inspection frames the pixel scale commonly
          // changes and old positions are particularly misleading.
          const firstChat = chat && !prepared.length && calls === 1 && !resumed && !guided ? chat : undefined;
          const preparedChat = firstChat?.offer(desktop);
          // An invalidated preview can describe a different arrangement of
          // the same controls. Give the new frame's existing read the usual
          // bounded window. An intact preview never waits for recognition.
          const reread = firstChat && !preparedChat && desktop.controlHints?.length;
          const boxes = !review && !recall && (guided || desktop.inspection || prior?.result === "not_sent" || reread)
            ? journal.currentText(desktop, signal).catch(() => undefined) : undefined;
          // Independent readers, focus checks and menu queries can all
          // outlast the foreground recognition budget. Collect completed
          // labels for this exact view, without extending the deadline,
          // borrowing another frame's coordinates or re-running OCR.
          const comparison = !review && !recall && this.editors.size && desktop.keyboardFocus?.kind === "editor"
            ? display.compareEditor?.(desktop, AbortSignal.any([signal, AbortSignal.timeout(200)]),
                r.submissionID, this.editors).catch(() => undefined) : undefined;
          const [earlyLabels, shortcuts, editorContinuity] = await Promise.all([boxes, hints, comparison]);
          const labels = (boxes && journal.recognizedText(desktop, signal)) ?? earlyLabels;
          const visibleText = labels;
          if (boxes || hints || comparison) {
            this.barrier(r, revision);
            if (!desktop.current() || !sameSpeech(request)) continue;
          }
          for (const [name] of shortcuts ?? []) matchedNames.add(name);
          const queued = pending && !guided && !resumed && !review && !recall && sameSpeech(pending.request)
            ? nextBatchInput(pending, desktop, revision) : undefined;
          if (pending) {
            freshVisual = true;
            sideDiveDiagnostic("session.batch_observation", {
              remaining: pending.steps.length, reused: !!queued, observation: calls,
            }, r.submissionID);
            if (!queued && !guided && !resumed) feedback = [feedback,
              "Remaining proposed inputs were not sent. Re-evaluate from this picture and the delivered receipts."].filter(Boolean).join(" ");
          }
          const deliveredText = written();
          turn.request = request.instruction;
          const controlWords = !review && !recall ? firstChat?.controlWords(desktop) ?? journal.controlWords(desktop) : undefined;
          if (firstChat && !recall && evidenceSource !== "history")
            speechPicture = firstChat.takePicture(desktop);
          const observe = !omitOptionalImages && !this.o.nativeSession && this.o.preferences().connection === "chat" &&
            !queued && !recall && evidenceSource !== "history" && !desktop.inspection &&
            !r.draft && !r.speech && !r.voiceInput && !this.editingMenu && !this.review;
          const screenChanges = observe ? changes.take(desktop) : undefined;
          if (!observe) changes.clear();
          if (screenChanges) sideDiveDiagnostic("session.screen_changes", {
            modelTurn: calls, samples: screenChanges.length, oldestMs: screenChanges[0].beforeMs, review: !!review,
          }, r.submissionID);
          const query: Request = {
            ...(preparedChat && { preparedChat }),
            ...(snapshot && { readMemory: () => {
              sampled = true;
              return included = snapshot();
            } }),
            ...request, visibleText, shortcuts, editorContinuity, screenChanges,
            controlWords, speechPicture: !recall && evidenceSource !== "history" ? speechPicture : undefined,
            // Preserve the same audio evidence on a fallback to ordinary
            // planning. Never transfer a hint across a revision or review.
            ...(!review && !recall && !history.length && !gate?.amendments.length &&
              !request.precedingSpeech?.length && !request.audioReading && liveSpeech?.singleInput &&
              !liveSpeech.failed && !liveSpeech.withdrawn && liveSpeech.transcript === request.instruction &&
              request.voiceTranscript === request.instruction &&
              { voiceInterpretation: { singleInput: liveSpeech.singleInput } }),
            ...(!recall && deliveredText.length && { writtenThisTask: deliveredText }),
            ...(!recall && review?.op !== "history" && { openRequirements }),
            speechSpans: !review && request.precedingSpeech?.length ? reading?.spans : undefined,
            submissionID: r.submissionID, taskID: r.taskID,
            conversation: this.history.slice(), fromVoice: r.fromVoice,
            preferences: this.o.preferences(), en: this.o.en, guideOnly: r.guideOnly,
            desktop, displayHistory: history.slice(-16), feedback, freshVisual,
            ...(!review && !recall && { displayBatch: true as const }),
            displayReceipts: { ...receiptsByOp },
            displayNotes: { current: notes.slice() }, displayCanvas: !!this.o.canvases, canvasState: this.o.canvases?.state?.(),
            displayTurns: previous, displayRecall: recall, displayDialogue,
            directReview: this.o.reviewDisplayResult, displayReview: review && {
              proposal: review, initial, currentReading,
            },
            readingIndex: queued || recall ? undefined : journal.readingIndex(evidenceSource === "history"),
            displayReadings: queued || (review?.op === "history" && historyPage) ? undefined :
              journal.readings(recall, evidenceSource === "history" ? "earlier" :
                evidenceSource === "live" || !!historyPage), historyPage, evidenceSource,
            displayObservations: {
              before: turn.before, delivered: [...turn.delivered], views: turn.views?.slice(),
            },
          };
          // Resolve the shared preview with the agreed action or start
          // the normal full reading on any fallback, including exceptions.
          let ready: StreamItem | undefined;
          try {
            if (queued && pending) {
              ready = { displayCommand: queued, displayRemainder: pending.steps.slice(1) };
              continuingBatch = true;
            } else if (calls === 1 && !guided && !resumed && early) {
              ready = await early.take(query, signal, preview);
            }
          } finally { preview?.start(); }
          if (early) {
            if (ready) {
              fromPreview = true;
              reached = early.placement?.receiver;
            }
            early.stop();
            early = undefined;
            this.barrier(r, revision);
            if (!desktop.current() || !sameSpeech(request)) continue;
          }
          // Start after confirmation only. Simple first actions need no
          // extra captures. A wait can use the same source on the next cycle.
          if (observe && !ready) {
            changes.begin(desktop);
            const priorOp = history.at(-1)?.command.op;
            if (priorOp || review) changes.watch(signal, priorOp === "observe" || priorOp === "wait");
          }
          extraPictures = !ready && (!!query.screenChanges?.length || !!query.speechPicture);
          for await (const item of ready ? [ready] : this.o.plan(query, signal)) {
            this.barrier(r, revision);
            if (this.o.nativeSession && item.nativeIdle) {
              const { listening } = item.nativeIdle;
              this.update({ phase: listening ? "ready" : "waiting",
                caption: listening ? this.words.listening : this.o.en ? "Connected" : "已连接" });
              // Release only the finished local batch. The peer owns the
              // conversation and continues to accept speech and commands.
              if (listening) return;
              continue;
            }
            if (this.o.nativeSession && item.nativeView) {
              desktop = item.nativeView;
              ({ activeDisplayID: displayID, displays } = desktop.layout);
            }
            if (item.tokens) this.update({ usage: this.panel.usage + item.tokens });
            if (!item.displayCommand) continue;
            if (command) throw new ModelError("format");
            if (item.responseID) {
              if (r.responses.has(item.responseID)) throw new Halt(this.words.pending);
              r.responses.set(item.responseID, calls);
            }
            command = item.displayCommand;
            remainder = item.displayRemainder;
          }
          changes.suspend();
          reconnects = 0;
          // A model continuation acknowledges one provider proposal. The
          // next real request after a batch always gets a full checkpoint.
          freshVisual = continuingBatch || remainder?.length ? true : undefined;
        } catch (error) {
          changes.clear();
          // Only an explicit rejection before any action may drop optional
          // image context. Keep the same model, receipts and current view
          // requirements. Never retry a single-picture size failure here.
          const reduce = extraPictures && !omitOptionalImages && error instanceof ModelError && error.reason === "size";
          // Recreate a read-only decision only. A device action, unconfirmed
          // receipt or ambiguous response can never be retried by this loop.
          if (!(error instanceof ModelError) ||
              (!reduce && error.reason !== "invalid_request" && error.reason !== "throttled" &&
               !(error.reason === "connection" && error.notStarted) && !(error instanceof InterruptedDisplayRead)) ||
              command || signal.aborted || r.pending || r.live.pendingReceipt || this.o.current?.() === false) throw error;
          this.barrier(r, revision);
          freshVisual = true;
          if (reduce) {
            omitOptionalImages = true;
            speechPicture = undefined;
            feedback = [feedback, "Earlier optional images exceeded the model's context. Use the available evidence only."]
              .filter(Boolean).join(" ");
          }
          const throttled = error.reason === "throttled";
          const delayMs = throttled ? Math.min(8000, 1000 * 2 ** Math.min(3, reconnects))
            : reconnects ? Math.min(8000, 250 * 2 ** Math.min(5, reconnects - 1)) : 0;
          if (!reconnects++) feedback = [feedback,
            "No proposal delivered. Recheck this picture and the actual receipts. Do not replay inputs."].filter(Boolean).join(" ");
          sideDiveDiagnostic("session.display_reconnect", {
            modelTurn: calls, reason: error.reason, nativeReceipts: r.displayReceipts, delayMs, reconnects,
            interruptedRead: error instanceof InterruptedDisplayRead,
          }, r.submissionID);
          this.update({ phase: "looking", caption: throttled
            ? this.o.en ? "Waiting for the model to be available…" : "模型请求较多，稍后自动继续…"
            : this.o.en ? "Reconnecting to the model…" : "正在重新连接模型…" });
          if (delayMs) await delay(delayMs, undefined, { signal });
          this.barrier(r, revision);
          continue;
        }
        // Listening may overlap inference, but a pending voice turn owns
        // the next decision. A status query or background noise releases
        // this same proposal. A correction, pause or stop invalidates it.
        // A timer may start during speech. It is preserved by the pause
        // command even when it arrived while the model was still planning.
        // The speech model can let previously requested work proceed.
        // Terminal replies and interactive questions still wait for the
        // whole utterance. Every revision invalidates a preview immediately.
        const progress = !!command && !displayConfirmation(command) &&
          command.op !== "done" && command.op !== "ask" && command.op !== "pause" &&
          command.op !== "stop" && command.op !== "hangup";
        if (command?.op !== "wait" && blocked(progress)) await awaitVoice(revision, progress);
        this.barrier(r, revision);
        if (signal.aborted) continue;
        const currentDesktop = desktop.current();
        if (this.o.nativeSession && command && command.op !== "ask" &&
            (!currentDesktop || !this.o.nativeSession.valid(command))) {
          // The operator may have withdrawn its proposal while we waited
          // for the host or a voice boundary. No device action has begun.
          if (await this.o.nativeSession.receipt(command, false, "stale_observation")) continue;
          throw new Halt(this.words.sequenceChanged);
        }
        if (!currentDesktop) continue;
        if (!command) throw new ModelError("format");
        if (!sameSpeech(request)) {
          freshVisual = true;
          continue;
        }
        // A microphone delegation can contain several addressees. Read
        // the whole current utterance independently of screen contents.
        // This veto also covers fallback planning after a discarded read.
        if (liveSpeech && brief?.recipient &&
            command.op !== "done" && command.op !== "ask") {
          const recipient = await brief.recipient;
          this.barrier(r, revision);
          if (!desktop.current() || !sameSpeech(request)) continue;
          if (recipient === "other" || recipient === "none") {
            sideDiveDiagnostic("voice.task.declined", { recipient }, r.submissionID);
            this.finish(this.words.stop, false);
            return;
          }
        }
        const note = displayObservation(command);
        if (note && !notes.includes(note)) notes.push(note);
        sideDiveDiagnostic(continuingBatch ? "session.batch_step" : "session.model_proposal", {
          modelTurn: calls, displayID, command: command.op, nativeReceipts: r.displayReceipts,
          ...(command.op === "hotkey" && { shortcut: command.name }),
          ...(command.op === "click" || command.op === "move" || command.op === "scroll"
            ? { pointSource: pointSource(command), imageX: command.x, imageY: command.y } : {}),
        }, r.submissionID);
        feedback = undefined;
        if (command.op === "done" || command.op === "ask") {
          // Check command references only. The model evaluates the user's
          // intent and the result, never a local parser of either sentence.
          // Historical evidence may support an answer. It never adds to the
          // active turn's action count and cannot authorize an input.
          const problem = command.op === "done" && displayProof(command, receiptsByOp,
            // A live evidence choice makes this an assertion about this
            // task. In an unclassified follow-up, leave genuine references
            // to earlier work available for independent interpretation.
            evidenceSource === "live" && !recall ? undefined : previous);
          if (problem) {
            sideDiveDiagnostic("session.completion_rejected", {
              reason: problem, modelTurn: calls, nativeReceipts: r.displayReceipts,
            }, r.submissionID);
            feedback = "Unverified result (" + problem + "). " +
              (receiptsByOp.open_app && Object.keys(receiptsByOp).length === 1 ? "Only app activation was confirmed. " : "") +
              "Only the operations in receipts were delivered in THIS turn. Previous actions are historical evidence. " +
              "Check this picture and the request. Continue unfinished work or ask if needed. " +
              "Use basis [\"view\"] for a factual observation with no claim of acting.";
            freshVisual = true;
            continue;
          }
          // A reviewer can send a question back for more work. If the
          // operator still needs the user on the identical observation,
          // surface its new question. A new step, correction, picture
          // or completion claim always gets its own review.
          const needsUser = command.op === "ask" && reviewedQuestion &&
            reviewedQuestion.history === history.length && reviewedQuestion.revision === revision &&
            reviewedQuestion.image === desktop.image && sameSpeech(reviewedQuestion.request);
          // A read that was unavailable when the request went on the wire
          // can resolve a clarification. No wait, timer or action replay.
          // The independent reviewer decides whether the new hit is useful.
          const additional = command.op === "ask" && sampled && !review && !recall && !needsUser &&
            !memoryLife?.aborted && this.o.reviewDisplayResult && !native ? snapshot?.() : undefined;
          const newEvidence = !!additional && additional !== included;
          if (this.o.reviewDisplayResult && !review && !recall && !needsUser &&
              (command.op === "done" || newEvidence || turn.delivered.length || previous.some(item => item.delivered.length))) {
            // Review the full user request and actual observations on a
            // clean visual context. No local classification of either text.
            review = command;
            freshVisual = true;
            this.o.prepareReview?.(r.submissionID, reviewSource(this.history, r.submissionID));
            sideDiveDiagnostic("session.display_review", {
              modelTurn: calls, nativeReceipts: r.displayReceipts, priorTurns: previous.length,
              ...(newEvidence && { newMemory: true }),
            }, r.submissionID);
            continue;
          }
          // Multiple attempts can name the same operation. Their order and
          // dispatch results belong to the evidence, not a local decision
          // about the meaning of the answer.
          if (command.op === "done" && !recall && review?.op !== "history") {
            const attempted = history.some(row => !row.speechTarget && (row.result === "sent" || row.result === "not_sent"));
            if (!attempted && desktop.keyboardFocus?.kind === "editor" && display.rememberEditor) {
              const mark = await display.rememberEditor(desktop, signal, r.submissionID).catch(() => undefined);
              this.barrier(r, revision);
              if (signal.aborted || !sameSpeech(request)) continue;
              if (mark) this.editors.set(mark.app, mark);
            }
          }
          this.finish(command.text, command.op === "ask", { text: command.text });
          if (memory && !memoryLife?.aborted && !native && command.op === "done" && !r.pending && !signal.aborted &&
              !liveSpeech?.failed && sameSpeech(request)) memory.complete(r.submissionID, userText(request));
          return;
        }
        if (command.op === "read_history") {
          if (evidenceSource === "history") archiveView = desktop;
          recall = undefined;
          if (evidenceSource === "history") review = { op: "history" };
          historyPage = command.messageID ? dialoguePage(displayDialogue, command)
            : await journal.readPage(command, signal, command.section === "written" ? written() : undefined,
              evidenceSource === "history");
          this.barrier(r, revision);
          if (!sameSpeech(request)) { historyPage = undefined; continue; }
          freshVisual = true;
          history.push({ command, result: "history read only", displayID });
          feedback = historyPage ? evidenceSource === "history" ? "Read-only evidence in historyPage."
            : "Read-only evidence in historyPage. Use the new live picture for any input."
            : "No such history page in this session. Check the task and frame IDs.";
          continue;
        }
        if (command.op === "recall") {
          review = undefined;
          // The wire carries up to six images per item. The model can page
          // through any number of observations without performing input.
          historyPage = undefined;
          const frames = journal.recall(command.ids, evidenceSource === "history");
          recall = frames.length ? frames.slice(0, 6) : undefined;
          if (recall || evidenceSource === "history") archiveView = desktop;
          // A missing attachment is still a historical question. Only a
          // new model decision may switch evidence sources.
          if (!recall && evidenceSource === "history") review = { op: "history" };
          freshVisual = true;
          history.push({ command, result: "history read only", displayID });
          feedback = recall ? "Viewing past pictures. Use observe to continue on the live desktop. " +
            (frames.length > recall.length ? "Request remaining images separately." : "")
            : "No matching attachment in the current session. Check the listed observation IDs.";
          continue;
        }
        if (review) {
          // A reviewer's unfinished outcomes are hypotheses, not observations.
          // Keep the list in one place so a correction can retire it in full.
          if (command.remaining) openRequirements = command.remaining;
          else if (command.op === "observe" && note) openRequirements = [note];
          reviewedQuestion = review.op === "ask" && command.op === "observe"
            ? { image: desktop.image, request, revision, history: history.length + 1 } : undefined;
          review = undefined;
          freshVisual = true;
          if (evidenceSource === "history") evidenceSource = "live";
          feedback = command.remaining
            ? "Check openRequirements against the user's request, receipts and current view. The review did not send any input."
            : "Result review requested more work. Continue from the current desktop using the evidence and notes. No review action was sent.";
          history.push({ command: command.remaining ? { op: "observe" } : command, result: "review only", displayID });
          continue;
        }
        if (recall) {
          // A historical attachment can never authorize current input.
          recall = undefined;
          freshVisual = true;
          if (evidenceSource === "history") evidenceSource = "live";
          feedback = "Back on the live desktop. No action was sent from a historical picture.";
          history.push({ command, result: "return to live view only", displayID });
          continue;
        }
        if (command.op === "stop" || command.op === "hangup" || command.op === "pause") {
          // Difficulty completing a task is never consent to change the
          // microphone or abandon work. Validate an operator suggestion
          // against actual user speech, independently of visible content.
          if (r.fromVoice && this.o.steerSpeech) {
            const mode = await this.o.steerSpeech({
              active: r.instruction, spoken: gate?.amendments.at(-1) ?? request.instruction,
              provisional: false, paused: false,
            }, signal).catch(() => undefined);
            this.barrier(r, revision);
            if (mode !== command.op) {
              feedback = "The user did not request that control. Continue the task from the current evidence. " +
                "If a missing decision prevents further work, ask a concrete question.";
              freshVisual = true;
              continue;
            }
          }
          if (command.op === "pause") {
            this.pauseUntilResumed(r);
            continue;
          }
          const end = command.op === "hangup" ? r.hangup : undefined;
          this.stop(command.op === "stop" ? "task" : "session");
          end?.();
          return;
        }
        if (command.op === "nativeCanvas") {
          if (!native) throw new ModelError("format");
          const proposal = command, frame = desktop;
          const valid = () => frame.current() && native.valid(proposal);
          r.canvas = true;
          this.update({ phase: "acting", caption: this.words.acting });
          const result = await this.o.canvases?.command?.(command.step, desktop.layout, signal, valid)
            ?? { code: "execution_failed" as const };
          this.barrier(r, revision);
          r.canvas = false;
          if (result.code && !valid()) {
            if (await native.receipt(command, false, "stale_observation")) continue;
            throw new Halt(this.words.sequenceChanged);
          }
          if (!await native.receipt(command, result)) throw new Halt(this.words.inputNotSent);
          if (!result.code) receiptsByOp.canvas = (receiptsByOp.canvas ?? 0) + 1;
          continue;
        }
        if (command.op === "canvas") {
          const canvases = this.o.canvases;
          if (!canvases) {
            feedback = "Canvas is unavailable in this session.";
            continue;
          }
          r.canvas = true;
          this.update({ phase: "acting", caption: this.words.acting });
          const reply = await canvases.run({
            action: command.action, id: command.id, fresh: command.fresh,
            ...(command.reference && { reference: {} }),
          }, r.instruction, signal, tokens => {
            this.barrier(r, revision);
            this.update({ usage: this.panel.usage + tokens });
          }, command.reference ? { image: desktop.image, size: [...desktop.layout.size] } : undefined);
          this.barrier(r, revision);
          r.canvas = false;
          history.push({ command, result: "canvas", displayID });
          receiptsByOp.canvas = (receiptsByOp.canvas ?? 0) + 1;
          feedback = reply;
          continue;
        }
        const targetScreen = command.op === "mark" ? undefined : commandScreen(command, desktop);
        if (targetScreen != null && targetScreen !== displayID) {
          const next = await display.next(signal, r.submissionID, targetScreen);
          this.barrier(r, revision);
          if (!next || !next.current() || next.layout.activeDisplayID !== targetScreen ||
              !sameVideoDesktop(desktop.layout, next.layout) || desktop.boundary?.inputRevision == null ||
              next.boundary?.inputRevision !== desktop.boundary.inputRevision || !sameSpeech(request) ||
              (this.o.nativeSession && !this.o.nativeSession.valid(command))) throw new Halt(this.words.sequenceChanged);
          sideDiveDiagnostic("session.screen_handoff", { from: displayID, to: targetScreen,
            generation: next.layout.generation, command: command.op }, r.submissionID);
          desktop = next;
          ({ activeDisplayID: displayID, displays } = desktop.layout);
        }
        if (command.op === "mark" || command.op === "clear") {
          if (command.op === "clear") {
            this.o.finished?.clear();
            this.remove();
          }
          else {
            const detached = native?.separateInput && command.shape.type === "computer.label" &&
              command.shape.at.some((p, i) => p >= desktop.layout.size[i]);
            const marks = detached ? [] : displayMarks(desktop, command.shape, this.o.preferences().speed);
            sideDiveDiagnostic("session.overlay", { shape: command.shape.type, visible: marks.length,
              screens: desktop.layout.displays.length }, r.submissionID);
            if (!marks.length) {
              // A plain reply uses the existing card, even if its proposed
              // anchor is in the padding between displays. Never move a
              // spatial mark or an input to another location.
              if (native?.separateInput && command.shape.type === "computer.label" && desktop.current() &&
                  native.valid(command) && this.o.desktopReply?.(command.shape.text)) {
                await native.receipt(command, true);
                history.push({ command, result: "desktop reply", displayID });
                continue;
              }
              if (this.o.nativeSession && await this.o.nativeSession.receipt(command, false, "outside_display")) continue;
              if (this.o.nativeSession) throw new Halt(this.words.sequenceChanged);
              history.push({ command, result: "overlay outside visible displays", displayID });
              continue;
            }
            const { canvases } = this.o;
            let applied = false;
            if (native && canvases?.drawNative && marks.length === 1) {
              const proposal = command, frame = desktop;
              r.canvas = true;
              const result = await canvases.drawNative(marks[0], canvasGroup,
                () => !signal.aborted && frame.current() && native.valid(proposal));
              this.barrier(r, revision);
              r.canvas = false;
              if (result === "failed" || result === "stale") {
                if (await native.receipt(command, false, result === "stale" ? "stale_observation" : "execution_failed"))
                  continue;
                throw new Halt(this.words.sequenceChanged);
              }
              applied = result === "applied";
            }
            if (!applied) this.show(addDisplayMarks(this.marks, marks));
          }
          receiptsByOp[command.op] = (receiptsByOp[command.op] ?? 0) + 1;
          if (this.o.nativeSession) await this.o.nativeSession.receipt(command, true);
          history.push({ command, result: "overlay only", displayID });
          continue;
        }
        if (command.op === "inspect") {
          inspection = { displayID, generation: desktop.layout.generation, expectedTitle: command.expectedTitle,
            capturedAt: displays.find(d => d.role === "main")?.captureTime ?? 0 };
          pendingInspection = true;
          if (this.o.nativeSession) await this.o.nativeSession.receipt(command, true);
          history.push({ command, result: "inspection requested, no input", displayID });
          continue;
        }
        if (command.op === "wait") {
          waiting = { command, displayID, remaining: command.ms };
          continue;
        }
        if (command.op === "observe") {
          if (command.review) {
            freshVisual = true;
            feedback = "Review the request against this new image and the recorded results. No action was dispatched for this observation.";
          }
          history.push({ command, result: "observed", displayID });
          continue;
        }
        const grid = commandGrid(command);
        if (grid && grid.some((v, i) => v !== desktop.layout.size[i])) {
          history.push({ command, result: "not_sent", reason: "stale_coordinates", displayID, attempt: ++attempt });
          freshVisual = true;
          feedback = "No input sent. The declared grid differs from the current image size. Locate the control on the current picture.";
          continue;
        }
        const mapped = command.op === "peek" ? { peek: command.displayID } : mapDisplayInput(command, desktop);
        if (!mapped) {
          if (this.o.nativeSession && !await this.o.nativeSession.receipt(command, false))
            throw new Halt(this.words.inputNotSent);
          feedback = "No input sent. Use the latest visible display and its current image coordinates.";
          continue;
        }
        if ("peek" in mapped) {
          if (!displays.some(d => d.displayID === mapped.peek)) {
            feedback = "Unknown display. Use a listed display ID.";
            continue;
          }
          inspection = undefined;
          peek = mapped.peek;
          history.push({ command, result: "view switched only, no input", displayID });
          continue;
        }
        // Receiver roles describe what was observed. The proposal itself
        // specifies literal input or a chord. Native dispatch rechecks focus.
        if (fromPreview) mapped.fromPreview = true;
        // Batch continuations already checked the target on the frame
        // following the last receipt. The native peer owns its own fence.
        if (!this.o.nativeSession && !continuingBatch && mapped.input.displayID === displayID &&
            desktop.unchanged && referencesObservation(command)) {
          const proposed = command;
          mapped.targetPresent = fresh => observedTargetPresent(proposed, fresh);
        }
        if (reached && (command.op === "click" || command.op === "drag")) {
          mapped.expectedReceiver = reached;
          mapped.sampledPointer = desktop.layout.cursorPosition;
        }
        const step = mapped.step;
        // Duplicate response IDs are rejected at the stream boundary. A new
        // proposal on a fresh observation is independent of prior coordinates,
        // the observed pixel delta and the number of earlier clicks.
        r.actionScope = native?.separateInput ? inputScope(command) :
          step.op === "type" || step.op === "key" || step.op === "hotkey" ? "keyboard" : "pointer";
        const actionLookup = r.lookup = native?.separateInput ? new AbortController() : undefined;
        const actionSignal = actionLookup ? AbortSignal.any([signal, actionLookup.signal]) : signal;
        this.update({ phase: "acting", caption: this.words.acting });
        let result: DisplayResult | undefined;
        try {
          await r.live.dispatch(command.op === "move" ? "move" : step.op === "open_app" ? "open_app" : step, async authorize => {
            // Keep a reservation (never a grant) across a new ASR revision.
            // A token can arrive while hit-testing. If and only if speech was
            // the reason authorize was never called, wait for this same user
            // task and redo every check against the original observation.
            // No target, approval, delivery or uncertain receipt is retried.
            const prompt = displayConfirmation(command);
            if (prompt) mapped.input.reviewRequested = true;
            let interrupted: boolean;
            do {
              interrupted = false;
              result = await display.execute(mapped, desktop, actionSignal, r.submissionID, async target => {
                this.barrier(r, revision);
                if (prompt) {
                  await this.confirmReceiver(r, revision, target.name, prompt);
                  return true as const;
                }
              }, () => {
                if (actionSignal.aborted || !sameSpeech(request) || (this.o.nativeSession && !this.o.nativeSession.valid(command!))) return false;
                if (blocked(progress)) {
                  interrupted = !prompt;
                  return false;
                }
                return authorize();
              }, this.o.nativeSession?.observeDispatch?.(command!));
              if (actionLookup?.signal.aborted && result.dispatch === "not_sent") {
                result = { dispatch: "not_sent", reason: "user_input_changed" };
                break;
              }
              if (!interrupted || result.dispatch !== "not_sent") break;
              sideDiveDiagnostic("session.awaiting_speech", { command: command.op }, r.submissionID);
              // Do not wait inside native receiver access. No permission or
              // pointer passthrough is active while listening.
              await awaitVoice(revision, progress);
              this.barrier(r, revision);
            } while (sameSpeech(request) && desktop.current() && !signal.aborted);
            return { text: "", error: result.dispatch !== "sent",
              receipt: { dispatch: result.dispatch, no_replay: result.dispatch === "uncertain" } };
          });
        } finally {
          r.lookup = undefined;
          r.actionScope = undefined;
          // A thrown call after admission is also an unresolved delivery.
          if (result) r.pending = result.dispatch === "uncertain";
        }
        // The ledger accepts a final release receipt even after cancellation.
        // Only the active turn can update the journal, editor or review state.
        this.check(r);
        // Physical input or speech may have invalidated the reservation
        // during lookup. Never attach the old proposal to the new picture.
        if (r.dirty && !r.pending && result?.dispatch === "not_sent") continue;
        if (!result) throw new Halt(this.words.pending);
        const { dispatch, reason } = result;
        const delivered = nativeStep(command, desktop, mapped, result);
        const { row } = delivered;
        row.attempt = ++attempt;
        const { toggle, scrollPosition } = row;
        if (dispatch === "sent") {
          afterMs = result.afterMs;
          pendingFrame = { row, pane: delivered.pane };
          r.displayReceipts++;
          receiptsByOp[command.op] = (receiptsByOp[command.op] ?? 0) + 1;
        }
        sideDiveDiagnostic("session.native_result", {
          modelTurn: calls, continuingBatch, command: command.op, dispatch, reason, displayID, afterMs: result.afterMs, foreground: result.foreground,
          foregroundDisplayID: result.foregroundDisplayID,
          textEffect: result.textEffect,
          clicksSent: command.op !== "click" || dispatch === "uncertain" ? undefined :
            dispatch === "sent" ? command.count ?? 1 : 0,
          toggleEffect: toggle && (toggle.before === toggle.after ? "unchanged" : "changed"),
          wheelDirection: dispatch === "sent" ? wheelDirection(command) : undefined,
          scrollAxis: scrollPosition?.axis,
          scrollEffect: scrollPosition && (scrollPosition.before === scrollPosition.after ? "unchanged" : "changed"),
          nativeReceipts: r.displayReceipts,
        }, r.submissionID);
        gate?.record(row);
        if (dispatch === "uncertain") {
          // The drop may have moved a window. Keep the uncertain, no-replay
          // ledger entry. Only the helper can attest that it posted mouse-up.
          if (command.op === "drag" && reason === "drag_destination_changed" &&
              result.dragReleased && result.afterMs != null && native?.separateInput && !r.dirty &&
              native.valid(command) && await native.receipt(command, { dragReleasedAt: result.afterMs }, reason)) {
            r.pending = false;
            history.push(row);
            journal.sent(turn, row, desktop);
            continue;
          }
          // Launching and becoming frontmost are distinct. Only a measured
          // focus timeout can be reported as such. Never replay the launch
          // or issue queued actions intended for its unverified receiver.
          if (command.op === "open_app" && reason === "application_not_frontmost" && this.o.nativeSession &&
              await this.o.nativeSession.receipt(command, false, reason)) {
            r.pending = false;
            history.push(row);
            journal.sent(turn, row, desktop);
            continue;
          }
          throw new Halt(this.words.pending);
        }
        if (dispatch === "sent") row.receipt = r.displayReceipts;
        history.push(row);
        journal.sent(turn, row, desktop);
        if (this.o.nativeSession && dispatch === "sent") {
          if (command.op === "open_app" && result.foregroundDisplayID != null)
            await this.o.nativeSession.receipt(command, true, undefined, result.foregroundDisplayID);
          else await this.o.nativeSession.receipt(command, true);
        }
        // The existing parallel scope read may also identify a one-input
        // request. A separately verified placement keeps its own receipt.
        // Only the actual press may advance this request to review.
        if (remainder?.length && dispatch === "sent" && !command.verify && result.afterMs != null &&
            !signal.aborted && sameSpeech(request)) {
          batch = { steps: remainder, origin: continuingBatch && pending ? pending.origin : desktop,
            request, previous: command, afterMs: result.afterMs, revision };
        }
        const single = !remainder?.length && !continuingBatch && r.displayReceipts === (reached ? 2 : 1) &&
          brief?.verifyAfter === command.op && sameSpeech(request);
        if (dispatch === "sent" && this.o.reviewDisplayResult && (command.verify || single)) {
          review = { op: "verify" };
          freshVisual = true;
          this.o.prepareReview?.(r.submissionID, reviewSource(this.history, r.submissionID));
          sideDiveDiagnostic("session.display_review", {
            modelTurn: calls, nativeReceipts: r.displayReceipts, priorTurns: previous.length, direct: true,
            ...(single && !command.verify && { fromScope: true }),
          }, r.submissionID);
        }
        if (dispatch === "not_sent") await this.checkControlRefusal(r, reason);
        if (dispatch === "not_sent" && reason === "screen_recording_denied") throw new Halt(this.words.recordingDenied);
        if (dispatch === "not_sent" && this.o.nativeSession) {
          // Confirm a definite miss to the same operator. Unknown delivery,
          // withdrawal and physical takeover never trigger a second attempt.
          // A preflight can span a transport loss. The host has proved it
          // sent nothing. Resolve an expired or withdrawn proposal before
          // interpreting any generic receiver error as a user takeover.
          if (reason !== "user_input_changed" && !this.o.nativeSession.valid(command)) {
            if (await this.o.nativeSession.receipt(command, false, "stale_observation")) continue;
            throw new Halt(this.words.sequenceChanged);
          }
          const missed = ((r.fromVoice || native?.separateInput) && (reason === "user_input_changed" || reason === "input_cancelled")) ||
            reason === "target_unavailable" || reason === "desktop_target_unavailable" ||
            reason === "desktop_target_changed" || reason === "point_title_mismatch" ||
            reason === "pointer_receiver_changed" || reason === "pointer_not_at_target" ||
            reason === "drag_destination_changed" || reason === "keyboard_target_changed" ||
            reason === "keyboard_target_unavailable" || reason === "keyboard_display_mismatch" ||
            reason === "shortcut_unavailable" || (command.op === "open_app" &&
              // checkControlRefusal already handled system permission loss.
              // A denied app action can still return its independent lookup.
              ((reason === "access_denied" && this.o.nativeSession.combinedApplication?.(command)) ||
               reason === "application_not_found" || reason === "application_ambiguous" ||
               reason === "application_unavailable" || reason === "application_launch_failed" ||
               reason === "application_identity_changed" || reason === "invalid_application"));
          if (!missed || !await this.o.nativeSession.receipt(command, false, reason)) throw new Halt(this.words.inputNotSent);
          continue;
        }
        // A lost input boundary is independent of the operation. The Mac
        // can reject even a resolved launch when the user takes over.
        if (dispatch === "not_sent" && reason === "user_input_changed") {
          r.blockedUntil = Math.max(r.blockedUntil, Date.now() + pauseTime.motion);
          feedback = "No input delivered. The user interacted with the desktop. Recheck focus and current pixels. Preserve their changes.";
          continue;
        }
        if (command.op === "open_app") {
          if (dispatch === "sent") {
            inspection = undefined;
            feedback = "macOS verified the requested application in front. Inspect the new screen. Nothing inside the application was changed by launching it.";
          } else {
            feedback = "Application was not opened (" + (reason ?? "changed") + ").";
          }
          continue;
        }
        if (dispatch === "not_sent" && (reason === "target_unavailable" || reason === "desktop_target_unavailable") &&
            (command.op === "click" || command.op === "scroll")) {
          // No receiving app at this position. Reground from a new image
          // without retaining the failed proposal as the visual context.
          freshVisual = true;
          inspection = { displayID, generation: desktop.layout.generation,
            capturedAt: displays.find(d => d.role === "main")?.captureTime ?? 0 };
          pendingInspection = true;
          feedback = "No input delivered. No receiver at that point. Locate the intended control in the new image before acting.";
          continue;
        }
        if (dispatch === "not_sent" && reason === "observation_changed") {
          freshVisual = true;
          feedback = "No input delivered. The referenced control or text changed during planning. Locate it again on the new picture.";
          continue;
        }
        if (dispatch === "not_sent" && reason === "point_title_mismatch") {
          freshVisual = true;
          inspection = { displayID, generation: desktop.layout.generation,
            expectedTitle: command.op === "click" ? command.expectedTitle : undefined,
            capturedAt: displays.find(d => d.role === "main")?.captureTime ?? 0 };
          pendingInspection = true;
          feedback = "No click sent. The observed title at the point did not match the title specified by the command.";
          continue;
        }
        if (dispatch === "not_sent") {
          freshVisual = true;
          feedback = "No input delivered. The last " + command.op + " never occurred. " +
            "Do not assume any target, focus or selection changed. Native result: " + (reason ?? "changed") +
            ". Reassess the current picture, the user's instruction and the actual receiver.";
          continue;
        }
        if (toggle) {
          feedback = "This same control was " + (toggle.before ? "on" : "off") + " and is now " + (toggle.after ? "on" : "off") +
            ". This receipt only identifies the state change at the point.";
          continue;
        }
        if (scrollPosition) {
          feedback = wheelFeedback(command, scrollPosition);
          continue;
        }
        feedback = result.hit ? "Input reached a Dock " + result.hit + "." : "Input delivered. Check the result in the next picture.";
      } catch (error) {
        if (this.run === r && r.dirty && !r.controller.signal.aborted && !r.pending) continue;
        throw error;
      } finally {
        changes.suspend();
        releaseControl?.();
      }
    }
    throw new Changed();
  }

}
