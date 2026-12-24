import { sameWindow, type Frame } from "./contract.js";
import { randomUUID } from "node:crypto";
import { inputStatus } from "./input-boundary.js";
import type { SpeechInput, SpokenWindow } from "./live-input.js";
import { LiveObservation, type LivePicture } from "./live-observation.js";
import type { FrameNotice, ScreenFeed, Target } from "./watch.js";

type Pin = NonNullable<Awaited<ReturnType<NonNullable<ScreenFeed["referenceWindow"]>>>>;
export type LocateSpeech = (
  input: { submissionID: string; instruction: string; image: string }, signal: AbortSignal,
) => Promise<{ x: number; y: number; tokens?: number } | undefined>;
export type SpeechPoint = { x: number; y: number; window: number; tokens?: number };
// The old task can still own the screen and input receipt. During that
// interval the recognizer owns only its provisional words. Surface identity
// can veto reuse, but cannot authorize observation or an input.
export type SpeechHypothesis = Readonly<{
  utterance: string;
  version: number;
  instruction: string;
  app: string;
  pid: number;
  window?: number;
  signal: AbortSignal;
  current(): boolean;
}>;
// A text predecessor is available for a synchronous, single-use transfer of
// completed advice only. Neither form has an AX grant or an audio handle.
export type SpeechDraft = SpeechHypothesis & Readonly<{
  inputRevision?: number;
  picture: LivePicture;
  previousText?: SpeechHypothesis;
}>;

// A spoken request owns one foreground surface. Its identity is established
// at onset, independently of an optional background AX read. It never grants
// access to an application or exposes an actionable observation.
export class SpeechFrames implements SpeechInput {
  private readonly camera: LiveObservation;
  private pin?: Pin;
  private readonly onset?: FrameNotice;
  private readonly captureWindow?: number;
  // Separate from pin, which may authorize a surface only after the
  // foreground identity and native accessibility/capture checks succeed.
  private readonly identity: {
    state: "new" | "pending" | "settled"; top?: Pin; fallback?: number;
  } = { state: "new" };
  private readonly lostWindow = new AbortController();
  private initial?: Frame;
  private latest?: LivePicture;
  private pictureInput?: number;
  private generation?: number;
  private retired = false;
  private sealed = false;
  private reading = false;
  private again = false;
  private readonly utterance = randomUUID();
  private hypothesis = "";
  private awaiting = false;
  private version = 0;
  private text?: { control: AbortController; issued?: SpeechHypothesis };
  private draft?: SpeechDraft;
  private binding?: string;
  private lastOffer?: number;
  private lastTextOffer?: number;
  private settling?: NodeJS.Timeout;
  private locating?: AbortController;
  // Keep at most one superseded transport while the newest authorized
  // request is being prepared. It owns no display or handoff rights.
  private replacing?: AbortController;
  private showing = false;

  constructor(private readonly feed: ScreenFeed, private readonly target: Target,
              private readonly input: SpeechInput, private readonly current: () => boolean,
              private readonly canWatch: () => boolean,
              private readonly locate?: LocateSpeech,
              private readonly display?: (point?: SpeechPoint) => void,
              private readonly plan?: (draft: SpeechDraft) => void,
              private readonly textPlan?: (draft: SpeechHypothesis) => void,
              idleAtOnset = false) {
    // Only compare revisions within a capture stream. This holds no
    // pixels and cannot start a capture on the recognizer's behalf.
    const start = feed.change;
    if (start && !start.invalidated && start.pid === target.pid)
      this.onset = { ...start };
    // Never take a pending task's capture, a detached stream, or a mere
    // change notification as evidence of the speaker's foreground.
    const n = this.onset;
    if (idleAtOnset && feed.streaming && n?.generation && n.revision && n.captureTime &&
        n.capturedAt != null && (n.retiredCaptureTime ?? 0) < n.captureTime)
      this.captureWindow = n.window;
    this.camera = new LiveObservation(feed, undefined, () => this.open());
  }

