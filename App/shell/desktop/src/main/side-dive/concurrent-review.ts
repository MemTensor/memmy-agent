import type { ConcurrentInput, ConcurrentVerdict } from "./concurrent-model.js";
import type { LivePicture } from "./live-observation.js";

// A change that predates the first formal picture is invisible to the
// live decision watcher. Review that picture alongside planning, and
// join only for a proposed input. The reviewer has no execution ticket.
export async function reviewOpening(
  review: (input: ConcurrentInput, signal: AbortSignal) => Promise<ConcurrentVerdict | undefined>,
  input: Pick<ConcurrentInput, "submissionID" | "instruction" | "image">,
  owner: AbortSignal,
) {
  const signal = AbortSignal.any([owner, AbortSignal.timeout(2500)]);
  if (signal.aborted) return;
  let cancel!: () => void;
  const cancelled = new Promise<undefined>(resolve => {
    cancel = () => resolve(undefined);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const verdict = await Promise.race([
      cancelled, review({ ...input, op: "observe", phase: "thinking" }, signal),
    ]);
    if (!signal.aborted) return verdict;
  } catch { /* Lack of a judgement cannot clear a disputed surface. */ }
  finally { signal.removeEventListener("abort", cancel); }
}

// Authorization and freshness are different. A later notice can overtake
// the JPEG without revoking the right to examine an already captured frame.
type Evidence = { picture: LivePicture; authorized(): boolean };
type Candidate = { input: ConcurrentInput; current(): boolean; evidence?: Evidence };
type Flight = Candidate & {
  controller: AbortController;
  timer: NodeJS.Timeout;
  original?: () => boolean;
  waiting?: ConcurrentVerdict;
};

// Providers have their own deadlines (up to 12 s). This last bound also
// frees the single slot if a provider ignores cancellation or never settles.
const hardDeadlineMs = 12_500;

function check(test: () => boolean): boolean {
  try { return test(); }
  catch { return false; }
}

function authorized(candidate: Candidate): boolean {
  return check(candidate.evidence?.authorized ?? candidate.current);
}

function sameScope(first: Candidate, second: Candidate): boolean {
  const a = first.input, b = second.input;
  const p = first.evidence?.picture, q = second.evidence?.picture;
  return a.submissionID === b.submissionID && a.phase === b.phase && a.op === b.op &&
    a.instruction === b.instruction && !!a.allowNext === !!b.allowNext &&
    a.completed?.length === b.completed?.length &&
    (a.completed?.every((op, i) => op === b.completed?.[i]) ?? true) &&
    p?.pid === q?.pid && p?.window === q?.window && p?.generation === q?.generation &&
    p?.pictureSize?.[0] === q?.pictureSize?.[0] && p?.pictureSize?.[1] === q?.pictureSize?.[1];
}

// One advisory reader for a decision or an active native operation. It
// never owns a dispatch ticket and neither the planner nor the device waits
// for it. The owner revokes the reader on takeover, replacement or Stop.
export class ConcurrentReview {
  private active?: Flight;
  private latest?: Candidate;
  private stopped = false;
  private wake?: () => void;
  private accepted?: LivePicture;

  // Only a terminal answer may join a review already in flight for the
  // same picture. Never start a model, delay input, or wait for a stale
  // surface. An unanswered review is not affirmative evidence.
  async beforeAnswer(picture: LivePicture, signal: AbortSignal) {
    if (signal.aborted || this.stopped || this.wake) return false;
    if ((this.latest ?? this.active)?.evidence?.picture !== picture)
      return this.accepted === picture;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, 1200);
      timer.unref();
      this.wake = done;
      signal.addEventListener("abort", done, { once: true });
    });
    return !this.stopped && !signal.aborted && this.accepted === picture;
  }

  constructor(
    private readonly review: (input: ConcurrentInput, signal: AbortSignal) => Promise<ConcurrentVerdict | undefined>,
    private readonly publish: (verdict: ConcurrentVerdict, picture?: LivePicture) => void,
  ) {}

  offer(input: ConcurrentInput, current: () => boolean, evidence?: Evidence): void {
    if (this.stopped) return;
    const snapshot = input.completed ? { ...input, completed: [...input.completed] } : { ...input };
    const next = { input: snapshot, current, evidence };
    if ((evidence && evidence.picture.image !== input.image) || !authorized(next) || this.stopped) return;
    const active = this.active;
    if (!active) {
      this.start(next);
      return;
    }
    const same = sameScope(active, next);
    const previous = (this.latest ?? active).evidence?.picture, picture = evidence?.picture;
    if (same && previous && picture && (picture.captureTime < previous.captureTime ||
        picture.capturedAt < previous.capturedAt || picture.revision < previous.revision)) return;
    const retained = (!active.original || check(active.original)) && authorized(active);
    // Renew only the binding of identical model inputs on one uninterrupted
    // surface. A different intermediate frame permanently displaces the old
    // judgment, even if the same pixels later return.
    if (same && retained && !this.latest && active.input.image === input.image &&
        active.input.before === input.before) {
      if (evidence) {
        active.evidence = evidence;
        active.current = current;
        if (active.waiting) this.finish(active.controller, active.waiting);
      }
      return;
    }
    this.wake?.();
    this.latest = next;
    // Keep the transport running through rapid changes on the same surface.
    // Cancelling on every frame could keep a cold model from ever starting.
    if (!same || !retained || active.waiting) this.cancel(active.controller);
  }

  private start(candidate: Candidate): void {
    this.accepted = undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => this.cancel(controller), hardDeadlineMs);
    timer.unref();
    this.active = { ...candidate, controller, timer, original: candidate.evidence?.authorized };
    try {
      void this.review(candidate.input, controller.signal).then(
        verdict => this.finish(controller, verdict),
        () => this.finish(controller),
      );
    } catch {
      this.finish(controller);
    }
  }

  private cancel(controller: AbortController): void {
    if (this.active?.controller !== controller) return;
    controller.abort();
    this.finish(controller);
  }

  private finish(controller: AbortController, verdict?: ConcurrentVerdict): void {
    const active = this.active;
    if (!active || active.controller !== controller) return;
    const valid = !controller.signal.aborted && !this.stopped && !this.latest && !!verdict &&
      (!active.original || check(active.original)) && authorized(active);
    const current = valid && check(active.current);
    if (this.active !== active) return;
    if (valid && !current && active.evidence) {
      // A newer revision was announced while the encoder was still busy.
      // Only a subsequent authenticated, byte-identical offer can release
      // this result. A changed picture starts its own review immediately.
      active.waiting = verdict;
      return;
    }
    clearTimeout(active.timer);
    this.active = undefined;
    const next = this.latest;
    this.latest = undefined;
    if (this.stopped) return;
    if (next) {
      // Even if the newer owner has since expired, the old picture cannot
      // become current again. Never publish a displaced verdict.
      if (authorized(next) && !this.stopped) this.start(next);
      return;
    }
    this.wake?.();
    if (!current || !verdict) return;
    const picture = active.evidence?.picture;
    if (verdict.decision === "continue") this.accepted = picture;
    if (verdict.next && (!picture || !active.input.allowNext ||
        active.input.phase !== "executing" || verdict.decision !== "continue")) {
      const { next: _, ...advice } = verdict;
      verdict = advice;
    }
    try {
      if (picture) this.publish(verdict, picture);
      else this.publish(verdict);
    }
    catch { /* A retired owner cannot affect the main execution path. */ }
  }

  stop(): void {
    this.stopped = true;
    this.accepted = undefined;
    this.wake?.();
    this.latest = undefined;
    if (this.active) this.cancel(this.active.controller);
  }
}
