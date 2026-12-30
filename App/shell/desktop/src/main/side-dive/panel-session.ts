import { type ListeningFailure, type SpokenWindow } from "./live-input.js";
import type { SpeechReview } from "./speech-planning.js";
import { SpeechFrames, type LocateSpeech } from "./speech-frames.js";
import type { ConcurrentInput, ConcurrentVerdict } from "./concurrent-model.js";
import { claimPanelTiming } from "./planning-metrics.js";
import { Changed, LiveSession, type LiveTurn } from "./live-session.js";
import type { TaskHandoff } from "./work-state.js";
import { type DecodePicture } from "./same-picture.js";
import { randomUUID } from "node:crypto";
import { SessionTasks } from "./tasks.js";
import type { FinishedMarks } from "./finished-marks.js";
import type { SideDivePermissions, SideDivePreferences } from "@memmy/desktop-interface";
import { type Point, sameWindow, type Frame, type Mark, type Outcome, type PanelState, type View } from "./contract.js";
import { messages } from "./panel-messages.js";
import type { beforeInput } from "./context.js";
import type { DraftReading } from "./clipboard.js";
import type { DisplayJournal } from "./display-journal.js";
import { type ConfirmedCommand } from "./feedback.js";
import { type Pacing } from "./pacing.js";
import type { ReviewPoint } from "./watch.js";
import { hasInputBoundary, inputConflicts, type InputNotice, type InputScope } from "./input-boundary.js";
import { ModelError, type Conversation, type Planner } from "./model-protocol.js";
import type { TypingStream } from "./typing-stream.js";
import type { Anchor } from "./quick.js";
import type { NativeTask } from "./native.js";
import type { NativeSession } from "./native-session.js";
import type { CanvasPort } from "./canvas.js";
import type { FrameNotice, ScreenFeed, Target } from "./watch.js";
import { dialogueLimit, type SideDivePreferencesStore } from "./preferences.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";

export interface PanelOptions {
  memory?: import("./memory.js").SideDiveMemory;
  nativeSession?: Pick<NativeSession, "valid" | "receipt"> &
    Partial<Pick<NativeSession, "observeDispatch" | "combinedApplication" | "close" | "interruptBeforeInput" | "physicalInput" | "separateInput">>;
  desktopReply?(text: string): boolean;
  feed: ScreenFeed;
  readControlPermissions?(): Promise<SideDivePermissions>;
  manageControlPermissions?(): Promise<unknown>;
  current?(): boolean;
  plan: Planner;
  replan?: Planner;
  planSpeech?: Planner;
  canTransfer?: boolean;
  decodePicture?: DecodePicture;
  prepareRealtime?(source?: "voice" | "handoff" | "display"): void;
  acknowledge?(submissionID: string, report: unknown): void;
  primeReview?(submissionID: string): void;
  prepareSpokenReview?(submissionID: string): (() => void) | undefined;
  openSpeech?(): import("./live-input.js").SpeechInput | undefined;
  observeDuringInput?(image: string, current: () => boolean): boolean;
  reviewOpening?(input: ConcurrentInput, signal: AbortSignal): Promise<ConcurrentVerdict | undefined>;
  reviewPicture?(input: ConcurrentInput, signal: AbortSignal): Promise<ConcurrentVerdict | undefined>;
  locateSpeech?: LocateSpeech;
  yieldDragFocus?(pid: number, window: number): boolean;
  endReview?(): void;
  endModel?(): void;
  captureHangup?(): (() => void) | undefined;
  restoreUnsent?(text: string, action?: "retry" | "edit"): void;
  canvases?: CanvasPort;
  preferences(): SideDivePreferences;
  historyStore?: Pick<SideDivePreferencesStore, "readHistory" | "saveHistory">;
  en: boolean;
  changed(state: PanelState): void;
  draw(marks: readonly Mark[]): void;
  finished?: Pick<FinishedMarks, "remember" | "clear">;
  pointer?(): Point | undefined;
}

export type Focus = { app: string; window?: number; pid?: number };
export type ObservationScope = "exact" | "button" | "read" | "key" | { editor: Frame };
// work records where a confirmed edit took place. It can keep the original
// draft constraint through a review, never address a window or authorize input.
export type DraftContext = { draft: DraftReading; work?: Required<Focus> };
export type Pointed = { target: Target; window: number; anchor: Anchor };
export type Warm = {
  duringInput: boolean;
  pointed?: Pointed;
  target: Target;
  controller: AbortController;
  background: boolean;
  task?: NativeTask;
  ready?: Promise<View | undefined>;
  expires?: NodeJS.Timeout;
};
export type PanelOwner = {
  priorDraft?: DraftReading;
  // A completed action in a different app may carry a constraint forward.
  // Never offer it to that action as a destination, observation or permission.
  deferredRead?: DraftContext;
  warm?: Warm;
  openingWindow?: Required<Focus>;
  prepared?: View;
  submittedAt?: number;
  nextPicture?: boolean;
  pictureAfter?: number;
  onFeedback?: (notice?: FrameNotice) => void;
  attempted?: boolean;
  countdown?: { frame: Frame; point: ReviewPoint; pacing?: Pacing; requiredAfter?: number; commandID?: string };
  controller: AbortController;
  task?: NativeTask;
  instruction: string;
  submissionID: string;
  // An incoming native command needs execution authority, but isn't a new user task.
  taskID: number | undefined;
  fromVoice: boolean;
  speechID?: string;
  speechReview?: SpeechReview;
  spokenWindow?: SpokenWindow;
  canvas?: boolean;
  readingCanvas?: number;
  guideOnly: boolean;
  annotationTarget?: Required<Focus> & { launch: number };
  guide?: { app: string; line: string };
  confirmedGuide?: Target;
  pointed?: Pointed;
  revision: number;
  decisionForeground?: number;
  blockedUntil: number;
  motionUntil: number;
  draft: boolean;
  speech?: "recognizing" | "manual";
  voiceInput?: { wait: Promise<void>; release(): void };
  hangup?: () => void;
  dirty: boolean;
  sent: Map<string, { batch: number; tree?: string; reconsidered?: true; noReplay?: boolean }>;
  responses: Map<string, number>;
  recentCommands: ConfirmedCommand[];
  displayReceipts?: number;
  progressFrame?: Frame;
  typingClock?: { stream: TypingStream; at: number; native?: Outcome["liveDispatchTime"] };
  preceding?: ReturnType<typeof beforeInput>;
  cursor?: Mark;
  pending: boolean;
  actionScope?: InputScope;
  lookup?: AbortController;
  activity?: InputNotice;
};