  private valid() {
    const { target, input } = this.feed;
    return !this.retired && this.current() && target?.app === this.target.app &&
      target.pid === this.target.pid && (!this.initial || !input ||
        (input.inputRevision ?? -1) < (this.initial.inputRevision ?? -1) ||
        inputStatus(this.initial, input, "pointer") === "ready");
  }
  private listening() { return !this.sealed && this.valid(); }
  private open() { return this.listening() && this.canWatch(); }
  private sameSurface() {
    const n = this.feed.change;
    return this.valid() && !!this.pin && (!n || (!n.invalidated &&
      n.pid === this.pin.pid && n.window === this.pin.window));
  }

  get transcriptOnly() { return this.input.transcriptOnly; }

  // Cancelling a draft or releasing the audio handle must not make a
  // late final free to act on another window with an identical label.
  windowAtOnset(preview = false): SpokenWindow | undefined {
    const identity = this.identity;
    // Transport preparation must never select a fallback surface.
    if (preview && identity.state !== "settled") return;
    if (identity.state === "pending" && this.captureWindow != null) {
      identity.fallback = this.captureWindow;
      if (this.pin && this.pin.window !== identity.fallback) this.lostWindow.abort();
    }
    const { app, pid } = this.target;
    const known = identity.top ?? this.pin;
    const window = identity.fallback ?? known?.window;
    if (window == null) return;
    const start = this.onset;
    const frame = start?.window === window && start.generation != null && start.revision != null
      ? Object.freeze({ generation: start.generation, revision: start.revision }) : undefined;
    return Object.freeze({ app, pid, window, lost: this.lostWindow.signal, frame,
      get launch() { return identity.top?.launch ?? known?.launch; },
    });
  }

