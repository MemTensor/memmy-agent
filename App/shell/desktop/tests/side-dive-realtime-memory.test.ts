import { describe, expect, it, vi } from "vitest";
import { RealtimeMemory, recallQuery } from "../src/main/side-dive/realtime-memory.js";

describe("read-only SideDive recall", () => {
  it("only accepts a bounded nonempty query", () => {
    expect(recallQuery({ query: " 兰亭 " })).toBe("兰亭");
    for (const args of [null, [], {}, { query: "" }, { query: 3 }, { query: "abc", source: "other" },
      { query: "abc\nxyz" }, { query: "a".repeat(257) }]) expect(recallQuery(args)).toBeUndefined();
  });

  it("trusts only a single assigned task source, including resume and clarification", async () => {
    const recall = vi.fn(async (query: string, _signal: AbortSignal, report?: (m: Record<string, number | string>) => void,
      _page?: unknown, _source?: string) => {
      if (query === "青蓝项目") { report?.({ ambiguousProject: 1, filtered_project: 1 }); return []; }
      return ["B47"];
    });
    const memory = new RealtimeMemory({ lifetime: new AbortController().signal, recall }, new AbortController().signal);
    const deliver = vi.fn(async (_result: unknown) => {});
    expect(recallQuery({ query: "test", inputSource: "typed" })).toBeUndefined();
    memory.restore("history", true, [{ id: 1, state: "active", source: "spoken_summary" }]);
    await memory.lookup("青蓝项目", deliver);
    await memory.lookup("青蓝项目", deliver);
    expect(recall).toHaveBeenCalledTimes(1);
    for (const [result] of deliver.mock.calls) {
      expect(result).toMatchObject({ status: "empty", reason: "ambiguous_project", historicalReference: null,
        newEvidenceCount: 0, retryable: false, remainingRelevantCount: 0 });
      expect(JSON.stringify(result)).not.toMatch(/B47|remainingTopics/);
    }
    const query = "青岚项目 北仓分站";
    await memory.lookup(query, deliver, "c", { query, mode: "refine" });
    expect(deliver.mock.calls.at(-1)?.[0]).toMatchObject({ status: "found" });
    memory.task("task_active", 2, undefined, undefined, "typed");
    await memory.lookup("both", deliver);
    memory.task("task_done", 1);
    await memory.lookup("typed", deliver);
    memory.task("task_done", 2);
    await memory.lookup("before assignment", deliver);
    expect(recall.mock.calls.map(c => c[4])).toEqual(["spoken_summary", "spoken_summary", undefined, "typed", undefined]);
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