export type PanelRun = PanelOwner & { live: LiveTurn };
type Run = PanelRun;

export class Halt extends Error {}
class ControlDenied extends Halt {}
const haltReasons = [
  "cancelReview", "guide", "target", "reference", "sequenceChanged", "fillChanged",
  "spokenTargetChanged", "missing", "denied", "failed", "unverified", "pending", "copyChanged",
  "paused", "limited", "nowrite", "noSignal", "mismatch", "titleMismatch", "appUnconfirmed", "selfCovered",
  "appNotOpened", "inputNotSent", "desktopUnavailable", "accessibilityDenied", "recordingDenied",
  "controlLimited", "inputUnavailable",
] as const;
export const pauseTime = { motion: 720, key: 1350, input: 1050 };

// Panel state, voice lifetime, takeover and native receipts are shared.
// There is no route from this controller into an instruction interpreter.
// Each concrete session supplies exactly one submission protocol.
export abstract class PanelSession<Options extends PanelOptions, Owner extends PanelOwner> {
  readonly timing = claimPanelTiming();
  protected readonly runtime: LiveSession<Owner>;
  protected speechFrames?: SpeechFrames;
  protected preparingReview?: { id: string; owner: AbortSignal; cancel(): void };
  protected get run() { return this.runtime?.task; }
  protected warm?: Warm;
  protected previous?: Anchor;
  protected pointed?: Pointed;
  protected marked?: Frame;
  protected locating = false;
  protected history: Conversation[] = [];
  protected marks: Mark[] = [];
  protected lastFocus?: Focus;
  protected foregroundRevision = 0;
  protected lastRead?: DraftContext;
  protected readonly tasks = new SessionTasks();
  protected suspended?: TaskHandoff;
  // The server's terminal IDs are separate from local receipt sequence numbers.
  protected readonly terminalInputs = new Set<string>();
  // A global point can remain the origin of a visible animation without
  // being an input location in another window or an attached panel.
  protected pointerPosition?: { point: Point; surface?: Frame; sheet?: readonly number[]; rebind?: boolean };
  protected closed = false;
  protected editingMenu = false;
  protected words: ReturnType<typeof messages>;
  protected panel: PanelState;
  protected voiceTurn = 0;
  // Kept only for this panel. A conversational reply is never a task result.
  protected voiceOutcome?: { phase: "done" | "waiting" | "error"; caption: string; answer?: string };
  protected previewId = 0;
  protected previewMark?: Mark;
  protected currentPreview?: () => boolean;
  protected reviewCounter = 0;
  protected review?: { id: number; commandID?: string; resolve: (approved: boolean) => void };

  protected get proposalCheck(): import("./next-proposal.js").ProposalCheck | undefined { return undefined; }

  constructor(protected readonly o: Options) {
    this.history = o.historyStore?.readHistory() ?? [];
    this.runtime = new LiveSession<Owner>({
      checkProposal: this.proposalCheck,
      editing: () => this.editingMenu, onRetire: () => o.endReview?.(),
      feed: o.feed, plan: (...args) => o.plan(...args), replan: o.replan, planSpeech: o.planSpeech,
      current: () => o.current?.() !== false,
      openSpeech: () => o.openSpeech?.(), decodePicture: o.decodePicture,
      observeDuringInput: o.observeDuringInput, reviewPicture: o.reviewPicture,
      onReceipt: () => this.speechFrames?.refresh(), acknowledge: o.acknowledge, primeReview: o.primeReview,
      onVerdict: (id, verdict) => {
        const r = this.run;
        if (!r || r.submissionID !== id || this.closed || r.controller.signal.aborted) return;
        if (verdict.tokens) this.update({ usage: this.panel.usage + verdict.tokens });
        if (verdict.decision !== "stop") return;
        // Retire the active model and native task now. The ledger remains
        // responsible for settling the old dispatch before any replacement.
        const pending = r.pending;
        this.cancel();
        this.remove();
        this.update({ phase: "paused", caption: pending ? this.words.pending : this.words.changed, canResume: false });
      },
    }, this.timing);
    this.words = messages(o.en);
    this.panel = {
      phase: "ready",
      caption: "",
      listening: false,
      partial: "",
      busy: false,
      hasMarks: false,
      usage: 0,
      en: o.en,
      canResume: false,
    };
  }

  protected abstract get journal(): DisplayJournal | undefined;
  protected prepareWorker?(): void;
  protected clearWorker?(): void;
  protected onPartial?(text: string, id: number): void;
  protected onDraft?(hasText: boolean, text: string): void;
  protected handoff?(old: Owner & { live: LiveTurn }): TaskHandoff | undefined;
  abstract prime(target?: Target): void;
  abstract openSpeech(source?: "microphone" | "transcript"): import("./live-input.js").SpeechInput | undefined;
  abstract submit(raw: string, fromVoice?: boolean, speechID?: string, origin?: SpokenWindow, requestSignal?: AbortSignal): Promise<void>;

