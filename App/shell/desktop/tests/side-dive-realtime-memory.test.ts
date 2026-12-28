import { describe, expect, it, vi } from "vitest";
import { RealtimeMemory, recallQuery } from "../src/main/side-dive/realtime-memory.js";

describe("read-only SideDive recall", () => {
  it("only accepts a bounded nonempty query", () => {
    expect(recallQuery({ query: " 兰亭 " })).toBe("兰亭");
    for (const args of [null, [], {}, { query: "" }, { query: 3 }, { query: "abc", source: "other" },
      { query: "abc\nxyz" }, { query: "a".repeat(257) }]) expect(recallQuery(args)).toBeUndefined();
  });

  it.each(["correction", "deletion", "disconnect"])("never leaks a stale reference after %s", async reason => {
    const peer = new AbortController(), owner = new AbortController();
    let release!: (value: string[]) => void;
    const deliver = vi.fn(async () => {});
    const lookup = new RealtimeMemory({ lifetime: owner.signal, recall: () => new Promise(resolve => { release = resolve; }) }, peer.signal);
    const pending = lookup.lookup("project", deliver);
    if (reason === "correction") lookup.reset();
    if (reason === "deletion") owner.abort();
    if (reason === "disconnect") peer.abort();
    release(["old"]);
    await pending;
    if (reason === "disconnect") expect(deliver).not.toHaveBeenCalled();
    else expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ historicalReference: null, retryable: false }));
  });

  it("returns empty on a timeout or error and lets the user ask again", async () => {
    const recall = vi.fn().mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(["new"]);
    const deliver = vi.fn(async (_value: { historicalReference: { content: string }[] | null }) => {});
    const lookup = new RealtimeMemory({ lifetime: new AbortController().signal, recall }, new AbortController().signal);
    for (let i = 0; i < 3; ++i) await lookup.lookup("project", deliver);
    expect(deliver.mock.calls.map(([v]) => v.historicalReference)).toEqual([null, null, [{ content: "new" }]]);
  });
});
