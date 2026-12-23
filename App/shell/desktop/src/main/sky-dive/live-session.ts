import { randomUUID } from "node:crypto";
import type { SpeechInput } from "./live-input.js";
import { NextProposal, planningContext } from "./next-proposal.js";
import { commandResults, type ConfirmedCommand } from "./feedback.js";
import { ConcurrentReview } from "./concurrent-review.js";
import type { ConcurrentInput, ConcurrentVerdict } from "./concurrent-model.js";
import type { Frame, View, Step, Outcome, Plan, Receipt } from "./contract.js";
import type { Withdraw } from "./app-events.js";
import type { Conversation, Planner, Request, StreamItem } from "./model-protocol.js";
import { SessionContext } from "./session-context.js";
import { SpeechPlanning } from "./speech-planning.js";
import { receivedPlans } from "./received-plans.js";
import { SessionPlanner } from "./session-planner.js";
import { PlanningSubscription, type PanelTiming, type PlanningObserver, type TurnMetrics } from "./planning-metrics.js";
import { DecisionWatch } from "./decision-watch.js";
import { editorWrite, liveToggle, ordinaryPress } from "./sequence.js";
import { ExecutionLedger, type ExecutionOperation, type ExecutionTicket } from "./execution-ledger.js";
import { LiveObservation, type BackgroundDecision, type LiveObservationWindow, type LivePicture } from "./live-observation.js";
import { hasInputBoundary, inputHeld, inputStatus, type InputNotice } from "./input-boundary.js";
import type { DecodePicture } from "./result-review.js";
import type { FrameNotice, ScreenFeed } from "./watch.js";

export class Changed extends Error {}
export class NewObservation extends Changed {}
export class DisputedResult extends NewObservation {}
// The previous task has released the device. A provider may retain its
// empty transport, but no proposal or visual grant from before release.
export class PreviousInputSettled extends NewObservation {
  readonly previousInputSettled = true;
}
// Only a verified newer presentation on the same stream may supersede a
// model turn in place. A missing frame uses the ordinary invalidation path.
export class ScreenRevision extends NewObservation {
  constructor(readonly surface: string, readonly version: number) { super(); }
}
// Unlike a stale decision, this transition can have a delivered input.
export class ReassessAfterInput extends Changed {}
// A completed dispatch made progress. It is not a failed observation.
export class ReceiptUpdate extends ReassessAfterInput {}
const maxSuffixWaitMs = 1000;
const maxMotionMs = 30_000;

interface Owner {
  submissionID: string;
  instruction?: string;
  revision: number;
  controller: AbortController;
  dirty: boolean;
  pending: boolean;
  draft: boolean;
  speech?: string;
  speechID?: string;
  blockedUntil?: number;
  activity?: InputNotice;
}
interface Ports {
  checkProposal?: import("./next-proposal.js").ProposalCheck;
  feed: ScreenFeed;
  current?(): boolean;
  plan: Planner;
  replan?: Planner;
  planSpeech?: Planner;
  openSpeech?(): SpeechInput | undefined;
  observeDuringInput?(image: string, current: () => boolean): boolean;
  reviewPicture?(input: ConcurrentInput, signal: AbortSignal): Promise<ConcurrentVerdict | undefined>;
  onVerdict?(id: string, verdict: ConcurrentVerdict): void;
  onReceipt?(): void;
  acknowledge?(submissionID: string, report: unknown): void;
  primeReview?(submissionID: string): void;
  onRetire?(): void;
  editing?(): boolean;
  decodePicture?: DecodePicture;
}

// One owner per open panel. A new instruction replaces a turn, not the
// native receipt ledger. A new picture replaces a decision, not the turn.
// Input already in the OS outlives both; only its own callback can settle it.
export class LiveSession<Task extends Owner = Owner> {
  private readonly ledger = new ExecutionLedger();
  private readonly context = new SessionContext(this.ledger);
  readonly speech: SpeechPlanning;
  private turn?: LiveTurn;
  private active?: Task & { live: LiveTurn };
  private input?: SpeechInput;
  private handingOff = false;
  private diagnostics?: PlanningSubscription;
  // An explicit main-process subscription for development runs only.
  // No renderer entry point, preference, environment switch or log file.
  observePlanning(observer: PlanningObserver) {
    if (process.versions.electron && !process.defaultApp) return () => {};
    this.diagnostics?.close();
    const sub = this.diagnostics = new PlanningSubscription(observer);
    return () => {
      sub.close();
      if (this.diagnostics === sub) this.diagnostics = undefined;
    };
  }
  constructor(private readonly ports: Ports, timing?: PanelTiming) {
    if (timing) this.observePlanning(timing);
    this.speech = new SpeechPlanning(this.context, ports.planSpeech ?? ports.replan, () => this.ledger.snapshot(), timing);
  }
  get pendingReceipt() { return this.ledger.pending; }
  get task() { return this.active; }
  // A speech draft may reserve the same native ledger only while idle.
  // It owns neither a submitted task nor a second input path. Its cleanup
  // cannot retire a later turn, even if the native callback was delayed.
  acquireNavigation(submissionID: string) {
    if (this.turn || this.ledger.pending) return;
    const live = this.start({ submissionID, controller: new AbortController(),
      revision: 0, dirty: false, pending: false, draft: false });
    return { live, retire: () => { if (this.turn === live) this.retire(); } };
  }
  activate(owner: Task) {
    const live = this.start(owner);
    return this.active = Object.assign(owner, { live });
  }

