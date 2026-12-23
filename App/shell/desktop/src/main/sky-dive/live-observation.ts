import { sameWindow, type Frame } from "./contract.js";
import { hasInputBoundary, inputHeld, inputStatus } from "./input-boundary.js";
import { retainedPicture } from "./sequence.js";
import type { FrameNotice, ScreenFeed } from "./watch.js";

// Evidence only. In particular there is no AX observation, input token or
// native view here. A new actionable view must still go through observe().
export type LivePicture = Readonly<{
  pid: number;
  window: number;
  generation: number;
  revision: number;
  captureTime: number;
  capturedAt: number;
  pictureSize?: readonly [number, number];
  image: string;
}>;
export interface LiveObservationWindow {
  recent(): readonly LivePicture[];
  finish(): Promise<readonly LivePicture[]>;
  stop(): void;
}
type Capture = Frame & Required<Pick<Frame, "generation" | "revision" | "captureTime" | "capturedAt">>;
type Receiver = (picture: LivePicture, signal: AbortSignal) => void | Promise<void>;
type Subscription = {
  receive: Receiver; controller: AbortController; busy: boolean; pending?: LivePicture; review: boolean;
};
// An already authorized, named window may be observed while another app
// stays in front. This binding is never a grant to switch apps or to act.
export type BackgroundDecision = {
  readonly foregroundPID: number;
  readonly frame: Frame;
  current(): boolean;
};
type Stream = {
  readonly identity?: symbol;
  background?: BackgroundDecision;
  app?: string;
  action?: { since: number; initialRevision: number; sampled: boolean; closing: boolean };
  authorized: () => boolean;
  frame: Capture;
  wanted: number;
  minCapture: number;
  latestNotice?: number;
  overtaken?: boolean;
  pictures: LivePicture[];
  subscribers: Set<Subscription>;
  timer?: NodeJS.Timeout;
  reading?: Promise<void>;
  stopped: AbortController;
};

const prefix = "data:image/jpeg;base64,";
const interval = 100;
const history = 3;

function valid(f: Frame): f is Capture {
  return !f.inspection && f.generation != null && !!f.revision && !!f.captureTime &&
    (f.retiredCaptureTime ?? 0) < f.captureTime && f.capturedAt != null &&
    f.capturedAt <= f.time + 0.05 && !inputHeld(f);
}
function metadata(f: Capture): Capture {
  const { pid, window, generation, revision, captureTime, capturedAt, time,
    inputRevision, buttonsDown, keysDown, inputAt, keyAt, motionAt, pointerInputAt } = f;
  return { pid, window, generation, revision, captureTime, capturedAt, time, rect: [...f.rect],
    inputRevision, buttonsDown, keysDown, inputAt, keyAt, motionAt, pointerInputAt };
}
function picture(f: Capture, image: string): LivePicture {
  const { pid, window, generation, revision, captureTime, capturedAt } = f;
  return Object.freeze({ pid, window, generation, revision, captureTime, capturedAt, image,
    pictureSize: f.pictureSize && Object.freeze([...f.pictureSize] as const) });
}

// One owner per submitted task. The helper owns window capture and its delivery
// rate. The channel requests a JPEG only in response to a newer revision.
// A single pending revision replaces a queue, including while a read is slow.
export class LiveObservation {
  private stream?: Stream;
  private stopped = false;
  private readonly end = () => this.cancel();

  constructor(
    private readonly feed: ScreenFeed,
    private readonly signal?: AbortSignal,
    private readonly current: () => boolean = () => true,
  ) {
    if (signal?.aborted) this.stopped = true;
    else signal?.addEventListener("abort", this.end, { once: true });
  }