  protected dropWarm() {
    this.clearPreview();
    const warm = this.warm;
    if (!warm) return;
    this.warm = undefined;
    clearTimeout(warm.expires);
    warm.controller.abort();
    warm.task?.dispose();
    this.o.feed.clear();
    this.speechFrames?.refresh();
  }
  private nativeWork?: string;
  setNativeWork(title?: string) {
    if (this.closed || this.nativeWork === title) return;
    this.nativeWork = title;
    this.o.changed(this.state);
  }
  canContinueNativeWork(offered: boolean) {
    const r = this.run;
    return !this.closed && this.panel.listening && !this.panel.canResume && !this.review &&
      !this.runtime.pendingReceipt && !r?.pending && !r?.dirty && !r?.countdown && !r?.canvas &&
      (!offered || !!r?.live.awaitingAuthorization);
  }
  // A new utterance can replace the visible card before the voice
  // delegate reads its result. Never use a conversational card as a receipt.
  get taskReceipt() {
    return this.panel.caption || this.voiceOutcome?.answer;
  }
  get state() {
    // A drained command batch releases the local executor. The provider
    // can still be working on the same task between batches.
    const s = this.panel;
    if (this.nativeWork != null && s.listening && s.phase === "ready" && !s.reconnecting &&
        !s.partial && !s.repeatSpeech && !s.canResume && !s.reviewId &&
        (!s.caption || s.caption === this.words.listening || s.caption === this.words.stop))
      return { ...s, caption: this.nativeWork || (this.o.en ? "Working…" : "正在处理…") };
    return { ...this.panel };
  }
  // A launcher key is distinct from Stop. Restrict the close hint to
  // known work before dispatch. Approval, countdown and takeover stay cancellable.
  canHintClose() {
    const r = this.run;
    return !!r && !this.closed && !this.review && !this.editingMenu && !this.panel.canResume &&
      !r.controller.signal.aborted && !r.draft && !r.speech && !r.dirty && !r.canvas &&
      !r.countdown && !r.pending && !r.cursor && !r.actionScope &&
      (this.panel.phase === "thinking" || (this.panel.phase === "looking" && !r.fromVoice));
  }
  private voiceFailure = false;
  private nextControlId = 0;
  private openingControlId?: number;
  protected update(values: Partial<PanelState>) {
    if (this.closed) return;
    if ((values.phase && values.phase !== "error") || (values.caption != null && values.caption !== this.panel.caption))
      delete this.panel.controlPermissionId;
    if (values.phase != null || values.caption != null) this.voiceFailure = false;
    if (values.phase && values.phase !== this.panel.phase) this.timing?.({ kind: "phase", phase: values.phase });
    this.panel = { ...this.panel, ...values, busy: !!this.run, hasMarks: this.marks.length > 0 };
    if (!this.panel.listening || (values.partial != null && !values.repeatSpeech))
      delete this.panel.repeatSpeech;
    // Token or overlay updates do not replace a provisional answer. A
    // status change, a failure and the final reply all retire its preview.
    if (!values.previewReply && (values.phase != null || values.caption != null || !this.run))
      delete this.panel.previewReply;
    const keepConversation = this.panel.reply?.voiceTurn != null && this.panel.listening && this.run &&
      !this.review && !this.panel.partial && ["thinking", "looking", "acting"].includes(this.panel.phase);
    if (!values.reply && !keepConversation && (values.phase != null || values.caption != null || values.partial))
      delete this.panel.reply;
    this.o.changed(this.state);
  }

  // Only a native rejection or an independent helper check can offer settings.
  // A missed target, a stale session or model text alone proves no permission loss.
  protected async checkControlRefusal(r: Run, reason?: string) {
    const denied = reason === "accessibility_denied";
    if (!denied && reason !== "access_denied" && reason !== "input_monitor_unavailable" &&
        reason !== "target_unavailable" && reason !== "desktop_target_unavailable" &&
        reason !== "keyboard_target_unavailable") return;
    const state = await this.o.readControlPermissions?.().catch(() => undefined);
    this.check(r);
    if (state?.helperAvailable && state.accessibility === "required")
      throw new ControlDenied(this.words.accessibilityDenied);
    // A selected-app grant alone cannot tell us why a target was missed.
    if (state?.helperAvailable && state.accessibility === "granted") {
      if (state.controlStatus === "limited" && (denied || reason === "access_denied"))
        throw new ControlDenied(this.words.controlLimited);
      if (denied) throw new ControlDenied(this.words.inputUnavailable);
    }
    if (denied) throw new ControlDenied(this.words.accessibilityDenied);
  }

