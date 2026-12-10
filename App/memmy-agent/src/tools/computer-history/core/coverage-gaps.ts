const historyLimit = 512;

/** Bounded interval history. Recovery never erases an affected interval. */
export class CaptureCoverageGaps {
  private readonly gaps: Array<{ from: number; through: number; code: string }> = [];
  private readonly latestFault = new Map<string, number>();
  private readonly states = new Map<string, Array<{ at: number; unavailable: boolean }>>();

  // Deferred native diagnostics retain their observation time. Keep transitions ordered
  // so old failures still affect their own ranges without reopening a recovered issue.
  setUnavailable(code: string, at: number, unavailable: boolean) {
    if (unavailable) this.latestFault.set(code, Math.max(at, this.latestFault.get(code) ?? -Infinity));
    const states = this.states.get(code) ?? [];
    const index = states.findIndex(state => state.at >= at);
    const existing = states[index];
    if (existing?.at === at) {
      if (existing.unavailable !== unavailable) {
        this.add(code, at); // An instantaneous fault counts, but recovery wins after this instant.
        existing.unavailable = false;
      }
      return;
    }
    states.splice(index < 0 ? states.length : index, 0, { at, unavailable });
    this.states.set(code, states);
    if (states.length > historyLimit) {
      const oldest = states.shift()!;
      if (oldest.unavailable) this.add(code, oldest.at, states[0]!.at);
    }
  }

  // A native checkpoint may list a batched fault without its timestamp. Discount
  // it only if we saw both the fault and its recovery strictly before the range.
  recoveredBefore(code: string, from: number): boolean {
    const fault = this.latestFault.get(code);
    if (fault === undefined || fault >= from) return false;
    return this.states.get(code)!.some(state => !state.unavailable && state.at >= fault && state.at < from);
  }

  add(code: string, from: number, through = from) {
    this.gaps.push({ code, from, through: Math.max(from, through) });
    if (this.gaps.length > historyLimit) {
      const a = this.gaps.shift()!, b = this.gaps.shift()!;
      this.gaps.unshift({ code: "coverage_history_compacted", from: Math.min(a.from, b.from), through: Math.max(a.through, b.through) });
    }
  }
  within(from: number, through: number): string[] {
    const issues = new Set(this.gaps.filter(gap => gap.from <= through && gap.through >= from).map(gap => gap.code));
    for (const [code, states] of this.states) {
      if (states.some((state, i) => state.unavailable && state.at <= through
        && (states[i + 1]?.at ?? Infinity) >= from)) issues.add(code);
    }
    return [...issues];
  }
}