  // Call only with pixels freshly authorized and bound to this capture.
  // Rebinding the same stream preserves useful history across model turns.
  start(frame: Frame, image: string, authorized?: () => boolean, background?: BackgroundDecision): boolean {
    if (this.stopped || this.stream?.action) return false;
    if ((background && (background.frame !== frame || frame.pid === background.foregroundPID ||
        inputStatus(frame) !== "ready" || !this.feed.streaming)) ||
        !valid(frame) || !image.startsWith(prefix) || image.length <= prefix.length ||
        image.length > 2_700_000 + prefix.length || (frame.jpeg && prefix + frame.jpeg !== image)) {
      this.pause();
      return false;
    }
    let s = this.stream;
    if (s && frame.pid === s.frame.pid && frame.window === s.frame.window &&
        frame.generation < s.frame.generation) return false;
    // A new native observation issues its own grant. Keep the video history
    // only if the old and the new grant are both valid right now. In
    // particular a switch away and back invalidates the old foreground.
    const sameOwner = s?.background === background || (s?.background && background &&
      s.background.foregroundPID === background.foregroundPID && this.live(s) && background.current());
    if (s && (!sameOwner || !sameWindow(s.frame, frame) || s.frame.generation !== frame.generation ||
      s.app !== this.feed.target?.app || s.frame.inputRevision !== frame.inputRevision ||
      (frame.retiredCaptureTime ?? 0) >= s.frame.captureTime)) {
      this.pause();
      s = undefined;
    }
    if (!s) {
      s = this.stream = {
        identity: Symbol(), background, app: this.feed.target?.app, authorized: authorized ?? (() => true),
        frame: metadata(frame), wanted: frame.revision, minCapture: frame.captureTime,
        pictures: [picture(frame, image)], subscribers: new Set(), stopped: new AbortController(),
      };
    } else {
      s.background = background;
      if (authorized) s.authorized = authorized;
      if (frame.captureTime === s.frame.captureTime && (frame.revision !== s.frame.revision ||
          image !== s.pictures.at(-1)?.image)) {
        this.pause();
        return false;
      }
      if (frame.captureTime > s.frame.captureTime && frame.revision >= s.wanted &&
          frame.captureTime >= s.minCapture && retainedPicture(s.frame, frame) && this.live(s))
        this.append(s, frame, image);
    }
    this.notice(this.feed.change);
    return this.live(s);
  }

  // A local continuity marker for the current authorized reader. It cannot
  // recover an observation, select a target or start a new capture. A new
  // grant after a gap, even for the same PID, gets a different symbol.
  identity(source: Frame, app: string): symbol | undefined {
    const s = this.stream, { input, target, change } = this.feed;
    if (!s?.identity || s.action || !this.feed.streaming || !target || !this.live(s) ||
        !valid(source) || !hasInputBoundary(source) || !sameWindow(source, s.frame) ||
        source.generation !== s.frame.generation || source.inputRevision !== s.frame.inputRevision ||
        inputStatus(source, input ?? source) !== "ready" ||
        (s.background ? s.background.frame !== source : target.pid !== source.pid || target.app !== app)) return;
    if (change && (change.invalidated || change.pid !== source.pid || change.window !== source.window ||
        change.generation !== source.generation || (change.retiredCaptureTime ?? 0) >= source.captureTime ||
        (change.inputRevision != null && change.inputRevision !== source.inputRevision) || inputHeld(change))) return;
    return s.identity;
  }

  // Invoked only after the normal decision has detached and the native
  // dispatch barrier has succeeded. The starting sample is a clock boundary,
  // never a picture of the action. No decision subscribers or AX survive.
  observeOnly(frame: Frame, receive?: Receiver, authorized: () => boolean = () => true): LiveObservationWindow | undefined {
    const target = this.feed.target;
    if (this.stopped || this.stream || !valid(frame) || !target || target.pid !== frame.pid) return;
    const atOpen = this.feed.change;
    const s: Stream = {
      app: target.app, authorized, frame: metadata(frame),
      wanted: frame.revision, minCapture: frame.captureTime, pictures: [],
      subscribers: new Set(), stopped: new AbortController(),
      action: {
        since: Math.max(frame.time, frame.capturedAt, atOpen?.capturedAt ?? 0),
        initialRevision: Math.max(frame.revision, atOpen?.revision ?? 0),
        sampled: false, closing: false,
      },
    };
    this.stream = s;
    this.notice(atOpen);
    if (!this.live(s)) return;
    if (receive) this.listen(s, receive);
    return {
      recent: () => this.snapshot(s),
      finish: () => this.finish(s),
      stop: () => { if (this.stream === s) this.pause(); },
    };
  }

