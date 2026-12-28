// Measure only work completed in this process at the current batch size.
// A page read must not start a timer or change the rate estimate.
export class SideDiveBuildPace {
  private batch = 0;
  private since = 0;
  private units = 0;
  private rate = 0;
  private samples = 0;
  private pausedAt?: number;

  reset(batch = 0, now = performance.now()) {
    this.batch = batch;
    this.since = now;
    this.units = this.rate = this.samples = 0;
    this.pausedAt = undefined;
  }

  pause(now: number) {
    this.pausedAt ??= now;
  }

  resume(batch: number, now: number) {
    if (batch !== this.batch) this.reset(batch, now);
    if (this.pausedAt !== undefined) {
      this.since += now - this.pausedAt;
      this.pausedAt = undefined;
    }
  }

  commit(units: number, now: number) {
    this.units += units;
    const elapsed = (this.pausedAt ?? now) - this.since;
    if (elapsed < 1500 || !this.units) return;
    const sample = this.units / elapsed;
    this.rate = this.samples ? 0.7 * this.rate + 0.3 * sample : sample;
    this.samples++;
    this.units = 0;
    this.since += elapsed;
  }

  seconds(batch: number, remaining: number) {
    if (batch !== this.batch || this.pausedAt !== undefined || this.samples < 2 || !remaining) return;
    return Math.ceil(remaining / this.rate / 1000);
  }
}