  // The previous recognizer can still deliver its final while audio for the
  // next segment is buffered. Preserve that text in the UI only.
  awaitingTranscript(pending: boolean) {
    if (this.retired || this.sealed) return;
    this.awaiting = pending;
    if (pending) this.partial("");
  }
  partial(text: string) {
    if ((!this.plan && !this.locate && !this.textPlan) || this.sealed || this.retired) return;
    if (!this.valid()) { this.cancel(); return; }
    // A receipt may still own the camera. Retain just the latest hypothesis
    // until the owner releases it and refresh() verifies a fresh presentation.
    const instruction = this.awaiting ? "" : text.trim();
    if (this.hypothesis === instruction) return;
    this.hypothesis = instruction;
    this.preview();
  }
  private retireText() {
    const previous = this.text;
    this.text = undefined;
    previous?.control.abort();
  }
  private finishReplacement() {
    const previous = this.replacing;
    this.replacing = undefined;
    previous?.abort();
  }
  private withdraw(mode: "cancel" | "revision" | "picture" = "cancel") {
    clearTimeout(this.settling);
    this.binding = undefined;
    if (mode === "cancel") this.finishReplacement();
    else {
      // Detach the old result synchronously. Abort its transport only when
      // the next request can be sent in the same call stack. A pending
      // timer or authorization probe has no transport to retain.
      const sent = this.draft ? this.locating : mode === "revision" && this.text?.issued ? this.text.control : undefined;
      if (sent && !sent.signal.aborted) {
        this.finishReplacement();
        this.replacing = sent;
      }
    }
    if (mode !== "picture") {
      if (this.text?.control === this.replacing) this.text = undefined;
      else this.retireText();
    }
    this.draft = undefined;
    const control = this.locating;
    this.locating = undefined;
    if (control !== this.replacing) control?.abort();
    if (this.showing) this.display?.();
    this.showing = false;
  }
  // Throttle starts, never revocations. A blocked text request must not
  // consume the first authorized picture's scheduling slot.
  private schedule(control: AbortController, last: number | undefined, infer: (immediate: boolean) => Promise<void>) {
    const wait = last == null ? 0 : 100 - (Date.now() - last);
    const run = () => { void infer(wait <= 0).catch(() => control.abort()); };
    if (wait <= 0) run();
    else {
      this.settling = setTimeout(run, wait);
      this.settling.unref();
    }
  }
  private offerText(instruction: string, plan: (draft: SpeechHypothesis) => void) {
    const control = new AbortController();
    this.text = { control };
    const current = () => {
      if (control.signal.aborted || this.replacing === control) return false;
      const window = this.text?.issued?.window;
      const n = this.feed.change;
      if (this.text?.control === control && this.valid() && (this.sealed || this.hypothesis === instruction) &&
          (!window || ((!this.pin || this.pin.window === window) &&
            (!n || (!n.invalidated && n.pid === this.target.pid && n.window === window))))) return true;
      control.abort();
      return false;
    };
    this.schedule(control, this.lastTextOffer, async () => {
      if (!current() || this.sealed || this.canWatch() || !this.text) return;
      const { app, pid } = this.target;
      const n = this.feed.change;
      const window = this.pin?.window ?? (n?.pid === pid && !n.invalidated ? n.window : undefined);
      const draft = this.text.issued = Object.freeze({
        utterance: this.utterance, version: ++this.version, instruction, app, pid, window,
        signal: control.signal, current,
      });
      if (!current()) return;
      this.lastTextOffer = Date.now();
      this.finishReplacement();
      await plan(draft);
    });
  }
  private transferableText(instruction: string) {
    const draft = this.text?.issued;
    if (draft?.window && draft.window === this.pin?.window &&
        draft.instruction === instruction && draft.current()) return draft;
  }
  private offer(instruction: string, picture: LivePicture, plan: (draft: SpeechDraft) => void, verified: boolean) {
    const control = this.locating = new AbortController();
    const version = ++this.version;
    const inputRevision = this.pictureInput;
    const current = () => {
      if (control.signal.aborted || this.replacing === control) return false;
      if (this.locating === control && this.latest === picture && this.matches(picture) &&
          (this.feed.input?.inputRevision ?? -1) <= (inputRevision ?? -1) &&
          (this.feed.change?.inputRevision ?? -1) <= (inputRevision ?? -1)) return true;
      // A later return to the same target cannot reinstate a lost grant.
      control.abort();
      return false;
    };
    const infer = async (immediate: boolean) => {
      if (!current() || this.sealed) return;
      // publish() just checked the foreground window and grant. A deferred
      // start or a later ASR update must check them again.
      if (!(verified && immediate) && !await this.verify().catch(() => { this.cancel(); })) return;
      if (this.sealed || !current()) return;
      this.lastOffer = Date.now();
      const text = this.text;
      const previousText = this.transferableText(instruction);
      const draft = this.draft = Object.freeze({
        utterance: this.utterance, version, instruction, app: this.target.app, inputRevision,
        pid: picture.pid, window: picture.window, picture, signal: control.signal, current,
        ...(previousText ? { previousText } : {}),
      });
      // The receiver may synchronously carry completed text advice into its
      // first picture request. Never wait for either model to finish.
      let pending;
      this.finishReplacement();
      try { pending = plan(draft); }
      finally { if (text && this.text === text) this.retireText(); }
      await pending;
    };
    this.schedule(control, this.lastOffer, infer);
  }
  claimDraft(speechID: string | undefined, instruction: string): SpeechDraft | SpeechHypothesis | undefined {
    if (!this.sealed || !speechID || this.binding !== speechID) return;
    this.binding = undefined;
    const draft = this.draft ?? this.transferableText(instruction.trim());
    if (draft && draft.instruction === instruction.trim() && draft.current()) return draft;
    this.withdraw();
  }
  private preview(fromPicture = false) {
    const { locate, hypothesis: instruction, latest: picture, textPlan } = this;
    this.withdraw(!instruction || !this.listening() ? "cancel" :
      fromPicture && this.plan ? "picture" : "revision");
    if (!instruction || !this.listening()) return;
    if (!this.canWatch()) {
      if (textPlan) this.offerText(instruction, textPlan);
      return;
    }
    if (!picture || !this.matches(picture)) return;
    if (this.plan) return this.offer(instruction, picture, this.plan, fromPicture);
    // Compatibility overlay only. It cannot move the system pointer.
    if (!locate) return;
    const control = this.locating = new AbortController();
    const current = () => !control.signal.aborted && this.locating === control && this.open() &&
      this.hypothesis === instruction && this.latest?.image === picture.image && this.matches(this.latest);
    const infer = async () => {
      if (!current() || !await this.verify() || !current()) return;
      const answer = await locate({ submissionID: this.utterance, instruction, image: picture.image }, control.signal);
      if (!answer || !current() || ![answer.x, answer.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1000)) return;
      const now = await this.feed.sample();
      if (!now || !this.initial || !sameWindow(this.initial, now) || now.generation !== picture.generation ||
          now.revision !== picture.revision || !await this.verify() || !current()) return;
      const [left, top, width, height] = now.rect;
      this.showing = true;
      this.display?.({ window: now.window, x: left + width * answer.x / 1000,
        y: top + height * answer.y / 1000, tokens: answer.tokens });
    };
    // Coalesce unstable ASR fragments. The normal reply never awaits this.
    this.settling = setTimeout(() => { void infer().catch(() => control.abort()); }, 180);
    this.settling.unref();
  }