  openSpeech() {
    // The microphone and the pending screen decision share a lifetime.
    // Only the speech recognizer may turn this input into a submission.
    this.input?.discard();
    if (this.ports.current?.() === false) return;
    return this.input = this.ports.openSpeech?.();
  }
  start(owner: Owner & { speechID?: string }) {
    this.retire();
    if (!owner.speechID) this.input?.discard();
    this.input = undefined;
    this.speech.clear();
    this.context.submit(owner);
    const turn = new LiveTurn(owner, this.ports, this.ledger, this.handingOff, this.context, issuer => {
      if (this.turn !== issuer) this.turn?.previousInputSettled();
    }, this.diagnostics?.submit());
    this.handingOff = false;
    this.turn = turn;
    return turn;
  }
  retire(replacing = false) {
    const old = this.turn;
    this.turn = undefined;
    this.active = undefined;
    if (old) {
      this.handingOff = replacing || this.ledger.pending;
      old.retire();
      this.ports.onRetire?.();
    }
  }
  stop() {
    this.input?.discard();
    this.input = undefined;
    this.retire();
    this.handingOff = false;
    this.speech.clear();
    this.context.reset();
    this.ledger.reset();
  }
  close() { this.stop(); this.ledger.close(); this.context.close(); this.diagnostics?.close(); }
}

function canPlanDuring(op: ExecutionOperation | undefined) {
  return op === "click" || op === "scroll" || op === "drag" || op === "key";
}

export class LiveTurn {
  private readonly lifetime = new AbortController();
  private readonly video: LiveObservation;
  private readonly planning: { reviewer?: ConcurrentReview } = {};
  private subscription?: () => void;
  private operation?: ExecutionOperation;
  private command?: Step;
  private readonly planner?: SessionPlanner;
  private proposals = 0;
  private decisionsStarted = 0;
  // An undelivered model decision may span several verified presentations.
  // Keep identity and clocks only. No image or previous control survives.
  private continuation?: {
    reader: symbol; surface: string; version: number; since: number; revision: number;
    app: string; pid: number; window: number; generation: number; input: number;
    captureTime: number; pictureRevision: number;
  };
  private deferred?: {
    timer: NodeJS.Timeout;
    current(): boolean;
    renew(): void;
    canRebind: boolean;
  };
  private action?: {
    ticket: ExecutionTicket;
    reviewer?: ConcurrentReview;
    issuedBy?: AbortController;
    stream?: LiveObservationWindow;
    pictures?: readonly LivePicture[];
    samples: number;
    before?: string;
    routed: boolean;
    proposal?: NextProposal;
    successor?: AbortController;
    valid(): boolean;
  };
  private watch?: DecisionWatch;
  private wake?: () => void;
  private generation?: {
    controller: AbortController; revision: number; frame?: Frame; withdrawn?: boolean; awaitingPrior?: boolean;
    reader?: symbol; firstTarget?: Step; retracted?: boolean;
    request?: Request; completed?: Step["op"][]; afterReceipt?: () => (() => void) | undefined;
    recheck?: { picture: LivePicture; receipt: Receipt; signal: AbortSignal; joined?: boolean; approved?: boolean };
  };
  private receiptNotice?: (event?: FrameNotice) => void;
  private speechID?: string;
  private handoffReview?: { revision: number; advice: NonNullable<Request["handoffReview"]> };
  private readonly handoff: boolean;
  private changing = false;
  private freshVisual = false;
  // An intervening observe or completion of a provider stream must not
  // erase a disagreement. Only a new operation, intent or verification can.
  private disputedRevision?: number;
  constructor(private readonly owner: Owner & { speechID?: string }, private readonly ports: Ports,
              private readonly ledger: ExecutionLedger, replacing: boolean, private readonly context: SessionContext,
              private readonly released: (issuer: LiveTurn) => void, private readonly metrics?: TurnMetrics) {
    // Only an explicitly injected preview provider needs a candidate queue.
    if (ports.replan) this.planner = new SessionPlanner(ports.plan, ports.replan, context, metrics);
    this.video = new LiveObservation(ports.feed, this.lifetime.signal, () => this.current() &&
      !owner.dirty && !owner.draft && !owner.speech && (!owner.pending || !!this.action));
    this.speechID = owner.speechID;
    this.handoff = replacing || this.ledger.pending;
  }
  private current() {
    return !this.lifetime.signal.aborted && !this.owner.controller.signal.aborted && this.ports.current?.() !== false;
  }
  get decision() { return this.generation?.controller; }
  get awaitingAuthorization() { return this.ledger.reservedBy(this.owner.submissionID); }
  get frame() { return this.generation?.frame; }
  set frame(value: Frame | undefined) { if (this.generation) this.generation.frame = value; }
  // Keep the prior receipt visible even if it settled between speech onset
  // and the confirmed transcript. Both the fast path and planner need it.
  get previousActions() { return this.handoff ? this.ledger.snapshot(this.owner.submissionID) : undefined; }
  get replacingPlan() { return !!this.generation?.withdrawn; }
  get watching() { return !!this.watch; }
  get batch() { return this.proposals; }
  get available() { return this.decisionsStarted < 40 || !!this.continuation; }

  // One scheduler for the entire submission. The domain handler consumes
  // admitted work. Transport, speech, frame and receipt callbacks stay live
  // while that handler is awaiting the OS, a permission or an application.
  async ready() {
    const r = this.owner;
    while (this.ports.editing?.() || r.draft || r.speech || (r.blockedUntil ?? 0) > Date.now() ||
           inputHeld(r.activity)) {
      const delay = (r.blockedUntil ?? 0) - Date.now();
      await this.wait(inputHeld(r.activity) ? 16 : delay > 0 ? delay : undefined);
      if (!this.current()) throw new Changed();
      const latest = this.ports.feed.input;
      if (hasInputBoundary(latest) && latest.inputRevision > (r.activity?.inputRevision ?? -1)) r.activity = latest;
    }
    if (!this.current()) throw new Changed();
    if (!r.dirty) return false;
    r.dirty = false;
    if (r.activity) this.ports.feed.clear();
    return true;
  }

  async *cycles(surface: "window" | "display" = "window") {
    // Display commands run until the engine finishes or the owner is
    // interrupted. The old window planner has a separate decision queue.
    while (surface === "display" || this.available) {
      this.end();
      const resumed = await this.ready();
      if (!this.current()) throw new Changed();
      yield { resumed, revision: this.owner.revision };
    }
  }

