import { describe, expect, it, vi } from "vitest";
import type { Frame } from "../src/main/side-dive/contract.js";
import { sampleMotion } from "../src/main/side-dive/temporal.js";

const clock = vi.hoisted(() => ({ now: 0, delays: [] as number[] }));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number, _value: undefined, { signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
    clock.delays.push(ms);
    clock.now += ms;
  },
}));

const picture = (ms: number): Frame => ({
  window: 101, pid: 10, generation: 1, rect: [0, 0, 640, 480], revision: ms,
  time: ms / 1000, capturedAt: ms / 1000, captureTime: 40000 + ms, jpeg: "YWJj", pictureSize: [640, 480],
});

describe("visual observation deadline", () => {
  it.each([130, 630])("counts %d ms spent acquiring the middle picture as observation time", async work => {
    clock.now = 0;
    clock.delays = [];
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock.now);
    try {
      const start = { ...picture(1000), time: 1.05 };
      const sample = vi.fn(async () => {
        clock.now += work;
        return picture(1050 + clock.now);
      });
      const images = await sampleMotion({ sample }, start, 0, new AbortController().signal,
        1000, "data:image/jpeg;base64,YWJj");
      expect(images).toHaveLength(2);
      expect(sample).toHaveBeenCalledTimes(1);
      expect(clock.now).toBe(Math.max(950, 450 + work));
      expect(clock.delays).toEqual(work > 500 ? [450] : [450, 500 - work]);
    } finally {
      now.mockRestore();
    }
  });
});