  // Capture the first native response independently of approval. Later
  // probes may veto this utterance, never move it to their own window.
  private async referenceWindow() {
    const identity = this.identity;
    const first = identity.state === "new";
    if (first) identity.state = "pending";
    try {
      const top = await this.feed.referenceWindow?.(this.target.pid);
      if (!top?.launch || !top.window) return top;
      const same = top.pid === this.target.pid && top.app === this.target.app;
      const old = identity.top ?? this.pin;
      if (!same || (old && (old.launch !== top.launch || old.window !== top.window)) ||
          (identity.fallback != null && top.window !== identity.fallback)) this.lostWindow.abort();
      if (same && first) identity.top = top;
      return top;
    } finally {
      if (first) identity.state = "settled";
    }
  }

  // Re-check the top window and process launch, even for a new frame of
  // the same application. The renderer and model cannot select either.
  private async verify() {
    if (!this.valid()) { this.cancel(); return; }
    const { app, pid } = this.target;
    const [top, grant] = await Promise.all([
      this.referenceWindow(), this.feed.probe?.(app),
    ]);
    if (!this.valid() || this.lostWindow.signal.aborted || !top?.launch || top.app !== app || top.pid !== pid ||
        (!grant?.capture || !grant.accessibility || grant.pid !== pid || grant.launch !== top.launch) ||
        !top.window || (this.pin && (top.launch !== this.pin.launch || top.window !== this.pin.window))) {
      this.cancel();
      return;
    }
    if (!this.pin) {
      this.pin = top;
      this.input.bindSurface?.(() => this.sameSurface());
    }
    return this.pin;
  }
  checkSurface() {
    const front = this.feed.target;
    if (front && (front.app !== this.target.app || front.pid !== this.target.pid)) this.lostWindow.abort();
    if (!this.valid()) this.cancel();
    else void this.verify().catch(() => this.cancel());
  }

