// Consumes the existing ~2 s transport samples. One instance per peer.
// No business events, timers or connection callbacks belong here.
type Sample = Partial<Record<"audioPackets" | "videoPackets" | "audioLoss" | "videoLoss" | "rttMs", number>>;
const horizonMs = 6500;

function loss(value?: number, packets?: number, previous?: number) {
  // A paused sender can keep returning the last remote receiver report.
  if (packets != null && !(packets > (previous ?? 0))) return;
  if (value != null && value >= 0 && value <= 1) return value;
}

export class NetworkQuality {
  private last = -Infinity;
  private previous?: Sample;
  private recent: { at: number; abnormal: boolean }[] = [];
  private lastValid = -Infinity;
  private healthy = 0;
  private showing?: number;

  sample(stats: Sample, at: number) {
    if (at <= this.last) return;
    if (at - this.last > horizonMs) this.healthy = 0;
    this.last = at;
    const audioLoss = loss(stats.audioLoss, stats.audioPackets, this.previous?.audioPackets);
    const videoLoss = loss(stats.videoLoss, stats.videoPackets, this.previous?.videoPackets);
    if (stats.audioPackets != null || stats.videoPackets != null) this.previous = stats;
    const rttMs = stats.rttMs != null && Number.isFinite(stats.rttMs) && stats.rttMs >= 0 ? stats.rttMs : undefined;
    const values = { ...(audioLoss != null && { audioLoss }), ...(videoLoss != null && { videoLoss }),
      ...(rttMs != null && { rttMs }) };
    const valid = Object.keys(values).length > 0;
    const exceeds = (fraction: number, delay: number) =>
      audioLoss != null && audioLoss >= fraction ? "audio_loss" :
      videoLoss != null && videoLoss >= fraction ? "video_loss" :
      rttMs != null && rttMs >= delay ? "rtt" : undefined;
    const severe = exceeds(0.2, 1000);
    const abnormal = exceeds(0.1, 500);
    this.recent = this.recent.filter(s => at - s.at <= horizonMs).slice(-2);
    this.recent.push({ at, abnormal: !!abnormal });
    const abnormalSamples = this.recent.filter(s => s.abnormal).length;
    if (valid) this.lastValid = at;
    this.healthy = valid && !exceeds(0.05, 350) ? Math.min(2, this.healthy + 1) : 0;
    const metrics = { ...values, abnormalSamples, normalSamples: this.healthy };
    if (this.showing == null) {
      if (!abnormal || (!severe && abnormalSamples < 2)) return;
      this.showing = at;
      return { ...metrics, action: "show", networkQuality: "unstable",
        triggerType: severe ? "severe" : "sustained", triggerMetric: severe ?? abnormal };
    }
    // Missing data breaks the recovery streak. Expire a stale warning
    // separately so a paused stream is never reported as recovered.
    const stale = at - this.lastValid > horizonMs;
    if (!stale && this.healthy < 2) return;
    const warningDurationMs = Math.round(at - this.showing);
    this.showing = undefined;
    return { ...metrics, action: "hide", networkQuality: stale ? "unknown" : "normal", warningDurationMs };
  }

  end(at: number) {
    if (this.showing == null) return;
    const warningDurationMs = Math.round(at - this.showing);
    this.showing = undefined;
    return { action: "clear", networkQuality: "unknown", warningDurationMs };
  }
}
