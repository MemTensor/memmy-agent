// Geometry-only clock. The owner starts one request and calls schedule after
// that request ends. Never queue missed ticks or keep the process alive.
export class MarkPolling {
  private timer?: ReturnType<typeof setTimeout>;
  private next?: number;
  private fastUntil = 0;

  constructor(private readonly poll: () => void) {}

  private cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  begin() {
    this.cancel();
    return performance.now();
  }

  reset() {
    this.cancel();
    this.next = undefined;
    this.fastUntil = 0;
  }

  schedule(start: number, changed: boolean, maximumFramesPerSecond?: number) {
    if (changed) this.fastUntil = start + 500;
    const now = performance.now();
    if (now < this.fastUntil) {
      const interval = 1000 / Math.max(1, maximumFramesPerSecond ?? 60);
      // Carry fractional deadlines across normal timer jitter. Rebase an
      // overdue request instead of running a burst of stale geometry reads.
      const due = Math.min(start, this.next ?? start) + interval;
      this.next = Math.min(this.fastUntil, due > now ? due : now + interval);
    } else {
      this.next = start + 64 > now ? start + 64 : now + 64;
    }
    this.timer = setTimeout(this.poll, Math.max(1, Math.ceil(this.next - now)));
    this.timer.unref?.();
  }
}