  private async finish(s: Stream): Promise<readonly LivePicture[]> {
    if (!s.action || s.action.closing || !this.live(s)) return [];
    this.notice(this.feed.change);
    if (!this.live(s)) return [];
    // Freeze the final notification's capture ID. A slow encoder may still
    // deliver that exact picture, but cannot add an after-the-fact image.
    s.action.closing = true;
    clearTimeout(s.timer);
    if (s.wanted > s.frame.revision) {
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>(resolve => { timeout = setTimeout(resolve, interval / 2); });
      try {
        await Promise.race([this.reconcile(s), deadline]);
      } finally {
        clearTimeout(timeout);
      }
    }
    const result = this.snapshot(s);
    // A normal completion is not a user cancellation. Let a receiver that
    // already accepted a picture finish its own authorization and delivery.
    if (this.stream === s) this.detach(s, false);
    return result;
  }

  private live(s: Stream): boolean {
    if (this.stream !== s || this.stopped) return false;
    const { target, input } = this.feed;
    try {
      if ((!s.action || (target && this.feed.streaming !== false)) &&
          (s.background
            ? !s.action && this.feed.streaming && target?.pid === s.background.foregroundPID && s.background.current()
            : !target || target.pid === s.frame.pid) &&
          (s.app == null || target?.app === s.app) &&
          (!input || input.inputRevision == null || (input.inputRevision < (s.frame.inputRevision ?? -1) ||
            inputStatus(s.frame, input, "pointer") === "ready")) &&
          this.current() && s.authorized()) return this.stream === s;
    } catch { /* A lost owner cannot continue collecting pictures. */ }
    if (this.stream === s) this.pause();
    return false;
  }

  notice(n?: FrameNotice): void {
    const s = this.stream;
    if (!s || !this.live(s) || !n) return;
    const f = s.frame;
    if (n.pid !== f.pid || n.window !== f.window || (s.action && n.generation !== f.generation)) {
      // A newer generation belongs to another window. A delayed notice
      // from a previous reader cannot evict a current decision.
      if (s.action || (n.generation != null && n.generation > f.generation) ||
          (s.background && (n.generation == null || n.generation >= f.generation))) this.pause();
      return;
    }
    if (n.generation == null || n.generation < f.generation) return;
    if (n.invalidated || n.generation > f.generation || (n.retiredCaptureTime ?? 0) >= f.captureTime ||
        (s.action && inputHeld(n)) ||
        (n.inputRevision != null && n.inputRevision > (f.inputRevision ?? -1) &&
          inputStatus(f, n, "pointer") !== "ready")) {
      this.pause();
      return;
    }
    if (n.retiredCaptureTime) this.trim(s, n.retiredCaptureTime);
    if (s.action && (s.action.closing || (n.revision ?? 0) <= s.action.initialRevision ||
        (n.capturedAt != null && n.capturedAt <= s.action.since))) return;
    if (!n.revision || n.revision < s.wanted || n.revision <= f.revision ||
        !n.captureTime || n.captureTime <= f.captureTime ||
        n.captureTime < s.minCapture || (n.capturedAt != null && n.capturedAt < f.capturedAt)) return;
    if (n.revision > s.wanted) {
      s.wanted = n.revision;
      s.minCapture = n.captureTime;
    } else if (s.action || n.captureTime <= (s.latestNotice ?? s.minCapture)) return;
    // A late encoder can miss the first frame of a new revision. One
    // subsequent exposure may wake the read again, without moving the
    // required timestamp forward on every identical display tick.
    s.latestNotice = n.captureTime;
    this.schedule(s);
  }

