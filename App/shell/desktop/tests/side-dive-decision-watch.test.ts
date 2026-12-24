import { afterEach, describe, expect, it, vi } from "vitest";
import { DecisionWatch } from "../src/main/side-dive/decision-watch.js";
import type { Frame } from "../src/main/side-dive/contract.js";
import type { ScreenFeed } from "../src/main/side-dive/watch.js";

const at = (revision: number, jpeg = "AAAA") => ({
  window: 11, pid: 3, generation: 1, rect: [0, 0, 640, 480], jpeg, time: revision,
  revision, capturedAt: revision, captureTime: revision,
} as Frame);
function setup() {
  const abort = vi.fn(), active = vi.fn(() => true);
  const feed = { change: at(1), sample: vi.fn(async (): Promise<Frame | undefined> => feed.change) };
  const watch = new DecisionWatch(at(1), "data:image/jpeg;base64,AAAA", false,
    feed as unknown as ScreenFeed, active, abort);
  return { abort, feed, active, watch };
}
describe("current screen during a model decision", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("ignores other windows, previously seen captures, and identical pixels", async () => {
    const { feed, abort, watch } = setup();
    watch.notice({ ...at(2), window: 12 });
    watch.notice({ ...at(3), generation: 2 });
    watch.notice({ ...at(2), captureTime: 1 });
    await watch.beforePublish();
    expect(feed.sample).not.toHaveBeenCalled();
    feed.change = at(4);
    await watch.beforePublish();
    await watch.beforePublish();
    expect(feed.sample).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    watch.stop();
  });
  it("revokes a read that became stale between its preview and stream end", async () => {
    const { feed, abort, watch } = setup();
    await watch.beforePublish();
    feed.change = at(2, "BBBB");
    await watch.beforePublish();
    await watch.beforePublish();
    expect(abort).toHaveBeenCalledTimes(1);
  });
  it("samples once after a burst and cancels without waiting for inference", async () => {
    vi.useFakeTimers();
    const { feed, abort, watch } = setup();
    for (let i = 2; i < 12; i++) watch.notice(feed.change = at(i, "BBBB"));
    await vi.advanceTimersByTimeAsync(110);
    expect(feed.sample).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
  });
  it("rejects a sample overtaken in flight and inspects the newest capture", async () => {
    const { feed, abort, watch } = setup();
    feed.change = at(2);
    feed.sample.mockImplementationOnce(async () => {
      watch.notice(feed.change = at(3, "BBBB"));
      return at(2);
    });
    await watch.beforePublish();
    expect(feed.sample).toHaveBeenCalledTimes(2);
    expect(abort).toHaveBeenCalledTimes(1);
  });
  it("never releases a read when the changed frame cannot be recovered", async () => {
    const { feed, abort, watch } = setup();
    feed.change = at(2);
    feed.sample.mockResolvedValue(undefined);
    await watch.beforePublish();
    expect(abort).toHaveBeenCalledTimes(1);
  });
  it("cannot abort a new user instruction", async () => {
    const { feed, abort, active, watch } = setup();
    watch.notice(feed.change = at(2, "BBBB"));
    active.mockReturnValue(false);
    await watch.beforePublish();
    watch.stop();
    expect(abort).not.toHaveBeenCalled();
  });
});