  async controlPermissions(id: number, open: boolean) {
    const current = () => !this.closed && !this.run && this.o.current?.() !== false &&
      this.panel.phase === "error" && this.panel.controlPermissionId === id;
    if (!current() || this.openingControlId === id) return;
    if (open) {
      if (!this.o.manageControlPermissions || this.panel.partial) return;
      this.openingControlId = id;
      try {
        // Dismissing the guide is a normal cancellation, not a failed launch.
        if (await this.o.manageControlPermissions() === false) return;
      } catch {
        if (current()) {
          this.voiceOutcome = { phase: "error", caption: this.words.controlSettingsFailed };
          this.update({ caption: this.words.controlSettingsFailed, controlPermissionId: id });
        }
        return;
      } finally {
        if (this.openingControlId === id) this.openingControlId = undefined;
      }
    }
    if (!current()) return;
    const state = await this.o.readControlPermissions?.().catch(() => undefined);
    // A scope recheck cannot confirm whether the user added this particular app.
    if (current() && state?.helperAvailable && state.accessibility === "granted" && state.controlStatus !== "limited") {
      this.voiceOutcome = undefined;
      this.update({ phase: "ready", caption: this.words.controlRestored });
    }
  }
  protected note(speaker: Conversation["speaker"], message: string) {
    const device = speaker === "device";
    const matches = (item: Conversation) => (item.speaker === "device") === device;
    // Device events and dialogue have separate limits. A long desktop task
    // may produce dozens of receipts without replacing what the user said.
    const limit = device ? 30 : dialogueLimit;
    if (this.history.filter(matches).length >= limit)
      this.history.splice(this.history.findIndex(matches), 1);
    this.history.push(Object.freeze({
      speaker, message: device ? message.slice(0, 4000) : message,
      ...(speaker === "user" && this.run ? { submissionID: this.run.submissionID } : {}),
    }));
    if (!device && this.o.current?.() !== false) this.o.historyStore?.saveHistory(this.history);
  }
  protected show(marks: Mark[]) {
    this.marks = marks.slice(-12);
    if (!this.marks.length) {
      this.marked = undefined;
      this.pointed = undefined;
    }
    this.o.draw(this.marks);
    this.update({});
  }
  remove(index?: number) {
    this.show(index == null ? [] : this.marks.filter((_, i) => i !== index));
  }
  // A disappearing reply is visual only. In particular, dismiss() would
  // interrupt an in-flight task and discard its target.
  removeReplyMarks(removed: readonly Mark[]) {
    if (!this.closed && this.marks.some(mark => removed.includes(mark)))
      this.show(this.marks.filter(mark => !removed.includes(mark)));
  }
  dismiss(index?: number) {
    if (this.closed) return;
    if (this.warm?.pointed) this.dropWarm();
    this.pointed = undefined;
    this.previous = undefined;
    if (this.run) this.interrupt(this.run, this.words.changed);
    this.remove(index);
  }
  // Do not keep streaming a window after the answer. When the user moves or
  // closes it, remove stale marks using geometry alone, with no screen image.
  async checkMarks() {
    const shown = this.marked;
    if (!shown || this.closed || this.run || this.locating || !this.o.feed.locate) return;
    this.locating = true;
    try {
      const actual = await this.o.feed.locate(shown.pid, shown.window);
      if (this.marked === shown && !this.run && !sameWindow(shown, actual)) this.dismiss();
    } finally {
      this.locating = false;
    }
  }
  targetChanged() {
    if (this.closed) return;
    this.foregroundRevision++;
    this.speechFrames?.checkSurface();
    this.run?.live.checkSurface();
    if (this.run?.countdown) {
      this.interrupt(this.run, this.words.cancelReview);
      return;
    }
    const owner = this.run?.annotationTarget;
    if (owner && (owner.pid !== this.o.feed.target?.pid || owner.app !== this.o.feed.target.app)) {
      this.stop();
      return;
    }
    const pinned = this.run?.readingCanvas ?? this.run?.pointed?.target.pid;
    if (pinned != null && this.o.feed.target?.pid !== pinned) {
      this.stop();
      return;
    }
    if (this.warm && this.warm.target.pid !== this.o.feed.target?.pid) this.dropWarm();
    // AX-only views, the permission dialog and cursor travel may outlive
    // the video subscription. A foreground switch retires the decision,
    // not a native input which already owns its delivery ticket.
    const r = this.run;
    if (this.review) this.review.resolve(false);
    if (r && !r.pending && !r.live.awaitingAuthorization && !r.dirty && !r.canvas && r.live.decision && !r.live.decision.signal.aborted &&
        (r.live.frame || r.actionScope)) {
      r.live.discardPriorView();
      r.live.invalidate(new Changed());
    }
    if (!this.run) {
      this.clearPreview();
      this.previous = undefined;
      this.lastFocus = undefined;
      if (this.marks.length) this.remove();
    }
  }
  displaysChanged() {
    if (this.closed) return;
    this.speechFrames?.cancel();
    this.pointerPosition = undefined;
    this.o.finished?.clear();
    this.dropWarm();
    this.previous = undefined;
    this.remove();
    this.o.feed.clear();
    if (this.run) this.interrupt(this.run, this.words.changed);
  }
  protected discardSpokenReview() {
    const pending = this.preparingReview;
    this.preparingReview = undefined;
    pending?.cancel();
  }
  protected prepareSpokenReview(latest: FrameNotice) {
    if (this.preparingReview || this.run || this.closed || this.runtime.pendingReceipt ||
        !this.panel.listening || !this.panel.partial || this.editingMenu || this.review ||
        !this.o.prepareSpokenReview || !this.o.feed.streaming || this.o.current?.() === false) return;
    const origin = this.speechFrames?.windowAtOnset(true);
    if (!origin?.frame || origin.lost.aborted || latest.invalidated ||
        latest.pid !== origin.pid || latest.window !== origin.window ||
        latest.generation !== origin.frame.generation || (latest.revision ?? -1) <= origin.frame.revision) return;
    // A handshake can overlap speech. No microphone, picture, words or
    // suggested action can enter this channel before the final request.
    const id = randomUUID();
    const cancel = this.o.prepareSpokenReview(id);
    if (cancel) this.preparingReview = { id, owner: origin.lost, cancel };
  }
  protected get desktopFailure() {
    return this.o.feed.screenRecordingDenied ? this.words.recordingDenied : this.words.desktopUnavailable;
  }
  listening(enabled: boolean, reason?: ListeningFailure) {
    if (!enabled) {
      this.discardSpokenReview();
      this.speechFrames?.cancel();
      this.runtime.speech.clear();
      this.clearPreview();
      if (this.run?.speech === "recognizing") {
        // A disconnected recognizer cannot tell us what the user said.
        // Keep the previous task paused until explicit resume or replacement.
        this.run.speech = "manual";
        this.dropWarm();
      }
    }
    this.update({
      listening: enabled,
      connecting: enabled && this.o.nativeSession && this.o.preferences().realtimeAudio ? true : undefined,
      reconnecting: undefined,
      heard: undefined,
      partial: "",
      ...(reason ? { phase: "error" as const,
        caption: reason === "limit" || reason === "authorization" || reason === "history" ? this.words.model[reason] :
          reason === "desktopUnavailable" ? this.desktopFailure : this.words[reason] } :
        enabled && this.voiceFailure ? { phase: "ready" as const, caption: "" } : {}),
    });
    if (reason) this.voiceFailure = true;
  }
  voiceTransport(reconnecting: boolean, repeat: boolean) {
    if (this.closed || !this.panel.listening) return;
    this.update({ connecting: undefined, reconnecting: reconnecting || undefined,
      ...(repeat && !reconnecting && { partial: "", repeatSpeech: true as const }) });
  }
  // Hold only dispatch while microphone input could still be noise.
  // The release belongs to this run and must never resume a replacement.
  holdVoiceInput(starting = false) {
    const r = this.run;
    if (!r || r.voiceInput || this.closed || (!starting && !this.panel.listening)) return;
    let release!: () => void;
    const wait = new Promise<void>(done => { release = done; });
    const hold = (r.voiceInput = { wait, release });
    return (retire: boolean) => {
      if (r.voiceInput !== hold) return;
      r.voiceInput = undefined;
      release();
      if (retire && this.run === r && !this.closed) this.pauseUntilResumed(r);
    };
  }
  voiceBegan() {
    if (this.closed || !this.panel.listening) return;
    if (this.panel.repeatSpeech) this.update({ partial: "" });
    this.clearPreview();
    const r = this.run;
    if (!r) {
      if (!this.o.preferences().realtimeAudio) this.readyForSpeech();
      this.prime();
      return;
    }
    if (!this.review) this.pauseForSpeech(r);
  }
  // Warm the transport only. Streaming audio requires explicit opt-in.
  // Live navigation is separately admitted by the display session.
  protected readyForSpeech() {
    if (this.panel.listening && !this.closed && !this.editingMenu && !this.review &&
        this.o.current?.() !== false)
      this.o.prepareRealtime?.();
  }
  protected pauseForSpeech(r: Run) {
    if (r.draft || r.speech) return;
    // A slow first transcript must not let the prior task start acting.
    // Overlap the foreground read with recognition, never a write.
    this.timing?.({ kind: "speech_pause" });
    sideDiveDiagnostic("session.speech_pause", { pending: r.pending, reserved: r.live.awaitingAuthorization }, r.submissionID);
    r.speech = "recognizing";
    this.interrupt(r, this.words.listening);
    // Interrupting an in-flight native write also retires its Run. The
    // replacement speech owns a new read-only observation even in that case.
    // A new plan can start now. That write still owns its exact receipt.
    if ((!this.run || this.run === r) && !this.editingMenu && !this.review) {
      if (!this.o.preferences().realtimeAudio) this.readyForSpeech();
      this.prime();
    }
  }
  partial(text: string, state: boolean | "replaced" | "unclear" = false) {
    if (!this.panel.listening || this.closed) return;
    const r = this.run;
    if (this.previewMark && this.panel.partial !== text) this.clearPreview();
    this.speechFrames?.partial(text);
    if (!text.trim()) {
      this.clearPreview();
      if (state === "unclear") {
        // Keep an interrupted task paused. Discard its provisional speech
        // context without sending the recovery prompt to either model.
        this.discardSpokenReview();
        this.runtime.speech.clear();
        this.dropWarm();
        this.update({ partial: "", repeatSpeech: true });
        return;
      }
      if (state !== true && r?.speech === "recognizing") {
        // Only an actual withdrawal clears this pause. Replacing speech
        // with a draft retires the recognizer without accepting its text.
        r.speech = state === "replaced" ? "manual" : undefined;
        r.live.notify();
        r.nextPicture = true;
        this.dropWarm();
      }
    } else {
      this.previewId++;
      if (r) {
        this.pauseForSpeech(r);
      } else this.draft(true, text);
      this.onPartial?.(text, this.previewId);
    }
    this.update({ partial: text });
  }
  protected clearPreview() {
    this.previewId++;
    if (this.previewMark && !this.closed) this.o.draw(this.marks);
    this.previewMark = undefined;
    this.currentPreview = undefined;
  }
  // This preview path only paints a verified control. The desktop voice
  // navigator has a separate real input path with receiver checks and receipts.
  draft(hasText: boolean, text = "") {
    const r = this.run;
    if (!r) this.onDraft?.(hasText, text);
    if (!r || r.draft === hasText) return;
    r.draft = hasText;
    r.live.notify();
    if (hasText) {
      this.interrupt(r, this.words.typing);
      this.prime();
    } else if (!r.speech) this.resume();
    else if (r.speech === "manual")
      this.update({ phase: "paused", caption: this.words.pause, canResume: !this.editingMenu });
  }
  menu(open: boolean) {
    if (this.closed || open === this.editingMenu) return;
    this.editingMenu = open;
    this.run?.live.notify();
    if (!open) {
      if (this.run?.speech && !this.run.draft) this.update({ canResume: true });
      return;
    }
    this.dropWarm();
    const r = this.run;
    if (r) {
      this.interrupt(r, this.words.pause);
      if (this.run === r && this.panel.canResume) this.update({ canResume: false });
    }
  }
  interruptCanvas() {
    if (this.run?.canvas) this.interrupt(this.run, this.words.pause);
  }
  protected interrupt(r: Run, caption: string) {
    this.review?.resolve(false);
    if (r.countdown) {
      this.note("device", "review_cancelled");
      this.cancel();
      this.update({ phase: "ready", caption: this.words.cancelReview, canResume: false });
      return;
    }
    if (r.canvas) {
      this.cancel();
      this.update({ phase: "ready", caption, canResume: false });
      return;
    }
    if (r.pending) {
      // Cut the old proxy connection immediately. The native handler
      // releases a held key/button where it was interrupted. Starting a
      // fresh turn is safer than silently continuing a partial gesture.
      this.cancel();
      this.remove();
      this.update({ phase: "paused", caption: this.words.pending, canResume: false });
      return;
    }
    if (r.cursor) {
      r.cursor = undefined;
      this.o.draw(this.marks);
    }
    if (!r.dirty) {
      this.tasks.interrupt(r.submissionID);
      r.revision++;
      r.dirty = true;
      r.live.invalidate();
      if (this.marks.length) this.remove();
    }
    if (this.panel.phase !== "paused" || this.panel.caption !== caption)
      this.update({ phase: "paused", caption, canResume: !this.editingMenu });
  }
  private interruptInput(r: Run) {
    if (!r.dirty) sideDiveDiagnostic("session.input_interrupted", {
      kind: r.activity?.kind, scope: r.actionScope, pending: r.pending, reserved: r.live.awaitingAuthorization,
    }, r.submissionID);
    // While the worker is still acquiring its target the host can prove
    // no event was sent. Revoke that offer before retiring the run. The
    // cancellation invalidates the reservation in the same synchronous turn.
    if (r.actionScope && !r.countdown && !r.canvas && r.live.awaitingAuthorization &&
        this.o.nativeSession?.interruptBeforeInput?.(r.submissionID)) {
      this.cancel();
      this.remove();
      this.update({ phase: "paused", caption: this.words.pause, canResume: false });
      return;
    }
    this.interrupt(r, this.words.pause);
  }
  input(kind: keyof typeof pauseTime, notice = this.o.feed.input) {
    if (kind !== "key") this.pointerPosition = undefined;
    const r = this.run;
    if (notice?.kind === kind && hasInputBoundary(notice) &&
        r?.activity?.inputRevision != null && notice.inputRevision < r.activity.inputRevision) return;
    if (kind !== "motion" || (r?.pending && inputConflicts(r.actionScope ?? "pointer", kind)))
      this.speechFrames?.cancel();
    if (!r && this.warm && kind !== "motion") this.dropWarm();
    if (!r && this.marks.length && kind !== "motion") void this.checkMarks();
    const native = this.o.nativeSession;
    if (native?.separateInput && !this.closed && !r?.draft && !this.review && !r?.countdown && !r?.canvas &&
        !r?.speech && notice?.kind === kind && hasInputBoundary(notice)) {
      // Keep the decoder and independent replies live. The helper stops a
      // granted gesture at the physical event and owns its definitive receipt.
      native.physicalInput?.(kind, notice.inputRevision);
      if (!r) return;
      r.live.notify();
      if (!r.actionScope || !inputConflicts(r.actionScope, kind)) return;
      this.timing?.({ kind: "input_conflict" });
      if (r.live.awaitingAuthorization) {
        r.lookup?.abort();
        if (native.interruptBeforeInput?.(r.submissionID)) {
          this.cancel();
          this.update({ phase: "ready", caption: this.words.listening, canResume: false });
        }
      }
      return;
    }
    if (!r || this.closed) return;
    if (notice?.kind === kind && hasInputBoundary(notice)) {
      r.activity = notice;
      r.live.notify();
    }
    if (r.draft || this.review) return;
    // Looking and explaining may continue while the user moves over a
    // window. Frame changes still invalidate pending guidance. A pointer
    // action waits for quiet at its dispatch boundary, not before inference.
    if (r.guideOnly) return;
    if (notice && notice === r.activity && notice.kind === kind) {
      // A pointer moving across a playing surface does not invalidate a
      // keyboard action. Once a specific command is known use its scope.
      const scope = r.actionScope ?? (r.countdown ? "mouseButton" : "pointer");
      if (inputConflicts(scope, kind)) {
        // A key-up or scroll packet need not be the end of user activity.
        // Coalesce conflicting events before requesting another picture
        // and a new model decision. The native peer owns its own queue.
        if (!this.o.nativeSession && kind !== "motion")
          r.blockedUntil = Math.max(r.blockedUntil, Date.now() + pauseTime[kind]);
        this.timing?.({ kind: "input_conflict" });
        this.interruptInput(r);
      }
      return;
    }
    if (kind === "motion") {
      r.motionUntil = Date.now() + pauseTime.motion;
      if (!r.pending && !r.live.awaitingAuthorization) return;
    }
    this.timing?.({ kind: "input_conflict" });
    r.blockedUntil = Math.max(r.blockedUntil, Date.now() + pauseTime[kind]);
    this.interruptInput(r);
  }
  resume(discardUnfinishedSpeech?: () => void) {
    const r = this.run;
    if (r && !this.editingMenu && !r.draft && !this.panel.partial) {
      if (this.panel.repeatSpeech) this.update({ partial: "" });
      this.timing?.({ kind: "resume" });
      if (r.speech) {
        // An explicit Continue chooses the paused task. Retire any delayed
        // transcript before the old task can act on a new observation.
        discardUnfinishedSpeech?.();
        r.nextPicture = true;
      }
      this.dropWarm();
      // Continue (including a discarded draft) requires a fresh observation.
      r.speech = undefined;
      r.motionUntil = r.blockedUntil = 0;
      r.live.notify();
    }
  }
  protected cancel(
    keepWarm = false,
    keepCapture = false,
    reason: "interrupted" | "stopped" | "cleared" | "replaced" | "withdrawn" | "review_cancelled" | "dismissed" | "cleanup" = "interrupted",
  ) {
    this.discardSpokenReview();
    this.review?.resolve(false);
    this.clearPreview();
    if (!keepWarm) {
      this.dropWarm();
      this.clearWorker?.();
    }
    const old = this.run;
    this.runtime.retire(keepWarm);
    if (old) {
      this.journal?.finish(old.pending ? "uncertain" : reason === "cleanup" ? this.panel.phase : reason);
      if (reason !== "cleanup")
        sideDiveDiagnostic("session.terminal", { outcome: "cancelled", reason, pending: old.pending }, old.submissionID);
      if (this.pointerPosition?.surface) {
        if (this.panel.phase === "done" && !old.pending) this.pointerPosition.rebind = true;
        else this.pointerPosition.surface = undefined;
      }
      old.voiceInput?.release();
      old.voiceInput = undefined;
      const paused = this.tasks.pause(old.submissionID);
      this.suspended = paused ? this.handoff?.(old) : undefined;
      if (old.cursor) this.o.draw(this.marks);
      old.controller.abort();
      (old.task ?? old.warm?.task)?.dispose();
      if (old.pending)
        this.note(
          "device",
          "Previous input was interrupted with unknown effect. Inspect before continuing. Never replay it.",
        );
    }
    if (!keepCapture && (!keepWarm || !this.warm)) this.o.feed.clear();
  }
  stop(scope: "task" | "session" = "session") {
    this.nativeWork = undefined;
    const keepHistory = scope === "task" && !!this.journal;
    // Cancel live work in both cases. A task-only stop leaves completed
    // observations and actual receipts available as read-only evidence.
    if (!keepHistory) this.journal?.clear();
    this.voiceOutcome = undefined;
    this.timing?.({ kind: "stop" });
    this.lastRead = undefined;
    this.pointerPosition = undefined;
    const pending = this.run?.pending;
    this.o.canvases?.release?.();
    this.o.finished?.clear();
    this.cancel(false, false, "stopped");
    this.speechFrames?.cancel();
    this.speechFrames = undefined;
    this.runtime.stop();
    this.o.endModel?.();
    if (scope === "session") this.o.nativeSession?.close?.();
    this.history = this.history.filter(item => item.speaker !== "device");
    this.terminalInputs.clear();
    if (keepHistory) this.tasks.cancelAll();
    else this.tasks.clear();
    this.suspended = undefined;
    this.previous = undefined;
    this.lastFocus = undefined;
    this.remove();
    this.update({
      phase: "ready",
      // The speech stream may already have withdrawn the run. Only admitted
      // inputs still waiting for a native receipt survive runtime.stop().
      caption: pending || this.runtime.pendingReceipt ? this.words.pending : this.words.stop,
      partial: "",
      canResume: false,
    });
  }
  close() {
    this.stop();
    this.history = [];
    this.runtime.close();
    this.timing?.({ kind: "panel_close" });
    this.closed = true;
    this.panel = { ...this.panel, caption: "", listening: false, connecting: undefined, reconnecting: undefined, usage: 0 };
  }

