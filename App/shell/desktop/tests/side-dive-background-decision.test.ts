import { describe, expect, it } from "vitest";
import { type Frame } from "../src/main/side-dive/contract.js";
import { LiveObservation } from "../src/main/side-dive/live-observation.js";

const source = { app: "来源", name: "来源", pid: 31, window: 41 };
const receiver = { app: "表单", name: "表单", pid: 32, window: 42 };
const picture = "data:image/jpeg;base64,QQ==";
const rect: Frame["rect"] = [0, 0, 620, 380];
const frame = (window: typeof source, time: number): Frame => ({
  pid: window.pid, window: window.window, rect, generation: window.pid, revision: 1, time,
  capturedAt: time - .01, captureTime: Math.round(time * 1000), pictureSize: [620,380],
  buttonsDown: false, keysDown: false, inputRevision: 0,
});

describe("background decisions with a separately authorized observation", () => {

  it("does not authorize a general-purpose stream or a post-input recording in another app", () => {
    const f = frame(receiver, 100);
    const video = new LiveObservation({ target: source, streaming: true, async watch() { return f; },
      async sample() { return f; }, async active() { return source; }, clear() {} });
    expect(video.start(f, picture)).toBe(false);
    expect(video.observeOnly(f)).toBeUndefined();
    expect(video.recent()).toEqual([]);
    video.cancel();
  });
});