  // The reader may veto work, never issue it. It belongs to the current
  // surface, not the request that happened to be decoding its first image.
  private stopReview() {
    this.subscription?.();
    this.subscription = undefined;
    this.planning.reviewer?.stop();
    this.planning.reviewer = undefined;
  }
  private retireAction() {
    this.planner?.retire();
    const action = this.action;
    this.action = undefined;
    action?.proposal?.retired();
    action?.reviewer?.stop();
    action?.stream?.stop();
  }
  // Only the exact execution picture admitted by SessionPlanner can be
  // covered by a later, post-receipt observation. Recheck the live boundary
  // when the independent reader finishes. A notice alone is insufficient.
  private reobserved(picture?: LivePicture) {
    const g = this.generation, check = g?.recheck, request = g?.request;
    if (!picture || !g || !check || picture !== check.picture || !request || !this.context.current(request) ||
        !this.watch || this.deferred || this.freshVisual || this.ledger.pending || this.owner.pending ||
        check.signal.aborted || g.controller.signal.aborted || g.revision !== this.owner.revision) return false;
    const { feed } = this.ports, n = feed.change, v = request.view, f = g.frame;
    return !!n && !n.invalidated && n.generation === picture.generation && n.revision === picture.revision &&
      (n.captureTime ?? 0) >= picture.captureTime && (n.retiredCaptureTime ?? 0) < picture.captureTime &&
      !!v && !!f && v.frame === f && request.sessionContext?.frame === f.captureTime &&
      v.image === picture.image && v.receipt === check.receipt && check.receipt.dispatch === "sent" &&
      !check.receipt.no_replay && request.recentCommands?.at(-1)?.receipt === check.receipt &&
      (n.inputRevision == null || n.inputRevision === f.inputRevision) &&
      inputStatus(f, feed.input ?? f) === "ready";
  }
  private review(phase: ConcurrentInput["phase"], op: Step["op"], before: string | undefined,
                 picture: LivePicture, current: () => boolean) {
    const { reviewPicture, feed } = this.ports;
    const { submissionID, instruction } = this.owner;
    if (!reviewPicture || !instruction || !current() || !feed.streaming) return;
    const { captureTime, revision, image } = picture;
    const authorized = () => feed.streaming === true && current() && (feed.change?.retiredCaptureTime ?? 0) < captureTime;
    const live = () => authorized() && (feed.change?.revision ?? revision) <= revision;
    const action = phase === "executing" ? this.action : undefined;
    const scope = action ?? this.planning;
    if (!scope.reviewer && picture.image === before) return;
    const proposal = action?.proposal;
    const publish = (verdict: ConcurrentVerdict, judged?: LivePicture) => {
      if (scope.reviewer !== reader || !this.current() || (action && !action.valid())) return;
      if (action) this.metrics?.event(verdict.decision === "continue" ? "review_continue" :
        verdict.decision === "reobserve" ? "review_reobserve" : "review_stop");
      if (proposal && action?.proposal === proposal)
        proposal.replace(verdict.decision === "continue" && judged?.image !== before ? verdict.next : undefined, judged);
      if (verdict.decision === "reobserve" && action)
        this.disputedRevision = this.owner.revision;
      if (verdict.decision === "reobserve" && !(action && this.reobserved(judged))) {
        // Invalidating a proposal does not erase the old image retained
        // in a provider conversation. Cut that history on the next turn.
        this.freshVisual = true;
        this.planner?.retire();
        if (action) action.proposal = undefined;
        // Cancel pending proposals immediately, but let the native
        // operation deliver its real receipt to the original ticket.
        if (action && action.issuedBy === this.decision) {
          this.generation?.controller.abort(new ReassessAfterInput());
          action.reviewer?.stop();
        } else if (this.generation && !this.generation.controller.signal.aborted) {
          this.invalidate(new NewObservation());
        }
      }
      this.ports.onVerdict?.(submissionID, verdict);
    };
    const reader: ConcurrentReview = scope.reviewer ??= new ConcurrentReview(action && this.metrics
      ? (input, signal) => {
          this.metrics!.event("review_start");
          if (input.allowNext) proposal?.reviewing();
          return reviewPicture(input, signal);
        }
      : reviewPicture, publish);
    reader.offer({ submissionID, instruction, phase, op, image, before,
      ...(proposal ? { allowNext: true, completed: proposal.completed } : {}) }, live, { picture, authorized });
  }
  checkSurface() {
    this.video.notice(this.ports.feed.change);
    this.checkReader();
    if (this.action && !this.action.valid()) this.retireAction();
    this.stopReview();
  }

