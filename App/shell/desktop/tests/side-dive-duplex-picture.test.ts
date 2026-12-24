import { describe, expect, it, vi } from "vitest";
import { startDuplexPicture } from "../src/main/side-dive/duplex-picture.js";
import { type Frame } from "../src/main/side-dive/contract.js";
import type { ScreenFeed, Target } from "../src/main/side-dive/watch.js";

const front: Target = { app: "fixture.app", name: "Desk", pid: 21 };
const initial: Frame = {
  pid: front.pid, window: 144, generation: 2, revision: 4, captureTime: 1020,
  capturedAt: 8, time: 8.05, rect: [0, 0, 800, 600], jpeg: "/9j/2Q==",
  pictureSize: [800, 600], inputRevision: 0, keysDown: false, buttonsDown: false,
};

function fixture() {
  let frame = initial;
  let held = false;
  const disk = new AbortController();
  const feed = {
    target: front,
    streaming: true as boolean,
    change: { ...frame, invalidated: false },
    active: vi.fn(async () => front),
    sample: vi.fn<ScreenFeed["sample"]>(async () => undefined),
    watch: vi.fn(async () => frame),
    sampleStream: vi.fn(async () => frame),
    probe: vi.fn(async () => ({ pid: front.pid, launch: 12, capture: true, accessibility: true })),
    referenceWindow: vi.fn(async () => ({ ...front, ok: true as const, window: frame.window, launch: 12 })),
    clear: vi.fn(),
  } satisfies ScreenFeed;
  return {
    feed, abort: () => disk.abort(), setBusy: () => { held = true; },
    replace(next: Frame) { frame = next; feed.change = { ...next, invalidated: false }; },
    camera: startDuplexPicture(feed, disk.signal, () => true, () => held),
  };
}

describe("duplex window media", () => {
  it("reads the existing stream during a tool call without replacing the shared capture", async () => {
    const f = fixture();
    f.setBusy();
    const picture = await f.camera.sample();
    expect(picture).toMatchObject({
      image: "data:image/jpeg;base64,/9j/2Q==",
      origin: { app: front.app, pid: front.pid, window: initial.window, launch: 12,
        frame: { generation: 2, revision: 4 } },
    });
    expect(picture?.current()).toBe(true);
    expect(f.feed.watch).not.toHaveBeenCalled();
    expect(f.feed.sample).not.toHaveBeenCalled();
    f.abort();
    expect(picture?.origin.lost.aborted).toBe(true);
    expect(f.feed.clear).not.toHaveBeenCalled();
  });

  it("does not rebind to another window until the tool owner releases the watcher", async () => {
    const f = fixture();
    const first = await f.camera.sample();
    f.feed.referenceWindow.mockResolvedValue({ ...front, ok: true, window: 415, launch: 12 });
    f.setBusy();
    expect(await f.camera.sample()).toBeUndefined();
    expect(first?.origin.lost.aborted).toBe(true);
    expect(f.feed.watch).not.toHaveBeenCalled();
  });

  it("binds the current verified surface when idle and revokes stale media on a capture change", async () => {
    const f = fixture();
    f.feed.streaming = false;
    f.feed.watch.mockImplementation(async () => {
      f.feed.streaming = true;
      return initial;
    });
    const first = await f.camera.sample();
    expect(f.feed.watch).toHaveBeenCalledExactlyOnceWith(front.pid, initial.window);
    f.replace({ ...initial, generation: 3, revision: 1, captureTime: 2040, capturedAt: 9, time: 9.05 });
    expect(first?.current()).toBe(false);
    expect(first?.origin.lost.aborted).toBe(true);
    expect((await f.camera.sample())?.origin.frame).toEqual({ generation: 3, revision: 1 });
  });

  it("discards an in-flight sample invalidated by a round trip to another foreground app", async () => {
    const f = fixture();
    const pending = f.camera.sample();
    f.camera.invalidate();
    expect(await pending).toBeUndefined();
    expect(f.feed.sampleStream).not.toHaveBeenCalled();
    expect((await f.camera.sample())?.current()).toBe(true);
  });

  it("sends a sampled frame across normal repaints until the capture is retired", async () => {
    const f = fixture();
    const first = await f.camera.sample();
    const newest = { ...initial, revision: initial.revision! + 1, captureTime: 2040, capturedAt: 9, time: 9.05 };
    f.replace(newest);
    expect(first?.current()).toBe(true);
    expect(first?.sameSurface()).toBe(true);
    f.replace({ ...newest, retiredCaptureTime: initial.captureTime });
    expect(first?.sameSurface()).toBe(false);
    const second = await f.camera.sample();
    f.feed.target = { ...front, pid: front.pid + 1 };
    expect(second?.sameSurface()).toBe(false);
    expect(second?.origin.lost.aborted).toBe(true);
  });

  it("does not send a sampled frame after later physical input on the same surface", async () => {
    const f = fixture();
    const first = await f.camera.sample();
    f.replace({ ...initial, revision: initial.revision! + 1,
      inputRevision: 1, keyAt: 8.1, inputAt: 8.1 });
    expect(first?.sameSurface()).toBe(true);
    expect(first?.current()).toBe(false);
  });

  it("rejects a delegate if the same window number now belongs to a different process launch", async () => {
    const f = fixture();
    const picture = await f.camera.sample();
    expect(await picture?.verifySurface()).toBe(true);
    f.feed.referenceWindow.mockResolvedValue({ ...front, ok: true, window: initial.window, launch: 13 });
    expect(await picture?.verifySurface()).toBe(false);
    expect(picture?.origin.lost.aborted).toBe(true);
  });
});
