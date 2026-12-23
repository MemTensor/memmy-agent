// Only a positive throttle indication postpones new handshakes. There is
// no task budget, fixed request rate or effect on already open sockets.
// A burst of rejections counts as one outage. Spread the queued handshakes
// slightly so speculative readers don't all retry with the next user turn.
export class RealtimeAdmission {
  private until = 0;
  private next = 0;
  private interval = 0;

  throttle() {
    const now = performance.now();
    if (this.until > now) return;
    this.interval = this.interval && now - this.until < 10_000 ? Math.min(8000, this.interval * 2) : 1000;
    this.next = this.until = now + this.interval;
  }

  wait(signal?: AbortSignal): Promise<void> | undefined {
    signal?.throwIfAborted();
    const now = performance.now();
    if (!this.interval || now >= this.until + 1000) return;
    if (this.next <= now) {
      this.next = now + 200;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const stop = () => { clearTimeout(timer); reject(signal?.reason); };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", stop);
        try { resolve(this.wait(signal)); } catch (error) { reject(error); }
      }, Math.ceil(this.next - now));
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}
