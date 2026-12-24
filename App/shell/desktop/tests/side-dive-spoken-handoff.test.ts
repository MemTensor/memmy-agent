import { afterEach, describe, expect, it, vi } from "vitest";
import type { Frame } from "../src/main/side-dive/contract.js";
import { SpeechFrames } from "../src/main/side-dive/speech-frames.js";

const target = { app: "fixture.app", pid: 21, name: "Desk" };
afterEach(() => vi.useRealTimers());

describe("microphone and camera ownership", () => {
  it("keeps PCM live while a previous camera owner drains and drops both streams on revocation", async () => {
    vi.useFakeTimers();
    let canWatch = false, approved = true;
    const frame: Frame = {
      pid: target.pid, window: 144, rect: [20, 30, 640, 400], time: 10, capturedAt: 9.99,
      generation: 1, revision: 2, captureTime: 1200, inputRevision: 0, keysDown: false, buttonsDown: false,
      pictureSize: [640, 400], jpeg: "YQ==",
    };
    const sample = vi.fn(async (withImage?: boolean) => ({ ...frame, jpeg: withImage ? frame.jpeg : undefined }));
    const input = { push: vi.fn(), discard: vi.fn(), frame: vi.fn(), seal: vi.fn(() => "speech") };
    const camera = new SpeechFrames({
      target, streaming: true, change: frame, sample, async watch() { return frame; },
      async active() { return target; }, clear() {},
      async referenceWindow() { return { ...target, ok: true, window: frame.window, launch: 12 }; },
      async probe() { return { pid: target.pid, launch: 12, capture: approved, accessibility: true }; },
    }, target, input, () => true, () => canWatch);
    camera.refresh();
    camera.push(Buffer.alloc(1280, 10));
    await vi.advanceTimersByTimeAsync(0);
    expect(input.push).toHaveBeenCalledOnce();
    expect(sample).not.toHaveBeenCalled();
    expect(input.frame).not.toHaveBeenCalled();
    canWatch = true;
    camera.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.frame).toHaveBeenCalledWith("data:image/jpeg;base64,YQ==", expect.any(Function));
    approved = false;
    camera.checkSurface();
    await vi.advanceTimersByTimeAsync(0);
    camera.resume();
    camera.push(Buffer.alloc(1280, 20));
    expect(camera.seal()).toBeUndefined();
    expect(input.discard).toHaveBeenCalledOnce();
    expect(input.push).toHaveBeenCalledOnce();
    expect(input.frame).toHaveBeenCalledOnce();
  });
});
