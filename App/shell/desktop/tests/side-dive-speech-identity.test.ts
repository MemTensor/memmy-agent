import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpeechFrames } from "../src/main/side-dive/speech-frames.js";
import type { FrameNotice } from "../src/main/side-dive/watch.js";

const target = { app: "fixture.app", pid: 21, name: "Desk" };
const pin = { ...target, ok: true as const, window: 144, launch: 12 };
const notice: FrameNotice = {
  pid: target.pid, window: 144, generation: 2, revision: 4, captureTime: 1020, capturedAt: 8,
};
const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function cameraAtOnset(options: {
  priorOwner?: boolean; detached?: boolean; noFrame?: boolean; frame?: Partial<FrameNotice>;
} = {}) {
  let reply!: (t: typeof pin | undefined) => void, approve!: (allowed: boolean) => void;
  const first = new Promise<typeof pin | undefined>(resolve => { reply = resolve; });
  const permission = new Promise<boolean>(resolve => { approve = resolve; });
  const sample = vi.fn(async () => undefined);
  const input = { push() {}, frame: vi.fn(), seal: () => "speech", discard: vi.fn(), bindSurface: vi.fn() };
  const camera = new SpeechFrames({
    target, streaming: !options.detached, sample, clear() {},
    change: options.noFrame ? undefined : { ...notice, ...options.frame },
    async watch() { return; }, async active() { return target; },
    referenceWindow: () => first,
    probe: async () => ({ pid: pin.pid, launch: pin.launch, capture: await permission, accessibility: true }),
  }, target, input, () => true, () => true,
    undefined, undefined, undefined, undefined, !options.priorOwner);
  camera.refresh();
  return { camera, reply, approve, sample, input };
}

describe("veto-only identity during the first permission and foreground checks", () => {
  it("does not fix a pending capture when prewarming a reader", async () => {
    const h = cameraAtOnset({ frame: { window: 777 } });
    expect(h.camera.windowAtOnset(true)).toBeUndefined();
    // The capture can belong to a different window of the same process.
    // Until the final, a speculative check must not consume that fallback.
    h.reply(pin);
    await tick();
    const preview = h.camera.windowAtOnset(true)!;
    const final = h.camera.windowAtOnset()!;
    expect(preview.window).toBe(pin.window);
    expect(final.window).toBe(pin.window);
    expect(final.launch).toBe(pin.launch);
    expect(final.frame).toBeUndefined();
    expect(final.lost).toBe(preview.lost);
    expect(final.lost.aborted).toBe(false);
    expect(h.input.bindSurface).not.toHaveBeenCalled();
    expect(h.sample).not.toHaveBeenCalled();
    h.camera.cancel();
  });

  it("still constrains the final when the native probe outlives every prewarm check", async () => {
    const h = cameraAtOnset();
    expect(h.camera.windowAtOnset(true)).toBeUndefined();
    expect(h.camera.windowAtOnset(true)).toBeUndefined();
    const final = h.camera.windowAtOnset()!;
    expect(final.window).toBe(notice.window);
    expect(final.launch).toBeUndefined();
    expect(final.lost.aborted).toBe(false);
    h.reply({ ...pin, window: pin.window + 1 });
    await tick();
    expect(final.lost.aborted).toBe(true);
    expect(h.input.bindSurface).not.toHaveBeenCalled();
    expect(h.sample).not.toHaveBeenCalled();
    h.camera.cancel();
  });

  it("retains the native onset before a denied capture permission without binding or sampling", async () => {
    const h = cameraAtOnset({ frame: { window: 777 } });
    h.reply(pin);
    await tick();
    expect(h.camera.windowAtOnset()).toMatchObject({ window: pin.window, launch: pin.launch });
    expect(h.camera.windowAtOnset()?.frame).toBeUndefined();
    expect(h.sample).not.toHaveBeenCalled();
    expect(h.input.bindSurface).not.toHaveBeenCalled();
    h.approve(false);
    await tick();
    expect(h.input.discard).toHaveBeenCalledOnce();
    expect(h.input.bindSurface).not.toHaveBeenCalled();
    expect(h.input.frame).not.toHaveBeenCalled();
    expect(h.sample).not.toHaveBeenCalled();
    expect(h.camera.windowAtOnset()?.window).toBe(pin.window);
  });

  it.each([false, true])("keeps one signal per utterance across a late native response (changed=%s)", async changed => {
    const h = cameraAtOnset();
    const origin = h.camera.windowAtOnset()!;
    expect(origin).toMatchObject({ window: pin.window, app: target.app, pid: target.pid });
    expect(origin.launch).toBeUndefined();
    expect(origin.lost.aborted).toBe(false);
    expect(h.camera.windowAtOnset()?.lost).toBe(origin.lost);
    const next = cameraAtOnset();
    expect(next.camera.windowAtOnset()?.lost).not.toBe(origin.lost);
    h.camera.cancel();
    h.reply(changed ? { ...pin, window: 145 } : pin);
    h.approve(true);
    await tick();
    expect(origin.window).toBe(pin.window);
    expect(origin.lost.aborted).toBe(changed);
    expect(origin.launch).toBe(pin.launch);
    expect(h.camera.windowAtOnset()?.lost).toBe(origin.lost);
    expect(next.camera.windowAtOnset()?.lost.aborted).toBe(false);
    expect(h.input.bindSurface).not.toHaveBeenCalled();
    expect(h.sample).not.toHaveBeenCalled();
    next.camera.cancel();
  });

  it.each([
    { priorOwner: true }, { noFrame: true }, { detached: true },
    { frame: { invalidated: true } }, { frame: { pid: target.pid + 1 } },
    { frame: { generation: undefined } }, { frame: { revision: undefined } },
    { frame: { captureTime: undefined } }, { frame: { capturedAt: undefined } },
    { frame: { retiredCaptureTime: notice.captureTime } },
  ])("does not infer the top from an unrelated or incomplete capture %j", async options => {
    const h = cameraAtOnset(options);
    expect(h.camera.windowAtOnset()).toBeUndefined();
    h.reply(pin);
    await tick();
    expect(h.camera.windowAtOnset()).toMatchObject({ window: pin.window, launch: pin.launch });
    expect(h.sample).not.toHaveBeenCalled();
    expect(h.input.bindSurface).not.toHaveBeenCalled();
    h.camera.cancel();
  });
});