  // Explicit refreshes are coalesced. A late read must never take the feed
  // back from an active decision, switch windows, or clear a successor.
  refresh() {
    if (!this.listening()) return;
    if (this.reading) { this.again = true; return; }
    this.reading = true;
    void this.connect().catch(() => this.cancel()).finally(() => {
      this.reading = false;
      if (this.again) { this.again = false; this.refresh(); }
    });
  }
  private async connect() {
    const pin = await this.verify();
    if (!pin || !this.open()) return;
    const { pid, window } = pin;
    // Prefer the existing stream. A metadata sample cannot acquire another
    // window's pixels. Only rebind after the non-prompting native probe.
    let start = await this.feed.sample();
    if (!this.open()) return;
    if (!start || start.pid !== pid || start.window !== window || start.generation == null ||
        !start.captureTime || this.feed.change?.invalidated) {
      if (!this.feed.probe || !await this.verify() || !this.open()) return;
      start = await this.feed.watch(pid, window);
    }
    if (!this.open() || !start || start.pid !== pid || start.window !== window || start.generation == null) return;
    // A stationary SCStream can still be presenting the frame from before
    // the utterance. Ask for a fresh presentation on this same surface.
    const sample = await this.feed.sample(true, Math.max(0, start.time - 0.12));
    if (!this.open() || !sample?.jpeg || sample.inspection || !sample.captureTime ||
        sample.capturedAt == null || sample.time - sample.capturedAt > 0.12 ||
        !sameWindow(start, sample) || sample.generation !== start.generation ||
        sample.captureTime < (start.captureTime ?? 0)) return;
    const input = this.feed.input;
    const latest = input && (input.inputRevision ?? -1) >= (sample.inputRevision ?? -1) ? input : sample;
    if (inputStatus(sample, latest, "pointer") !== "ready" ||
        (this.initial && inputStatus(this.initial, sample, "pointer") !== "ready")) {
      this.cancel();
      return;
    }
    if (!this.initial || !sameWindow(this.initial, sample) ||
        (this.latest && this.latest.captureTime <= (sample.retiredCaptureTime ?? 0))) {
      this.withdraw(!this.initial && this.plan ? "picture" : "cancel");
      this.latest = undefined;
      this.initial = { ...sample, jpeg: undefined };
    }
    this.camera.pause();
    if (!this.camera.start(sample, "data:image/jpeg;base64," + sample.jpeg)) return;
    this.generation = sample.generation;
    this.camera.subscribe((p, signal) => this.publish(p, signal));
    const first = this.camera.recent().at(-1);
    if (first) await this.publish(first, undefined, sample.inputRevision);
  }
  private matches(p: LivePicture) {
    const n = this.feed.change;
    return this.valid() && (this.sealed || this.canWatch()) && p.pid === this.pin?.pid && p.window === this.pin.window &&
      this.generation === p.generation && (!n || (n.pid === p.pid && n.window === p.window &&
        n.generation === p.generation && !n.invalidated && (n.revision ?? 0) <= p.revision &&
        (n.retiredCaptureTime ?? 0) < p.captureTime));
  }
  private stillPresented(p: LivePicture) {
    const latest = this.latest;
    return !!latest && latest.generation === p.generation && latest.image === p.image && this.matches(latest);
  }
  private async publish(p: LivePicture, signal?: AbortSignal, inputRevision?: number) {
    if (!this.open() || !this.matches(p)) return;
    try {
      if (!await this.verify() || signal?.aborted || !this.open() || !this.matches(p)) return;
      if (this.latest && this.latest.captureTime > p.captureTime) return;
      const previous = this.latest;
      const n = this.feed.change;
      const boundary = inputRevision ?? (n?.captureTime === p.captureTime && n.revision === p.revision
        ? n.inputRevision : this.initial?.inputRevision);
      const unchanged = previous?.pid === p.pid && previous.window === p.window &&
        previous.generation === p.generation && previous.image === p.image;
      if (previous && (previous.generation !== p.generation || boundary !== this.pictureInput ||
          previous.pictureSize?.[0] !== p.pictureSize?.[0] || previous.pictureSize?.[1] !== p.pictureSize?.[1]))
        this.withdraw();
      // Warm-up and a receipt can both refresh an unchanged screen. A newer
      // presentation clock does not change the evidence for an in-flight
      // draft. Keep the original object and its original expiry boundary.
      if (unchanged && previous.revision === p.revision && previous.capturedAt <= p.capturedAt &&
          previous.pictureSize?.[0] === p.pictureSize?.[0] && previous.pictureSize?.[1] === p.pictureSize?.[1] &&
          boundary === this.pictureInput && this.matches(previous) &&
          (!this.plan || !this.hypothesis || (this.locating && !this.locating.signal.aborted &&
            (!this.draft || this.draft.current())))) return;
      this.latest = p;
      this.pictureInput = boundary;
      if (this.plan || !unchanged) this.preview(true);
      if (unchanged) return;
      // The provider may deduplicate identical JPEGs. Revalidate those
      // bytes against the latest independently checked presentation.
      this.input.frame?.(p.image, () => this.stillPresented(p));
    } catch { this.cancel(); }
  }
  notice(n?: FrameNotice) {
    if (this.retired || !n) return;
    if (!this.valid()) { this.cancel(); return; }
    if (this.text?.issued && (!this.text.issued.current() || n.invalidated ||
        n.pid !== this.text.issued.pid || (this.text.issued.window && n.window !== this.text.issued.window)))
      this.retireText();
    const p = this.latest;
    if (n.invalidated || n.pid !== this.target.pid || (this.pin && n.window !== this.pin.window) ||
        (p && (n.window !== p.window || n.generation !== p.generation ||
          (n.retiredCaptureTime ?? 0) >= p.captureTime ||
          (n.inputRevision ?? -1) > (this.pictureInput ?? -1) ||
          (this.feed.input?.inputRevision ?? -1) > (this.pictureInput ?? -1)))) this.withdraw();
    else if (p && !this.text && (n.revision ?? 0) > p.revision)
      this.withdraw(this.open() ? "revision" : "cancel");
    if (!this.listening()) return;
    const origin = this.identity.top ?? this.pin;
    if (origin && (origin.pid !== n.pid || origin.window !== n.window)) {
      this.checkSurface();
      return;
    }
    if (!this.canWatch()) return;
    if (n.invalidated || n.generation !== this.generation ||
        (this.latest && (n.retiredCaptureTime ?? 0) >= this.latest.captureTime)) {
      this.camera.pause();
      this.generation = undefined;
      if (!this.reading) this.refresh();
    } else this.camera.notice(n);
  }
  ended() { return this.listening() && !!this.input.ended?.(); }
  resume(newRecognizer = false) {
    if (!this.listening()) { this.cancel(); return; }
    // A corroborated new onset preempts the previous hypothesis even before
    // the first word of the continuation arrives.
    this.awaitingTranscript(newRecognizer);
    this.partial("");
    this.input.resume?.(newRecognizer);
    // A provider endpoint may require a new wire. Offer a verified frame
    // again even when this same window has not repainted.
    const picture = this.latest;
    if (picture && this.open() && this.matches(picture))
      this.input.frame?.(picture.image, () => this.stillPresented(picture));
    this.refresh();
  }
  push(bytes: Buffer) {
    if (this.listening()) {
      if (!this.input.transcriptOnly) this.input.push(bytes);
    } else if (!this.sealed) this.cancel();
  }
  seal(final?: string) {
    if (this.sealed) return;
    if (!this.listening()) { this.cancel(); return; }
    const draft = this.draft ?? this.transferableText(final?.trim() ?? "");
    const keep = !!draft && draft.instruction === final?.trim() && draft.current();
    this.sealed = true;
    clearTimeout(this.settling);
    if (!keep) this.withdraw();
    this.hypothesis = "";
    this.camera.cancel();
    this.checkSurface();
    const id = this.input.seal(final);
    if (keep && id && draft.current()) this.binding = id;
    else if (keep) this.withdraw();
    return id;
  }
  discard() { this.cancel(); }
  cancel() {
    if (this.retired) return;
    this.retired = true;
    this.withdraw();
    this.hypothesis = "";
    this.camera.cancel();
    this.initial = this.latest = undefined;
    this.input.discard();
  }
}