  // The decision lifetime ends on input, cancellation, stale pixels, or a
  // replacement. A native action is never chained to this speculative signal.
  begin(frame?: Frame) {
    this.end();
    this.lifetime.signal.throwIfAborted();
    this.metrics?.begin();
    const controller = new AbortController();
    this.generation = { controller, frame, revision: this.owner.revision };
    return AbortSignal.any([this.lifetime.signal, this.owner.controller.signal, controller.signal]);
  }
  follow(view: View, background?: BackgroundDecision) {
    const g = this.generation;
    if (!g || !view.frame || !view.image || view.frame !== g.frame) return;
    const bound = () => this.current() && g === this.generation &&
      this.owner.revision === g.revision && !this.owner.dirty && !this.owner.pending &&
      !this.owner.draft && !this.owner.speech && g.frame === view.frame;
    const valid = () => bound() && !g.controller.signal.aborted;
    this.changing = false;
    const { feed } = this.ports;
    const source = view.frame, before = view.image;
    const sameSurface = () => valid() && !!g.reader && this.video.identity(source, view.app) === g.reader;
    if (!background && this.ports.reviewPicture && feed.streaming && feed.target?.app === view.app &&
        feed.target.pid === source.pid && this.video.start(source, before)) {
      this.stopReview();
      // A repaint invalidates the old plan, but the independent reader is
      // judging the replacement pixels. It may still veto this task until
      // the next decision begins, never across a new input or owner.
      const reviewCurrent = () => bound() && !!g.reader && this.video.identity(source, view.app) === g.reader &&
        (!g.controller.signal.aborted || (this.changing && g.controller.signal.reason instanceof NewObservation));
      this.subscription = this.video.subscribeReview((picture, signal) =>
        this.review("thinking", "observe", before, picture, () => !signal.aborted && reviewCurrent()));
    }
    this.watch = new DecisionWatch(view.frame, view.image, !!view.liveEditor && (!!view.visibleText || view.liveEditor.start === 0),
      this.ports.feed, valid, newer => {
        if (!valid()) return;
        const request = g.request, identity = request?.liveVisual, version = request?.sessionContext?.version;
        const reader = g.reader;
        const current = () => sameSurface() && !this.ledger.pending && !this.freshVisual &&
          !!request && request.view === view && this.context.current(request);
        if (!newer || !request || !reader || !identity || !version || !hasInputBoundary(source) || !current()) {
          this.invalidate(new NewObservation());
          return;
        }
        const since = this.continuation?.since ?? performance.now();
        const renew = () => {
          if (!valid()) return;
          if (!current()) {
            this.invalidate(new NewObservation());
            return;
          }
          this.continuation = {
            reader, surface: identity.surface, version, since, revision: g.revision,
            app: view.app, pid: source.pid, window: source.window, generation: newer.generation,
            input: source.inputRevision, captureTime: newer.captureTime, pictureRevision: newer.revision,
          };
          this.invalidate(new ScreenRevision(identity.surface, version));
        };
        // A repaint retires the previous pixels. Keep the decoder only
        // if the first action can be validated on the replacement frame.
        const canRebind = !this.planner && !this.ports.reviewPicture && !g.awaitingPrior &&
          !request.guideOnly && !request.verifyResult && !request.pacing && !request.clipboard &&
          !request.partialSpeech && !request.pendingAction && !request.later && !request.earlier &&
          !view.liveSheet && !view.receipt?.no_replay && !view.unsafePasteSelection &&
          (!!view.liveEditor || Object.values(view.controls ?? {}).some(c => c.press && !c.disabled));
        if (!canRebind && identity.after == null) { renew(); return; }
        const remaining = Math.max(0, maxMotionMs - (performance.now() - since));
        const timer = setTimeout(renew, canRebind ? remaining : Math.min(1000, remaining));
        timer.unref();
        this.deferred = {
          timer, renew, canRebind,
          current: () => performance.now() - since < maxMotionMs && current(),
        };
      },
      this.ports.decodePicture, this.video, background);
    // If capture could not bind, retire this view before starting inference.
    // Never let an empty flush consume a full model decision or allow input.
    if (!this.watch.bound) {
      this.releasePicture();
      throw new NewObservation();
    }
    g.reader = this.video.identity(source, view.app);
    this.notice(this.ports.feed.change);
  }
  private checkReader() {
    const g = this.generation, view = g?.request?.view;
    if (!this.watch || !g?.reader || !view || !g.frame || g.controller.signal.aborted) return;
    if (this.video.identity(g.frame, view.app) !== g.reader) this.invalidate(new Changed());
  }
  notice(event?: FrameNotice) {
    if (!this.current()) return;
    this.video.notice(event);
    if (this.deferred) this.checkReader();
    this.receiptNotice?.(event);
    if (this.action && !this.action.valid()) this.retireAction();
  }
  private flushRevision() {
    this.deferred?.renew();
    this.decision?.signal.throwIfAborted();
    if (this.deferred) throw new Changed();
  }
  private cancelRevision() {
    clearTimeout(this.deferred?.timer);
    this.deferred = undefined;
  }
  get motionExpired() {
    return !!this.continuation && performance.now() - this.continuation.since >= maxMotionMs;
  }
  // Motion during a gesture does not by itself contradict a later result.
  // Require the same execution picture, separately observed after its real
  // receipt, approved by the reader, and still exact at each publication.
  // Keep the conservative path for a return to prior pixels or lost history.
  private settledMotion(frames: readonly LivePicture[], current?: LivePicture) {
    const last = frames.at(-1), action = this.action, g = this.generation;
    return !!last && !!action?.before && action.valid() && !action.issuedBy?.signal.aborted &&
      action.samples === frames.length && last.image !== action.before &&
      !frames.some(p => p !== last && p.image === last.image) &&
      !!g?.recheck?.approved && this.reobserved(last) && current?.image === last.image &&
      current.revision === last.revision && current.captureTime === g.frame?.captureTime &&
      current.captureTime > last.captureTime;
  }
  // True is an obligation to obtain fresh target evidence in the executor.
  // The decoder does not supply a new control ID, a target or a permission.
  async publish(dispatch: boolean, singleStep?: Step): Promise<boolean> {
    const generation = this.generation, frames = this.action?.pictures;
    const rebind = () => !!this.deferred?.canRebind && dispatch && !!singleStep && !!generation &&
      generation.firstTarget === singleStep && !generation.retracted && !generation.withdrawn &&
      !this.ports.editing?.() && this.deferred.current();
    if (!rebind()) this.flushRevision();
    if (!dispatch && generation?.recheck && !generation.recheck.joined && this.action?.reviewer) {
      generation.recheck.joined = true;
      const reviewed = await this.action.reviewer.beforeAnswer(generation.recheck.picture, generation.controller.signal);
      generation.recheck.approved = reviewed;
      this.metrics?.event(reviewed ? "review_used" : "review_missing");
      if (!reviewed && generation === this.generation && !generation.controller.signal.aborted)
        this.disputedRevision = generation.revision;
    }
    const current = this.watch && await this.watch.beforePublish();
    // A new presentation or a withdrawal may have arrived during flush.
    const needsRebind = rebind();
    if (!needsRebind) this.flushRevision();
    if (generation) generation.firstTarget = undefined;
    if (dispatch) this.releasePicture();
    generation?.controller.signal.throwIfAborted();
    if (!this.current() || generation !== this.generation) throw new Changed();
    const changing = frames && frames.length > 1 && frames.some(p => p.image !== frames.at(-1)?.image);
    if (!dispatch && generation && (this.disputedRevision === generation.revision ||
        (changing && !this.settledMotion(frames, current)))) {
      this.disputedRevision = undefined;
      this.freshVisual = true;
      this.retireAction();
      const reason = new DisputedResult();
      this.invalidate(reason);
      throw reason;
    }
    return needsRebind;
  }
  private detach() {
    this.watch?.stop();
    this.watch = undefined;
  }
  releasePicture() {
    this.cancelRevision();
    this.continuation = undefined;
    this.changing = false;
    this.stopReview();
    this.detach();
    this.video.pause();
  }
  discardPriorView() {
    this.freshVisual = true;
    this.releasePicture();
    this.frame = undefined;
  }
  end() {
    this.metrics?.cancelFormal();
    if (this.changing) this.detach();
    else this.releasePicture();
    this.generation = undefined;
  }
  invalidate(reason?: Changed) {
    if (!this.lifetime.signal.aborted) this.metrics?.event("invalidate", {
      reason: reason instanceof DisputedResult ? "disputed" : reason instanceof ScreenRevision ? "newer_frame" :
        reason instanceof ReceiptUpdate ? "receipt" : reason instanceof NewObservation ? "evidence" : "interrupted",
    });
    // Swapping a decision on newer pixels keeps only the same authorized
    // stream. Physical takeover and a switch of owner destroy it immediately.
    this.cancelRevision();
    if (!(reason instanceof ScreenRevision)) this.continuation = undefined;
    if (reason instanceof NewObservation) {
      this.changing = true;
      this.detach();
    } else {
      this.retireAction();
      this.releasePicture();
    }
    this.generation?.controller.abort(reason);
    this.notify();
  }
  retire() {
    this.ledger.interrupt(this.owner.submissionID);
    this.context.retire(this.owner.submissionID);
    this.lifetime.abort();
    this.invalidate();
    this.video.cancel();
    this.metrics?.cancelFormal();
    this.metrics?.event("end");
  }