  protected async runSubmission(r: Run, requestSignal: AbortSignal | undefined,
    keepCapture: () => boolean, execute: () => Promise<void>) {
    const { instruction: text, submissionID } = r;
    const withdraw = () => {
      if (this.run !== r) return;
      const pending = r.pending;
      const superseded = requestSignal?.reason === "superseded";
      this.cancel(false, superseded && keepCapture(), superseded ? "replaced" : "withdrawn");
      this.update({ phase: "ready", caption: pending ? this.words.pending : this.words.stop, canResume: false });
    };
    requestSignal?.addEventListener("abort", withdraw, { once: true });
    this.update({ phase: "thinking", caption: this.words.thinking, partial: "", canResume: false });
    if (r.taskID != null) this.note("user", text);
    try {
      await execute();
    } catch (error) {
      if (this.run !== r || r.controller.signal.aborted) return;
      const caption = r.pending
        ? this.words.pending
        : error instanceof ModelError
          ? this.words.model[error.reason]
          : error instanceof Halt
            ? error.message
            : r.displayReceipts != null ? this.words.desktopFailed : this.words.failed;
      const reason = r.pending ? "pending" : error instanceof ModelError ? error.reason :
        error instanceof Halt ? haltReasons.find(key => this.words[key] === error.message) ?? "halted" :
          error instanceof Changed ? "observation_changed" : "unexpected";
      sideDiveDiagnostic("session.terminal", {
        ...sideDiveErrorFields(error), outcome: caption === this.words.cancelReview ? "cancelled" : "error",
        reason, pending: r.pending, attempted: !!r.attempted, nativeReceipts: r.displayReceipts ?? r.recentCommands.length,
      }, submissionID);
      this.note("device", caption);
      this.o.draw(this.marks);
      this.update({ phase: caption === this.words.cancelReview ? "ready" : "error", caption,
        ...(!r.pending && error instanceof ControlDenied && this.o.manageControlPermissions &&
          { controlPermissionId: ++this.nextControlId }) });
      // Only a rejected prompt can be edited after a connection attempt.
      // A disconnect cannot establish whether a request was received.
      if (this.run === r && !r.fromVoice && !r.draft && !r.pending && !r.sent.size &&
          !r.displayReceipts && !r.recentCommands.length && !r.canvas && !r.dirty &&
          this.panel.phase === "error" && this.o.current?.() !== false) {
        if (error instanceof ModelError && error.reason === "size") this.o.restoreUnsent?.(text, "edit");
        else if (!r.attempted || (error instanceof ModelError && error.notStarted))
          this.o.restoreUnsent?.(text, "retry");
      }
    } finally {
      requestSignal?.removeEventListener("abort", withdraw);
      if (this.run === r) {
        const { phase, caption } = this.panel;
        if (!r.controller.signal.aborted && caption && (phase === "done" || phase === "waiting" || phase === "error"))
          this.voiceOutcome = { phase, caption };
        this.cancel(false, keepCapture(), "cleanup");
        this.update({ canResume: false, partial: "" });
        if (!r.canvas && (this.panel.phase === "done" || this.panel.phase === "waiting")) this.prepareWorker?.();
      }
    }
  }