  private schedule(s: Stream) {
    // Do not reset the deadline on each notification. A busy window must
    // still produce progress, but never accumulate pending native reads.
    if (s.timer || s.reading || s.action?.closing || s.frame.revision >= s.wanted || !this.live(s)) return;
    // A short gesture may settle before the next timer tick. Start the
    // first read in this turn, then coalesce all further notices as usual.
    if (s.action && !s.action.sampled) {
      void this.read(s);
      return;
    }
    s.timer = setTimeout(() => {
      s.timer = undefined;
      if (this.live(s) && s.wanted > s.frame.revision) void this.read(s);
    }, interval);
    s.timer.unref();
  }

  private read(s: Stream): Promise<void> {
    // A late encoder from an already retired action must never block
    // publication or invalidate a new observation on the same feed.
    if (s.reading) return s.reading;
    clearTimeout(s.timer);
    s.timer = undefined;
    const wanted = s.wanted, minCapture = s.minCapture, notice = s.latestNotice;
    s.overtaken = false;
    if (s.action) s.action.sampled = true;
    s.reading = Promise.resolve().then(() => this.live(s) ? this.feed.sample(true) : undefined)
      .then(f => {
        if (!this.live(s) || !f) return;
        this.notice(this.feed.change);
        if (!this.live(s)) return;
        if (!sameWindow(s.frame, f) || f.generation !== s.frame.generation ||
            (f.retiredCaptureTime ?? 0) >= s.frame.captureTime || inputHeld(f) ||
            (f.inputRevision !== s.frame.inputRevision && inputStatus(s.frame, f, "pointer") !== "ready")) {
          this.pause();
          return;
        }
        if (!valid(f) || !f.jpeg || f.jpeg.length > 2_700_000 ||
            f.revision < wanted || f.captureTime < minCapture || f.captureTime <= s.frame.captureTime ||
            !retainedPicture(s.frame, f)) return;
        // An encoder can trail the metadata pipe throughout a drag. Keep
        // ordered action evidence even then, without relaxing publication.
        if (s.action) {
          if (f.capturedAt <= s.action.since ||
              (s.action.closing && (f.captureTime !== s.minCapture || f.revision !== s.wanted))) return;
        } else if (f.revision < s.wanted || f.captureTime < s.minCapture) {
          // Native metadata can stay ahead of every JPEG on a busy window.
          // A reviewer can veto stale work from this sample. A decision
          // must still obtain an independently authorized current capture.
          s.overtaken = true;
          const sample = picture(f, prefix + f.jpeg);
          for (const sub of s.subscribers) if (sub.review) this.deliver(s, sub, sample);
          return;
        }
        this.append(s, f, prefix + f.jpeg);
      }).catch(() => {
        // Keep the unresolved revision. An unavailable frame cannot pass
        // the synchronous publication check or trigger a retry loop.
      }).finally(() => {
        s.reading = undefined;
        if (this.stream === s && (s.wanted > wanted || s.latestNotice !== notice)) this.schedule(s);
      });
    return s.reading;
  }

  // An early decision must account for the latest notification, without
  // waiting for the background cadence. A second read covers a notification
  // that overtook the first. A continuing race is reported as unresolved.
  async flush(): Promise<LivePicture | undefined> {
    const s = this.stream;
    if (!s || s.action) return;
    return this.reconcile(s);
  }

