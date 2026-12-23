// A temporary device mute or an interrupted AudioContext is not a user
// request to close the listener. Only a new worklet packet proves recovery.
export type CaptureStatus = "muted" | "suspended" | "ended" | "stalled" | "resumed";
export class CaptureContinuity {
  private timer?: ReturnType<typeof setTimeout>;
  private last = Date.now();
  private receivingSince?: number;
  private interrupted = false;
  private resuming = false;
  private stalledAt?: number;
  private closed = false;
  private replacing = false;
  private ended = false;
  private blocked = false;

  constructor(private readonly track: MediaStreamTrack, private readonly context: AudioContext,
    private readonly notify: (status: CaptureStatus) => void, private readonly replace: () => void) {
    track.addEventListener("ended", this.end);
    track.addEventListener("mute", this.check);
    track.addEventListener("unmute", this.check);
    context.addEventListener?.("statechange", this.check);
    this.timer = setTimeout(this.check, 200);
  }

  private end = () => {
    this.ended = true;
    this.check();
  };

  private check = () => {
    if (this.closed || this.replacing) return;
    clearTimeout(this.timer);
    const state: string = this.context.state;
    const dead = this.ended || this.track.readyState === "ended" || state === "closed";
    const paused = state === "suspended" || state === "interrupted";
    // A resumed track has not had a chance to deliver a fresh packet yet.
    // Time spent muted must not count against its post-resume deadline.
    if (this.blocked && !paused && !this.track.muted) this.last = Date.now();
    this.blocked = paused || this.track.muted;
    const gap = Date.now() - this.last;
    if (dead || this.blocked || gap >= 800) this.receivingSince = undefined;
    if (!this.interrupted && (dead || gap >= 800)) {
      this.interrupted = true;
      this.notify(dead ? "ended" : this.track.muted ? "muted" : paused ? "suspended" : "stalled");
    }
    // A delayed event loop can first notice a long gap when a modal
    // closes. Let already queued worklet and state events run before
    // replacing a source which may still be delivering normally.
    if (this.blocked || gap < 800) this.stalledAt = undefined;
    else this.stalledAt ??= Date.now();
    if (dead || (this.stalledAt != null && Date.now() - this.stalledAt >= 2200)) {
      this.replacing = true;
      this.replace();
      return;
    }
    // No competing getUserMedia while the system owns a live track.
    if (paused && !this.resuming) {
      this.resuming = true;
      void this.context.resume().catch(() => {}).finally(() => { this.resuming = false; });
    }
    this.timer = setTimeout(this.check, this.interrupted ? 750 : 200);
  };

  packet() {
    if (this.closed || this.replacing || this.track.muted || this.track.readyState === "ended" ||
        (this.context.state && this.context.state !== "running")) return false;
    const now = Date.now();
    if (this.receivingSince == null || now < this.last || now - this.last >= 800) this.receivingSince = now;
    this.last = now;
    this.stalledAt = undefined;
    if (this.interrupted) this.notify("resumed");
    this.interrupted = false;
    return true;
  }

  // One live packet restores the UI. A device that repeatedly opens for
  // just a few packets must retain its backoff across those short streams.
  get stable() {
    return this.receivingSince != null && this.last - this.receivingSince >= 5000;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.track.removeEventListener?.("ended", this.end);
    this.track.removeEventListener?.("mute", this.check);
    this.track.removeEventListener?.("unmute", this.check);
    this.context.removeEventListener?.("statechange", this.check);
  }
}
