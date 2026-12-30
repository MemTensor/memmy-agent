import { describe, expect, it } from "vitest";
import { NetworkQuality } from "../src/main/side-dive/network-quality.js";

describe("passive per-peer network warning", () => {
  it("uses the two Dec 30 loss bursts and clears state on replacement", () => {
    const first = new NetworkQuality();
    expect(first.sample({ audioLoss: 0.2383, videoLoss: 0.0352, rttMs: 191 }, 0))
      .toMatchObject({ action: "show", triggerMetric: "audio_loss", triggerType: "severe" });
    expect(first.sample({ audioLoss: 0, videoLoss: 0 }, 2019)).toBeUndefined();
    expect(first.sample({ audioLoss: 0.7891, videoLoss: 0.5742 }, 4034)).toBeUndefined();
    expect(first.end(5950)).toMatchObject({ action: "clear", warningDurationMs: 5950 });
    expect(first.end(6000)).toBeUndefined();
    const second = new NetworkQuality();
    expect(second.sample({ audioLoss: 0.1484, videoLoss: 0.0859, rttMs: 187 }, 0)).toBeUndefined();
    expect(second.sample({ audioLoss: 0.6523, videoLoss: 0.7656 }, 2009))
      .toMatchObject({ action: "show", triggerType: "severe", abnormalSamples: 2 });
    expect(second.sample({ audioLoss: 0.0352, videoLoss: 0, rttMs: 343 }, 4191)).toBeUndefined();
    expect(second.sample({ audioLoss: 0, videoLoss: 0, rttMs: 192 }, 6214))
      .toMatchObject({ action: "hide", warningDurationMs: 4205, normalSamples: 2 });
    expect(second.end(9000)).toBeUndefined();
  });

  it("ignores isolated and expired spikes, counts two different inputs within three samples", () => {
    const q = new NetworkQuality();
    expect(q.sample({ audioLoss: 0.1797 }, 0)).toBeUndefined();
    expect(q.sample({ audioLoss: 0, rttMs: 142 }, 2000)).toBeUndefined();
    expect(q.sample({ rttMs: 500 }, 7000)).toBeUndefined();
    expect(q.sample({ audioLoss: 0, videoLoss: 0.099 }, 9000)).toBeUndefined();
    expect(q.sample({ videoLoss: 0.1 }, 11000)).toMatchObject({ triggerType: "sustained", triggerMetric: "video_loss" });
    expect(q.sample({ rttMs: 349 }, 13000)).toBeUndefined();
    expect(q.sample({ rttMs: 350 }, 15000)).toBeUndefined();
    expect(q.sample({ audioLoss: 0.05 }, 17000)).toBeUndefined();
    expect(q.sample({ audioLoss: 0 }, 19000)).toBeUndefined();
    expect(q.sample({ rttMs: 15 }, 21000)).toMatchObject({ action: "hide" });
  });

  it("allows each severe metric alone, never infers recovery from missing observations", () => {
    for (const metric of [{ rttMs: 1000 }, { videoLoss: 0.2 }, { audioLoss: 0.2 }]) {
      const q = new NetworkQuality();
      expect(q.sample(metric, 0)).toMatchObject({ action: "show", triggerType: "severe" });
      expect(q.sample({ rttMs: 0 }, 2000)).toBeUndefined();
      expect(q.sample({}, 4000)).toBeUndefined();
      expect(q.sample({ rttMs: 10 }, 6000)).toBeUndefined();
      expect(q.sample({ rttMs: 20 }, 8000)).toMatchObject({ networkQuality: "normal" });
    }
  });

  it("ignores malformed data, late results and stale reports for paused senders", () => {
    const q = new NetworkQuality();
    expect(q.sample({ audioLoss: NaN, videoLoss: 3, rttMs: Infinity }, 0)).toBeUndefined();
    expect(q.sample({ audioPackets: 0, audioLoss: 0.9, videoPackets: 10 }, 2000)).toBeUndefined();
    expect(q.sample({ videoPackets: 10, videoLoss: 0.9 }, 4000)).toBeUndefined();
    expect(q.sample({ rttMs: 2000 }, 3000)).toBeUndefined();
    expect(q.sample({ videoPackets: 11, videoLoss: 0.9 }, 6000)).toMatchObject({ action: "show" });
    expect(q.sample({}, 8000)).toBeUndefined();
    expect(q.sample({}, 10000)).toBeUndefined();
    expect(q.sample({}, 14000)).toMatchObject({ action: "hide", networkQuality: "unknown" });
  });
});
