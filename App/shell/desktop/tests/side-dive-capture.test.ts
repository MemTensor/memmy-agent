import { afterEach, describe, expect, it, vi } from "vitest";
import { CaptureContinuity } from "../src/preload/side-dive-capture.js";

function setup() {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: "live", muted: false });
  const audio = Object.assign(new EventTarget(), { state: "running", resume: vi.fn(async () => {}) });
  const notify = vi.fn(), replace = vi.fn();
  const capture = new CaptureContinuity(track as MediaStreamTrack, audio as unknown as AudioContext, notify, replace);
  return { track, audio, notify, replace, capture };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
describe("microphone continuity", () => {
  it("does not turn a brief OS mute into a new voice session", async () => {
    const { track, notify, replace, capture } = setup();
    track.muted = true;
    track.dispatchEvent(new Event("mute"));
    expect(capture.packet()).toBe(false);
    await vi.advanceTimersByTimeAsync(450);
    track.muted = false;
    track.dispatchEvent(new Event("unmute"));
    expect(capture.packet()).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    capture.close();
  });
  it.each(["muted", "suspended", "interrupted"])("waits through %s and clears the warning on live PCM only", async mode => {
    const { track, audio, notify, replace, capture } = setup();
    track.muted = mode === "muted";
    audio.state = track.muted ? "running" : mode;
    audio.dispatchEvent(new Event("statechange"));
    await vi.advanceTimersByTimeAsync(15000);
    expect(replace).not.toHaveBeenCalled();
    expect(notify.mock.calls).toEqual([[track.muted ? "muted" : "suspended"]]);
    if (!track.muted) expect(audio.resume).toHaveBeenCalled();
    expect(capture.packet()).toBe(false);
    track.muted = false;
    audio.state = "running";
    track.dispatchEvent(new Event("unmute"));
    audio.dispatchEvent(new Event("statechange"));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(capture.packet()).toBe(true);
    expect(replace).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith("resumed");
    expect(capture.packet()).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
    capture.close();
  });
  it.each(["ended", "closed", "stalled"])("replaces a dead source (%s) once, ignores late callbacks", async mode => {
    const { track, audio, capture, replace } = setup();
    if (mode === "closed") audio.state = "closed";
    if (mode === "ended") track.dispatchEvent(new Event("ended"));
    await vi.advanceTimersByTimeAsync(4000);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(capture.packet()).toBe(false);
    capture.close();
    track.dispatchEvent(new Event("ended"));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not replace a live device when the renderer catches up after a blocked event loop", async () => {
    const { audio, notify, replace, capture } = setup();
    vi.setSystemTime(Date.now() + 20000);
    audio.dispatchEvent(new Event("statechange"));
    expect(replace).not.toHaveBeenCalled();
    expect(capture.packet()).toBe(true);
    expect(notify.mock.calls).toEqual([["stalled"], ["resumed"]]);
    await vi.advanceTimersByTimeAsync(600);
    expect(replace).not.toHaveBeenCalled();
    capture.close();
  });
  it("clears the waiting state on the first packet but resets backoff only after sustained delivery", async () => {
    const { capture, track, notify } = setup();
    const deliver = async (packets: number) => {
      for (let i = 0; i < packets; i++) {
        await vi.advanceTimersByTimeAsync(40);
        expect(capture.packet()).toBe(true);
      }
    };
    await deliver(100);
    expect(capture.stable).toBe(false);
    track.muted = true;
    track.dispatchEvent(new Event("mute"));
    await vi.advanceTimersByTimeAsync(6000);
    track.muted = false;
    track.dispatchEvent(new Event("unmute"));
    await deliver(1);
    expect(notify.mock.calls).toEqual([["muted"], ["resumed"]]);
    expect(capture.stable).toBe(false);
    await deliver(124);
    expect(capture.stable).toBe(false);
    await deliver(1);
    expect(capture.stable).toBe(true);
    // A delayed event loop must not count the missing interval as live audio.
    vi.setSystemTime(Date.now() + 20000);
    expect(capture.packet()).toBe(true);
    expect(capture.stable).toBe(false);
    capture.close();
  });

  it("stops observing on manual mute even during an interruption", async () => {
    const { track, notify, replace, capture } = setup();
    track.muted = true;
    await vi.advanceTimersByTimeAsync(2000);
    capture.close();
    track.muted = false;
    track.dispatchEvent(new Event("ended"));
    await vi.advanceTimersByTimeAsync(30000);
    expect(capture.packet()).toBe(false);
    expect(notify.mock.calls).toEqual([["muted"]]);
    expect(replace).not.toHaveBeenCalled();
  });
});