  // Interrupts are synchronous. Resume waits for an event, not repeated
  // polling of the model. The only timers are physical input deadlines.
  notify() { this.wake?.(); }
  wait(deadlineMs?: number) {
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    return new Promise<void>(resolve => {
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        this.wake = undefined;
        resolve();
      };
      this.wake = finish;
      signal.addEventListener("abort", finish, { once: true });
      if (deadlineMs != null) timer = setTimeout(finish, Math.max(1, deadlineMs));
    });
  }

  // A replacement can start reasoning before its predecessor releases
  // the device. Only the old native callback can release this barrier.
  get pendingReceipt() { return this.ledger.pending; }
  async settled() {
    // A repaint can retire the provisional observation, but cannot
    // release the device or restart this wait on another prediction.
    return !this.ledger.pending || await this.ledger.wait(this.lifetime.signal);
  }
  // These routes own extra state (a clipboard transaction, an observation
  // interval, a reference, or a multi-stage annotation). They cannot open
  // those resources on a pre-receipt view. The confirmed instruction itself
  // can be interpreted immediately on the normal planner, without a view.
  async prepareHandoff(input: Pick<Request, "instruction" | "submissionID" | "fromVoice" | "taskID" |
      "preferences" | "guideOnly" | "en">, charge: (tokens: number) => void) {
    if (!this.ledger.pending || !this.handoff || !this.ports.replan) return this.settled();
    if (!this.current() || this.owner.instruction !== input.instruction ||
        this.owner.submissionID !== input.submissionID) throw new Changed();
    const signal = this.begin(), g = this.generation!, revision = g.revision;
    let cancelled = false;
    const withdraw = () => { cancelled = true; };
    const stream = this.decisions({
      instruction: input.instruction, submissionID: input.submissionID, taskID: input.taskID,
      fromVoice: input.fromVoice, preferences: input.preferences, guideOnly: input.guideOnly,
      en: input.en, conversation: [], omitFrameTime: true, pixels: false,
    }, signal, withdraw, withdraw);
    // Only a clean, complete proposal can contribute operation names to
    // the first grounded judgement. No part of this stream is dispatched.
    const valid = () => !cancelled && !signal.aborted && this.current() && this.generation === g &&
      this.ledger.pending && !this.owner.dirty && this.owner.revision === revision && !!g.request &&
      this.context.current(g.request);
    let review: typeof this.handoffReview;
    const read = async () => {
      const operations: Step["op"][] = [];
      for await (const packet of stream) {
        if (!valid() || packet.cancelled || packet.typing || packet.hangup) return;
        if (packet.tokens) charge(packet.tokens);
        for (const { op } of packet.plan?.steps ?? []) {
          if (op === "done" || op === "ask" || op === "cancelConfirmation" || operations.length >= 32) return;
          operations.push(op);
        }
      }
      const version = g.request?.sessionContext?.version;
      if (version && valid() && operations.length)
        review = { revision, advice: Object.freeze({ version, operations: Object.freeze(operations) }) };
    };
    void read().catch(withdraw);
    // Only device settlement is on the critical path. Even a decoder that
    // ignores cancellation or never finishes cannot delay the next view.
    const released = await this.settled();
    const releasedHere = signal.reason instanceof PreviousInputSettled;
    if (this.generation === g) {
      if (released && releasedHere && !cancelled && this.current() && this.owner.revision === revision)
        this.handoffReview = review;
      if (!signal.aborted) this.invalidate();
      this.end();
    }
    return released;
  }
  previousInputSettled() {
    const g = this.generation;
    if (!this.handoff || !g?.awaitingPrior || !this.current() || g.controller.signal.aborted ||
        g.revision !== this.owner.revision || this.owner.dirty || this.owner.speech || this.owner.draft ||
        this.owner.pending || this.ledger.pending) return;
    g.awaitingPrior = false;
    this.discardPriorView();
    this.invalidate(new PreviousInputSettled());
  }
  // Start only the empty context request, after the local permission
  // decision. It can overlap pointer travel. Actual frame submission
  // remains behind the native authorization barrier below.
  prepareAction(op: Step["op"]) {
    if ((this.generation?.request || this.generation?.completed) && this.current() && !this.generation.controller.signal.aborted &&
        !this.owner.dirty && !this.owner.pending && !this.owner.draft && !this.owner.speech &&
        this.ports.feed.streaming && canPlanDuring(op))
      this.ports.primeReview?.(this.owner.submissionID);
  }
  // Actions within one streamed batch share a decoder, not an old
  // observation. Capture the actual prefix before admitting the next write.
  refreshBaseline(view: View, commands: readonly ConfirmedCommand[], conversation: readonly Conversation[]) {
    const g = this.generation;
    if (!g?.request) return;
    const base = g.request;
    g.request = undefined;
    if (!this.current() || this.owner.dirty || this.owner.pending || this.owner.draft || this.owner.speech ||
        g.controller.signal.aborted || g.revision !== this.owner.revision || g.withdrawn ||
        !this.ports.feed.streaming || this.ports.feed.target?.app !== view.app ||
        this.ports.feed.target.pid !== view.pid || this.ledger.pending) return;
    g.request = this.context.rebase(base, view, commands, conversation, g.revision);
  }
  // Only a terminal receipt, recorded alongside its confirmed command,
  // can arm this transition. The old stream still owns already buffered
  // packets. When it runs dry, a new presentation or a single deadline
  // ends its authority without waiting for a late packet or iterator cleanup.
  delivered({ pid, window, generation, revision, time, captureTime }: Frame) {
    const g = this.generation, action = this.action;
    if (!g || g.controller.signal.aborted || g.withdrawn || this.ledger.pending) return;
    const deadline = performance.now() + maxSuffixWaitMs;
    const valid = () => this.current() && this.generation === g && !g.controller.signal.aborted &&
      !g.withdrawn && this.owner.revision === g.revision && !this.owner.dirty && !this.owner.speech &&
      !this.owner.draft && !this.owner.pending && !this.ledger.pending;
    g.afterReceipt = () => {
      if (!valid()) return;
      const refresh = () => {
        if (!valid() || this.receiptNotice !== notice) return;
        this.freshVisual = true;
        this.invalidate(new ReceiptUpdate());
      };
      // A notice is a wake-up only. No pixels, control IDs, or execution
      // permission are inferred from it. Re-enter the normal observe path.
      const notice = (n?: FrameNotice) => {
        if (action?.issuedBy === g.controller && action.valid() && n && !n.invalidated &&
            n.pid === pid && n.window === window && generation != null && n.generation === generation &&
            revision != null && (n.revision ?? 0) > revision && captureTime != null &&
            (n.captureTime ?? 0) > captureTime && (n.capturedAt ?? 0) > time) refresh();
      };
      this.receiptNotice = notice;
      const timer = setTimeout(refresh, Math.max(0, deadline - performance.now()));
      timer.unref();
      notice(this.ports.feed.change);
      return () => {
        clearTimeout(timer);
        if (this.receiptNotice === notice) this.receiptNotice = undefined;
      };
    };
  }
  reserve(op: ExecutionOperation) {
    if (this.replacingPlan || this.ledger.pending || !this.current() || this.owner.dirty || this.owner.speech || this.owner.draft) return;
    this.flushRevision();
    if (this.generation) this.generation.afterReceipt = undefined;
    this.retireAction();
    this.releasePicture();
    this.disputedRevision = undefined;
    this.operation = op;
    const ticket = this.ledger.begin(this.owner.submissionID, op);
    if (ticket) this.metrics?.reserve();
    return ticket;
  }
  // Single admission point for local shortcuts, provider commands, streamed
  // edits and subsequent proposals. A user interruption may retire this
  // object while invoke() is pending, but cannot reassign its finally block.
  async dispatch(input: Step | ExecutionOperation, invoke: (authorize: (frame?: Frame, before?: string) => boolean) => Promise<Outcome>) {
    const ticket = this.reserve(typeof input === "string" ? input : input.op);
    if (!ticket) return;
    this.command = typeof input === "string" ? undefined : input;
    let result: Outcome | undefined;
    try {
      result = await invoke((frame, before) => this.authorize(ticket, frame, before));
      return result;
    } finally {
      await this.settle(ticket, result);
      this.ports.onReceipt?.();
    }
  }
  authorize(ticket: ExecutionTicket, frame?: Frame, before?: string) {
    // A reservation can outlive its decision while the native worker waits
    // for permission. A withdrawn suffix cannot cross this last boundary.
    const g = this.generation;
    if (!this.current() || this.owner.dirty || this.owner.speech || this.owner.draft || this.ports.editing?.() ||
        (g && (g.controller.signal.aborted || g.withdrawn || g.revision !== this.owner.revision)) ||
        !this.ledger.authorize(ticket)) return false;
    // Looking up a receiver reserves the device, but cannot send input.
    // Only a granted ticket can leave an unknown effect on interruption.
    this.owner.pending = true;
    this.metrics?.input(this.command);
    if (this.operation) this.context.authorize(ticket, this.owner.submissionID, this.operation);
    const { feed } = this.ports;
    const app = feed.target?.app, revision = this.owner.revision;
    if (this.operation === "move" || this.operation === "open_app" || !frame || !app || !feed.streaming || feed.target?.pid !== frame.pid) return true;
    const valid = () => {
      const n = feed.change;
      return this.current() && this.action?.ticket === ticket && this.owner.revision === revision &&
        !this.owner.dirty && !this.owner.draft && !this.owner.speech && feed.streaming === true &&
        feed.target?.pid === frame.pid && feed.target.app === app &&
        inputStatus(frame, feed.input ?? frame, "pointer") === "ready" &&
        (!n || (n.pid === frame.pid && n.window === frame.window && !n.invalidated &&
          n.generation === frame.generation));
    };
    // Only an already authorized video surface may keep sending pixels.
    // No execution permission can be derived from this channel.
    const action: NonNullable<LiveTurn["action"]> = { ticket, valid, routed: false, issuedBy: this.decision,
      before, samples: 0 };
    const generation = this.generation, base = generation?.request, command = this.command;
    const completed = this.generation?.completed;
    if (completed && before && canPlanDuring(this.operation))
      action.proposal = new NextProposal(frame, completed, this.metrics, this.ports.checkProposal);
    this.action = action;
    if (valid()) action.stream = this.video.observeOnly(frame, (p, signal) => {
      action.samples++;
      this.metrics?.event("during_frame");
      const captureTime = p.captureTime;
      const current = () => !signal.aborted && valid() &&
        (feed.change?.retiredCaptureTime ?? 0) < captureTime;
      if (this.operation && this.operation !== "move" && this.operation !== "open_app" && this.ledger.pending) {
        // This is a planning event in its own right. It does not wait for
        // the OS or for a verdict from the independent safety reader.
        if (this.planner && base && command && action.issuedBy && !action.issuedBy.signal.aborted) {
          this.planner.observe(base, command, revision, p, current,
            () => { if (this.current() && revision === this.owner.revision)
              this.ports.onVerdict?.(this.owner.submissionID, { decision: "stop" }); });
          // Losing the replacement later cannot restore this old suffix.
          if (generation && this.planner.replacing) generation.withdrawn = true;
        }
        this.review("executing", this.operation, before, p, current);
      }
      // With an independent reader the transient frame belongs to it.
      // Replaying that frame as part of the result ambiguously mixes two
      // instants in one provider input. Keep the receipt and final view
      // together. A single-channel adapter may still accept live pictures.
      if (action.reviewer || (current() && this.ports.observeDuringInput?.(p.image, current)))
        action.routed = true;
    }, valid);
    return true;
  }
  async settle(ticket: ExecutionTicket, result?: Outcome) {
    if (!this.ledger.settle(ticket, result?.receipt)) return;
    this.metrics?.receipt(result?.receipt);
    this.context.settle(ticket, result?.receipt);
    this.operation = undefined;
    this.command = undefined;
    if (result?.liveWritten === true &&
        !result.error && !result.denied && result.receipt?.dispatch === "sent" &&
        result.receipt.text_effect === "matched" && !result.receipt.no_replay) {
      this.ledger.confirm(ticket);
      this.context.confirm(ticket);
    }
    // Only the ledger's accepted ticket may wake a successor. The new
    // decision sees the terminal state, never the old output or ticket.
    this.released(this);
    const action = this.action;
    if (action?.ticket !== ticket) return;
    if (result?.receipt?.dispatch !== "sent" || result.denied || result.error || !action.valid()) {
      this.retireAction();
      return;
    }
    // Do not make the OS wait for a slower model. A short operation's
    // review may still veto unsent work on this exact surface. It expires
    // at the next reservation, even if the new operation has the same op.
    this.planner?.settled(result.receipt);
    action.proposal?.delivered(result.receipt);
    const pictures = await action.stream?.finish();
    action.stream = undefined;
    if (action.valid()) action.pictures = pictures;
  }
  private history(request: Request) {
    const view = request.view, frame = view?.frame;
    if (!this.watch || request.later || request.earlier || !view?.videoPicture || !frame?.captureTime ||
        frame.capturedAt == null || !view.image || frame.inspection) return;
    const { captureTime, capturedAt } = frame;
    // No carry-over across input, capture epochs, geometry or windows.
    // This evidence contains no editable tree, indices or targeting data.
    const action = this.action;
    // A live reader already has the in-flight frames. Other planners receive
    // same-surface evidence only alongside their next fresh observation.
    if (action?.routed && action.valid()) return;
    const during = action?.valid() ? action.pictures ?? [] : [];
    const previous = [...during, ...this.video.recent()].filter(p => p.window === view.window && p.pid === view.pid &&
      p.generation === frame.generation && p.captureTime > (frame.retiredCaptureTime ?? 0) &&
      p.captureTime < captureTime && p.capturedAt < capturedAt && p.revision < (frame.revision ?? 0) &&
      p.pictureSize?.[0] === frame.pictureSize?.[0] && p.pictureSize?.[1] === frame.pictureSize?.[1] &&
      p.image !== view.image && capturedAt - p.capturedAt < 2);
    if (!previous.length) return;
    return previous.slice(-2).map(p => ({ image: p.image, beforeMs: Math.round((capturedAt - p.capturedAt) * 1000) }));
  }
  decisions(request: Request, signal: AbortSignal,
            interrupt: (reason: "stop" | "review", packet: StreamItem) => void, retired: Withdraw, local?: Plan) {
    const g = this.generation;
    if (!g || !this.current() || !this.available || g.revision !== this.owner.revision ||
        signal.aborted || this.owner.pending || (this.ledger.pending && !this.handoff) || this.owner.dirty ||
        this.owner.speech || this.owner.draft) throw new Changed();
    this.proposals++;
    const active = () => this.current() && this.generation === g &&
      !signal.aborted && this.owner.revision === g.revision;
    const speechID = this.speechID;
    this.speechID = undefined;
    const freshVisual = this.freshVisual || !!request.verifyResult;
    this.freshVisual = false;
    if (freshVisual) local = undefined;
    const previous = this.previousActions;
    // This is admission to the executor. The planner can already be
    // producing another command stream while the executor is waiting.
    const frame = g.frame, view = request.view, prior = this.continuation;
    const visual = this.watch && !local && !speechID && !this.ledger.pending &&
      !freshVisual && !request.omitFrameTime && view?.observation && view.videoPicture && view.image &&
      frame?.generation != null && frame.captureTime && frame === view.frame && !frame.inspection &&
      hasInputBoundary(frame) && inputStatus(frame) === "ready" && frame.window === view.window &&
      frame.pid === view.pid && !!g.reader && this.video.identity(frame, view.app) === g.reader;
    const continues = !!prior && visual && prior.reader === g.reader &&
      prior.revision === g.revision && prior.app === view.app &&
      prior.window === frame.window && prior.pid === frame.pid && prior.generation === frame.generation &&
      prior.input === frame.inputRevision && (frame.captureTime ?? 0) >= prior.captureTime &&
      (frame.revision ?? 0) >= prior.pictureRevision && (frame.retiredCaptureTime ?? 0) < prior.captureTime;
    if (!continues) {
      this.continuation = undefined;
      if (!this.available) throw new Changed();
      this.decisionsStarted++;
    }
    const liveVisual = visual && frame.generation != null ? { generation: frame.generation,
      ...(continues ? { surface: prior.surface, after: prior.version } : { surface: randomUUID() }) } : undefined;
    const advice = this.handoffReview;
    this.handoffReview = undefined;
    const context = this.context.bind({
      ...request,
      ...(advice?.revision === g.revision && !this.ledger.pending && view?.observation && !local
        ? { handoffReview: advice.advice } : {}),
      liveVisual,
      ...(this.handoff && this.ledger.pending ? { previousInputPending: true as const } : {}),
      liveHistory: freshVisual ? undefined : this.history(request),
      ...(freshVisual ? { freshVisual: true, preceding: undefined } : {}),
      ...(speechID ? { speechID } : {}),
      ...(previous?.length ? { previousActions: previous } : {}),
    }, g.revision);
    if (!context) throw new Changed();
    if (context.view?.videoPicture && context.view.image) this.metrics?.event("view");
    g.awaitingPrior = context.previousInputPending;
    if (!local && request.submissionID === this.owner.submissionID && request.view?.frame === g.frame &&
        request.instruction === this.owner.instruction) {
      if (this.ports.replan || liveVisual) g.request = context;
      // A live visual binding also tracks repaint invalidation when the
      // independent reader is the only source of next-step proposals.
      // Leave those proposals to SessionPlanner when replan is available.
      if (!this.ports.replan && this.watch && this.ports.reviewPicture) g.completed = planningContext(request);
    }
    const action = this.action;
    if (action?.successor && action.successor !== g.controller) action.proposal = undefined;
    if (action?.proposal) action.successor = g.controller;
    const proposal = action?.proposal;
    const eligible = () => !!proposal && !!g.completed && active() && !!this.watch &&
      action?.proposal === proposal && action.valid() && !action.issuedBy?.signal.aborted &&
      !this.ledger.pending && !this.owner.pending && !this.owner.speech && !this.owner.draft &&
      !this.owner.dirty;
    const candidate = !freshVisual && proposal && eligible() ? proposal.take(request) : undefined;
    const accept = () => this.retireAction();
    const acknowledge = () => {
      accept();
      const last = request.recentCommands?.at(-1);
      if (last && last.receipt === request.view?.receipt)
        this.ports.acknowledge?.(this.owner.submissionID, commandResults([last]));
    };
    if (candidate || freshVisual) acknowledge();
    const ready = local ?? candidate;
    if (local) this.metrics?.event("local_decision");
    let source: Planner = this.metrics ? (input, owner, withdraw) => {
      if (input.reviewedSpeech) this.metrics!.event("speech_hint");
      if (input.speechTransfer) this.metrics!.event("speech_transfer_offer");
      this.metrics!.formal();
      return this.ports.plan(input, owner, withdraw);
    } : this.ports.plan;
    if (ready) source = async function* () { yield { plan: ready, tokens: 0 }; };
    else if (action?.reviewer && proposal && eligible())
      source = proposal.compete(source, eligible, accept);
    // The old action may still veto while its successor is planning,
    // but it can never propose for a second subsequent generation.
    if (action && (!proposal || !eligible() || !action.reviewer)) action.proposal = undefined;
    const allowReplacement = !!g.request && !freshVisual && !ready && !!action?.valid() &&
      !action.issuedBy?.signal.aborted && active();
    let matched: LivePicture | undefined;
    if (allowReplacement && action?.reviewer && context.liveVisual && context.pixels) {
      const formal = source;
      source = (input, owner, withdraw) => {
        const result = formal(input, owner, withdraw);
        // Matching a receipt does not by itself start a new decision.
        // Only arm this exemption when the formal planner actually runs.
        const receipt = input.view?.receipt;
        if (matched && receipt && active() && action === this.action && context.view === input.view &&
            context.sessionContext === input.sessionContext && this.context.current(context))
          g.recheck = { picture: matched, receipt, signal: owner };
        return result;
      };
    }
    // A newer view can veto a proposed action. It must never delay a
    // withdrawal or a stop from the still-current submission.
    const control = (reason: "stop" | "review", packet: StreamItem) => {
      if (active()) interrupt(reason, packet);
    };
    const withdraw: Withdraw = ids => {
      if (!active()) return;
      g.retracted = true;
      retired(ids);
    };
    const stream = this.planner
      ? this.planner.decisions(context, signal, control, withdraw, allowReplacement, acknowledge, source,
          picture => { matched = picture; })
      : receivedPlans(source, context, signal, control, withdraw);
    stream.onWait = () => active() ? g.afterReceipt?.() : undefined;
    return this.checked(stream, signal);
  }
  private async *checked(stream: AsyncIterable<StreamItem>, signal: AbortSignal) {
    const g = this.generation;
    let first = true;
    try {
      for await (const packet of stream) {
        signal.throwIfAborted();
        if (packet.plan || packet.typing) {
          // Only the very first complete, individually identifiable AX
          // action can go to revalidation. An observe, answer, confirmation,
          // gesture group or partial insertion must never use stale pixels.
          const step = first && !packet.typing && !packet.groupIDs &&
            packet.plan?.steps.length === 1 ? packet.plan.steps[0] : undefined;
          first = false;
          const view = g?.request?.view;
          if (g && g === this.generation && !g.retracted && !g.withdrawn && view && step &&
              (editorWrite(view, step) || (step.op === "click" && step.x == null && step.y == null &&
                (ordinaryPress(view, step) || liveToggle(view, step))))) g.firstTarget = step;
          if (!this.deferred?.canRebind || !g?.firstTarget) this.flushRevision();
        }
        if (packet.plan) this.metrics?.packet(packet.plan);
        yield packet;
        if (g?.firstTarget) {
          g.firstTarget = undefined;
          this.flushRevision();
        }
      }
    } finally {
      if (!signal.aborted) this.flushRevision();
    }
  }
}
