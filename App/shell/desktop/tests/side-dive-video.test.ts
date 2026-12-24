import { describe, expect, it, vi } from "vitest";
import { VideoTrack, PictureReader } from "../src/main/side-dive/video.js";
import { type Frame } from "../src/main/side-dive/contract.js";

function frame(changes: Partial<Frame> = {}): Frame {
  return {
    pid: 41, window: 93, generation: 8, capturedAt: 20, time: 20.012, captureTime: 7000, revision: 2,
    rect: [-300, 40, 256, 200], pictureSize: [384, 300], inputRevision: 0, ...changes,
  };
}

const pixels = Buffer.from([0xff, 0xd8, 0x00, 0x0a, 0xff, 0xd9]);
const jpeg = pixels.toString("base64");
function packet(f = frame(), image = pixels) {
  const header = Buffer.from(JSON.stringify(f));
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(header.length, 0);
  lengths.writeUInt32BE(image.length, 4);
  return Buffer.concat([lengths, header, image]);
}
const parse = (payload: unknown) => payload as Frame;

describe("private picture channel", () => {
  it("waits through a late older frame from the other pipe without restarting its budget", async () => {
    vi.useFakeTimers();
    try {
      const track = new VideoTrack();
      track.bind(frame());
      const target = frame({ captureTime: 7040, capturedAt: 20.04, time: 20.05, revision: 3 });
      const waiting = track.sample(target, 20.015);
      const tooLate = track.sample({ ...target, captureTime: 7090, capturedAt: 20.09, time: 20.1 });
      await vi.advanceTimersByTimeAsync(5);
      track.receive({ frame: frame({ captureTime: 7020, capturedAt: 20.02, time: 20.03 }), jpeg: pixels });
      await vi.advanceTimersByTimeAsync(6);
      track.receive({ frame: target, jpeg: pixels });
      expect(await waiting).toEqual({ ...target, jpeg });
      await vi.advanceTimersByTimeAsync(23);
      expect(vi.getTimerCount()).toBe(0);
      expect(await tooLate).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it("invalidates an outstanding wait across an immediate rebind to the same window", async () => {
    const track = new VideoTrack();
    track.bind(frame());
    const waiting = track.sample(frame());
    track.bind();
    track.bind(frame());
    track.receive({ frame: frame(), jpeg: pixels });
    expect(await waiting).toBeUndefined();
    expect(await track.sample(frame())).toEqual({ ...frame(), jpeg });
  });
  it("reassembles every split including inside a JPEG and accepts multiple frames per read", () => {
    const input = packet();
    for (let split = 0; split <= input.length; split++) {
      const collect = vi.fn();
      const reader = new PictureReader(parse, collect);
      expect(reader.push(input.subarray(0, split))).toBe(true);
      expect(reader.push(Buffer.concat([input.subarray(split), input]))).toBe(true);
      expect(collect).toHaveBeenCalledTimes(2);
      expect(collect).toHaveBeenLastCalledWith({frame: frame(), jpeg: pixels});
    }
  });
  it("bounds both lengths before allocation and stops on broken framing", () => {
    const oversized = Buffer.alloc(8, 255);
    for (const data of [oversized, Buffer.alloc(8), packet(frame(),Buffer.from("bad!")),
      packet(frame({captureTime: undefined})), packet(frame({retiredCaptureTime:7000})),
      packet(frame({pictureSize: undefined})), packet(frame({capturedAt:22})),
      packet(frame({jpeg: "AQ=="}))]) {
      const collect=vi.fn();
      const reader = new PictureReader(parse, collect);
      expect(reader.push(data)).toBe(false);
      expect(reader.push(packet())).toBe(false);
      expect(collect).not.toHaveBeenCalled();
    }
  });
  it("keeps exactly the newest capture for the approved app, even with reordered arrival", async () => {
    const track = new VideoTrack();
    const fresh = frame({captureTime: 7034, capturedAt:20.034, time:20.039, revision: 3});
    track.bind(frame());
    track.receive({frame: fresh, jpeg:pixels});
    for(const stale of [
      frame(), frame({...fresh, pid: 4}), frame({...fresh, window:94}),
      frame({...fresh, generation:9}), frame({...fresh, rect:[0,0,20,20]}),
      frame({...fresh,captureTime:7050, capturedAt:20.05,revision:1}),
    ]) track.receive({frame:stale, jpeg:Buffer.from("old")});
    expect(await track.sample(frame())).toEqual({...fresh,jpeg});
    const same = {...fresh,time:21,inputRevision:10};
    expect(await track.sample(same)).toEqual({...same,jpeg});
    expect(await track.sample({...same, generation:9})).toBeUndefined();
    expect(await track.sample({...same, captureTime:7033})).toBeUndefined();
    expect(await track.sample({...same, retiredCaptureTime:7034})).toBeUndefined();
    expect(await track.sample(same,20.034)).toBeUndefined();
  });
  it("waits only for an encoder in flight and never relabels an old buffer after a user input", async () => {
    vi.useFakeTimers();
    try {
      const track = new VideoTrack();
      track.bind(frame());
      track.receive({frame: frame(), jpeg:pixels});
      const receive = track.sample(frame(), 20);
      const next = frame({capturedAt:20.013, time:20.02, captureTime:7013, inputRevision:1});
      track.receive({frame:next, jpeg:pixels});
      expect(await receive).toEqual({...next,jpeg});
      const blocked = track.sample(frame({inputRevision:2}));
      await vi.advanceTimersByTimeAsync(34);
      expect(await blocked).toBeUndefined();
      const pending=track.sample(next,20.014);
      track.bind();
      expect(await pending).toBeUndefined();
      expect(track.active).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("has no backlog after a switch, retirement, lock or disconnect", async () => {
    const track = new VideoTrack();
    const first=frame({time:40});
    track.bind(first);
    track.receive({frame:first,jpeg:pixels});
    expect((await track.sample(first))?.jpeg).toBe(jpeg);
    const other=frame({window:94, generation:9, time:40});
    track.bind(other);
    track.receive({frame:first, jpeg:pixels});
    expect(await track.sample(first)).toBeUndefined();
    expect(await track.sample(other)).toBeUndefined();
    track.bind();
    track.bind(first);
    expect(await track.sample(first)).toBeUndefined();
  });
});