  private async reconcile(s: Stream) {
    for (let attempt = 0; attempt <= 2; attempt++) {
      this.notice(this.feed.change);
      if (!this.live(s)) return;
      if (s.frame.revision >= s.wanted) return s.pictures.at(-1);
      if (attempt === 2) return;
      const signal = s.stopped.signal;
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", resolveRead, { once: true });
        function resolveRead() {
          signal.removeEventListener("abort", resolveRead);
          resolve();
        }
        void this.read(s).then(resolveRead);
      });
    }
  }

  // Only a verified JPEG overtaken during this read establishes motion.
  // An encoder failure, an expired surface or metadata alone cannot do so.
  // Expose the new lower bound, never the stale image or a device handle.
  motionBoundary() {
    const s = this.stream;
    if (!s?.overtaken || s.action || !this.live(s) || s.wanted <= s.frame.revision) return;
    const n = this.feed.change;
    if (!n || n.invalidated || n.pid !== s.frame.pid || n.window !== s.frame.window ||
        n.generation !== s.frame.generation || n.inputRevision !== s.frame.inputRevision ||
        (n.retiredCaptureTime ?? 0) >= s.frame.captureTime || inputHeld(n)) return;
    return { generation: s.frame.generation, revision: s.wanted, captureTime: s.minCapture };
  }

  recent(): readonly LivePicture[] {
    const s = this.stream;
    return s && !s.action ? this.snapshot(s) : [];
  }

  private snapshot(s: Stream): readonly LivePicture[] {
    if (!this.live(s)) return [];
    this.notice(this.feed.change);
    return this.live(s) ? s.pictures.slice() : [];
  }

  private trim(s: Stream, retired: number) {
    while (s.pictures.length && s.pictures[0].captureTime <= retired) s.pictures.shift();
  }

  private append(s: Stream, frame: Capture, image: string) {
    s.overtaken = false;
    s.frame = metadata(frame);
    s.wanted = Math.max(s.wanted, frame.revision);
    s.minCapture = Math.max(s.minCapture, frame.captureTime);
    this.trim(s, frame.retiredCaptureTime ?? 0);
    const p = picture(frame, image);
    if (s.pictures.length === history) s.pictures.shift();
    s.pictures.push(p);
    for (const sub of s.subscribers) this.deliver(s, sub, p);
  }

  // Callers needing earlier frames take a bounded snapshot with recent().
  // Each consumer independently keeps at most one unsent update.
  subscribe(receive: Receiver): () => void {
    const s = this.stream;
    if (!s || s.action || !this.live(s)) return () => {};
    return this.listen(s, receive);
  }

  // Read-only review and invalidation. These samples may lag metadata.
  // Never use them as publication evidence or executable observations.
  subscribeReview(receive: Receiver): () => void {
    const s = this.stream;
    if (!s || s.action || !this.live(s)) return () => {};
    return this.listen(s, receive, true);
  }

  private listen(s: Stream, receive: Receiver, review = false) {
    const sub: Subscription = { receive, controller: new AbortController(), busy: false, review };
    s.subscribers.add(sub);
    return () => this.remove(s, sub);
  }

  private deliver(s: Stream, sub: Subscription, p: LivePicture) {
    if (!s.subscribers.has(sub) || !this.live(s)) return;
    if (sub.busy) {
      sub.pending = p;
      return;
    }
    sub.busy = true;
    const done = () => {
      sub.busy = false;
      const next = sub.pending;
      sub.pending = undefined;
      if (next && (s.pictures.includes(next) || (sub.review && next.captureTime > s.frame.captureTime &&
          next.captureTime > (this.feed.change?.retiredCaptureTime ?? 0)))) this.deliver(s, sub, next);
    };
    try {
      const pending = sub.receive(p, sub.controller.signal);
      if (pending) void pending.then(done, () => this.remove(s, sub));
      else done();
    } catch {
      this.remove(s, sub);
    }
  }

  private remove(s: Stream, sub: Subscription) {
    if (!s.subscribers.delete(sub)) return;
    sub.pending = undefined;
    sub.controller.abort();
  }

  pause() {
    const s = this.stream;
    if (s) this.detach(s, true);
  }

  private detach(s: Stream, abort: boolean) {
    this.stream = undefined;
    clearTimeout(s.timer);
    s.pictures.length = 0;
    s.stopped.abort();
    for (const sub of s.subscribers) {
      sub.pending = undefined;
      if (abort) sub.controller.abort();
    }
    s.subscribers.clear();
  }

  cancel() {
    this.stopped = true;
    this.signal?.removeEventListener("abort", this.end);
    this.pause();
  }
}