  protected check(r: Run) {
    r.controller.signal.throwIfAborted();
    if (this.closed || this.run !== r || this.o.current?.() === false) throw Error("inactive");
  }
  protected barrier(r: Run, revision: number) {
    this.check(r);
    if (revision !== r.revision || r.dirty || r.draft || r.speech || this.editingMenu) throw new Changed();
  }
  answerReview(id: number, approved: boolean) {
    if (this.review?.id === id && !this.closed) this.review.resolve(approved);
  }
  protected async confirmReceiver(r: Run, revision: number, app: string, target: string, commandID?: string) {
    const id = ++this.reviewCounter;
    const approved = await new Promise<boolean>((done) => {
      const resolve = (value: boolean) => {
        if (this.review?.id !== id) return;
        clearTimeout(timeout);
        this.review = undefined;
        this.update({ reviewId: undefined });
        done(value);
      };
      const timeout = setTimeout(() => resolve(false), 90_000);
      timeout.unref?.();
      this.review = { id, commandID, resolve };
      this.update({
        phase: "waiting",
        reviewId: id,
        canResume: false,
        caption: this.words.review + " · " + target + " · " + app,
      });
    });
    this.barrier(r, revision);
    if (!approved) throw new Halt(this.words.cancelReview);
    this.update({ phase: "acting", caption: this.words.acting });
  }
  protected finish(text: string, waiting = false, reply?: PanelState["reply"]) {
    if (!waiting && this.marked && this.marks.length) {
      const { pid, window, rect } = this.marked;
      // A completed desktop explanation following an action is visual only.
      // Keep its display coordinates. The launch identity still limits its
      // lifetime, and cannot be used as a target for another action.
      const owner = this.run?.annotationTarget;
      this.o.finished?.remember(this.marks, {
        pid, window, rect,
        ...(owner && owner.pid === pid && owner.window === window && { displayLaunch: owner.launch }),
      });
    }
    const r = this.run;
    this.journal?.finish(waiting ? "needs_input" : "completed");
    if (r && !waiting) {
      this.tasks.complete(r.submissionID);
      if (r.recentCommands.length && r.revision === 0 && !r.pending)
        this.lastRead = r.deferredRead;
    }
    if (r) sideDiveDiagnostic("session.terminal", {
      outcome: waiting ? "waiting" : "done",
      reason: waiting && text === this.words.spokenTargetChanged ? "spokenTargetChanged" :
        waiting ? "needs_input" : "completed",
      pending: r.pending, nativeReceipts: r.displayReceipts ?? r.recentCommands.length,
    }, r.submissionID);
    const phase = waiting ? "waiting" : "done";
    this.note(reply ? "assistant" : "device", text);
    // Keep the answer available for status requests without putting it in
    // the composer's fallback text when speech retires the card.
    if (reply) this.voiceOutcome = { phase, caption: "", answer: text };
    this.update({ phase, caption: reply ? "" : text, reply });
  }
  // Only submit/finish can complete a task. Plain voice text goes to the
  // reply overlay, never into a task receipt or the next planner's evidence.
  voiceReply(text: string, source?: "task_question") {
    if (this.closed || !this.panel.listening || !text.trim()) return "inactive";
    // A confirmed question about this run may be answered while it waits
    // for explicit resume. Unsolicited replies must not cover the pause.
    const pausedQuestion = source === "task_question" && this.run?.speech === "manual" &&
      !this.run.draft && this.panel.canResume;
    if (this.review || this.editingMenu || this.panel.partial ||
        (this.panel.phase === "paused" && !pausedQuestion)) return "busy";
    const reply = { text, voiceTurn: ++this.voiceTurn };
    if (this.run) {
      this.update({ reply });
      return "during_task";
    }
    const outcome = this.voiceOutcome;
    this.update({ phase: outcome && outcome.phase !== "done" ? outcome.phase : "ready",
      caption: outcome?.caption ?? "", reply });
    return "shown";
  }
  // Model-selected control events only. No instruction text is parsed here.
  voiceControl(mode: import("../model-platform/qwen-live.js").VoiceControl) {
    if (this.closed || !this.panel.listening) return "The voice session ended.";
    sideDiveDiagnostic("voice.control", { mode, activeTask: !!this.run }, this.run?.submissionID);
    if (mode === "hangup") this.o.captureHangup?.()?.();
    else if (mode === "stop") this.stop("task");
    else if (mode === "resume") this.resume();
    else if (this.run) this.pauseUntilResumed(this.run);
    return this.taskReceipt ?? "";
  }
  protected pauseUntilResumed(r: Run) {
    r.speech = "manual";
    this.interrupt(r, this.words.pause);
  }
  // A read-back is never a new desktop request or a task result.
  voiceStatus(attention = false) {
    if (this.closed || !this.panel.listening) return "The voice session ended.";
    if (this.review || this.editingMenu || this.panel.partial) return "Waiting for user input.";
    if (attention) {
      // The answer is about this microphone and current run only. Keep
      // existing results, pending confirmations and manual pauses intact.
      const text = this.panel.phase === "paused"
        ? (this.o.en ? "I hear you. The task is paused." : "听得见，任务已暂停")
        : this.run ? (this.o.en ? "I hear you. I’m still working." : "听得见，正在继续处理")
          : (this.o.en ? "I can hear you." : "听得见");
      this.update({ reply: { text, voiceTurn: ++this.voiceTurn } });
      return text;
    }
    if (this.panel.phase === "paused") return "Waiting for user input.";
    const outcome = this.voiceOutcome;
    const text = this.run ? this.panel.caption || this.words.thinking :
      outcome?.answer || outcome?.caption || (this.o.en ? "There is no confirmed task result yet." : "还没有可以确认的任务结果");
    const reply = { text, voiceTurn: ++this.voiceTurn };
    if (this.run) this.update({ reply });
    else this.update({ phase: outcome?.phase ?? "ready", caption: outcome?.caption ?? "", reply });
    sideDiveDiagnostic("voice.status", {
      activeTask: !!this.run, outcome: this.run ? "running" : outcome?.phase ?? "none",
    }, this.run?.submissionID);
    return text;
  }
  voiceTurnFailed(reason: import("../model-platform/qwen-live.js").QwenTurnFailure) {
    if (this.closed || !this.panel.listening || this.run || this.review || this.editingMenu) return;
    const caption = reason === "limit" || reason === "authorization" ? this.words.model[reason] :
      this.o.en ? "That voice turn was interrupted. I’m still listening." : "这次语音响应中断了，仍在听，可以继续说";
    this.update({ phase: "waiting", caption });
  }
}
