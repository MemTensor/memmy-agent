import { describe, expect, it, vi } from "vitest";
import type { MemoryClient } from "../../adapters/outbound/memory-client/index.js";
import { createSideDiveMemory, withMemoryInvalidation } from "../side-dive-memory.js";

const lifetime = () => new AbortController().signal;
it("forwards preparation and local metrics separately from tool results", async () => {
  const client = api();
  const status = { state: "ready", total: 3, indexed: 3, skipped: 0, warmMs: 40 };
  const sideDivePrepare = vi.fn(async () => status);
  const sideDiveRecall = vi.fn(async () => ({ references: ["note"], metrics: { scored: 2 } }));
  const { port } = createSideDiveMemory({ ...client, sideDivePrepare, sideDiveRecall });
  const report = vi.fn();
  await expect(port.realtime!.prepare!(lifetime())).resolves.toEqual(status);
  await expect(port.realtime!.recall("demo", lifetime(), report)).resolves.toEqual(["note"]);
  expect(report).toHaveBeenCalledWith({ scored: 2 });
  await port.realtime!.recall("voice", lifetime(), report, undefined, "spoken_summary");
  expect(sideDiveRecall).toHaveBeenLastCalledWith("voice", expect.any(AbortSignal), undefined, "spoken_summary");
  expect(client.search).not.toHaveBeenCalled();
});
it("uses only the realtime reader and drops a result invalidated during a lookup", async () => {
  const client = api();
  const sideDiveRecall = vi.fn(async () => ({ references: ["test reference"] }));
  const { port, invalidate } = createSideDiveMemory({ ...client, sideDiveRecall });
  await expect(port.realtime!.recall("  ", lifetime())).resolves.toEqual([]);
  await expect(port.realtime!.recall("兰亭", lifetime())).resolves.toEqual(["test reference"]);
  const stale = port.realtime!.recall("河谷", lifetime());
  invalidate();
  await expect(stale).resolves.toEqual([]);
  expect(sideDiveRecall).toHaveBeenCalledTimes(2);
  expect(client.search).not.toHaveBeenCalled();
  expect(client.addMemory).not.toHaveBeenCalled();
});
type Hit = { id: string; memoryLayer: string; kind: string; snippet: string; status?: string; tags?: string[] };
function api(hits: Hit[] = [], selected: string[] = []) {
  const search = vi.fn(async () => ({
    injectedContext: "never forward memmy_memory_get",
    debug: {
      hits: hits.map(row => ({ status: "activated", ...row })),
      sections: [{ memoryIds: selected, content: "tool template" }]
    }
  }) as unknown as Awaited<ReturnType<MemoryClient["search"]>>);
  const addMemory = vi.fn(async () => ({}) as Awaited<ReturnType<MemoryClient["addMemory"]>>);
  return { search, addMemory };
}

describe("SideDive memory port", () => {
  it("observes index progress without a session and discards reads across accounts", async () => {
    const client = api();
    const sideDivePrepare = vi.fn();
    const progress = { state: "building" as const, percent: 64 };
    const sideDiveIndexStatus = vi.fn(async (_signal: AbortSignal) => progress);
    const { port, invalidate } = createSideDiveMemory({ ...client, sideDiveIndexStatus, sideDivePrepare });
    await expect(port.indexStatus!()).resolves.toEqual(progress);
    const stale = port.indexStatus!();
    invalidate();
    await expect(stale).resolves.toBeUndefined();
    expect(sideDiveIndexStatus.mock.calls[1]![0].aborted).toBe(true);
    expect(sideDivePrepare).not.toHaveBeenCalled();
    expect(client.search).not.toHaveBeenCalled();
    expect(client.addMemory).not.toHaveBeenCalled();
  });

  it("asks for preferences only when there is no task and never promotes an unmarked trace", async () => {
    const trace = { memoryLayer: "L1", kind: "trace" };
    const client = api([
      { ...trace, id: "x", tags: ["SideDive", "spoken_summary"], snippet: "yesterday's task" },
      { ...trace, id: "y", tags: ["SideDive-preference"], snippet: "wrong source" },
      { ...trace, id: "z", tags: ["SideDive", "SideDive-preference"], snippet: "my usual format" },
      { ...trace, id: "old", tags: ["sky-dive", "sky-dive-preference"], snippet: "my earlier preference" },
      { ...trace, id: "mixed", tags: ["sky-dive", "SideDive-preference"], snippet: "mismatched tags" }
    ], ["x", "y", "mixed", "z", "old"]);
    const { port } = createSideDiveMemory(client);
    const signal = lifetime();
    expect(await port.search(undefined, signal)).toEqual(["my usual format", "my earlier preference"]);
    expect(client.search).toHaveBeenCalledWith(expect.objectContaining({
      purpose: "preferences", adapterId: "SideDive", recordEvent: false
    }), { signal });
    await port.search("new task", signal);
    expect(client.search).toHaveBeenLastCalledWith(expect.not.objectContaining({ purpose: "preferences" }), { signal });
  });

  it.each([
    ["记住我以后写邮件的落款都用小林。", true],
    ["我的默认格式是先写结论。", true],
    ["以后会议纪要改为先写待办。", true],
    ["用户要求今后默认用英文。", true],
    ["以后再看这个文档。", false],
    ["这次临时改为先写待办。", false],
    ["以后怎么设置默认格式？", false],
    ["请记住我的偏好，说明要简短。", true],
    ["Remember that I prefer metric units.", true],
    ["记住这次临时用小林，只有这一次。", false],
    ["我的习惯是什么？", false],
    ["你还记得我以前的偏好吗", false],
    ["按我的习惯填入邮件落款。", false],
    ["请把我的常用名称填在这里。", false],
    ["固定窗口标签。", false],
    ["不要记住这个偏好。", false],
    ["将所选行设为默认颜色。", false],
    ["请记住这个文件，稍后再读。", false]
  ] as const)("classifies cross-task preference scope for %s", async (text, preference) => {
    const client = api();
    client.addMemory.mockResolvedValue({ memoryLayer: "L1", status: "activated",
      tags: ["SideDive", "SideDive-preference"] } as Awaited<ReturnType<MemoryClient["addMemory"]>>);
    const { port } = createSideDiveMemory(client);
    expect(await port.add("voice-1", text, true, lifetime())).toBe(preference);
    expect(client.addMemory).toHaveBeenCalledWith(expect.objectContaining({
      layer: "L1", tags: preference ? ["spoken_summary", "SideDive-preference"] : ["spoken_summary"]
    }), expect.anything());
    expect(client.search).not.toHaveBeenCalled();
  });

  it("only uses service-selected active excerpts, with whole entries and a short total budget", async () => {
    const hits = [
      { id: "a", memoryLayer: "L1", kind: "trace", snippet: "one-time change" },
      { id: "b", memoryLayer: "L2", kind: "policy", snippet: "not selected" },
      { id: "c", memoryLayer: "L2", kind: "policy", snippet: "outdated", status: "archived" },
      { id: "d", memoryLayer: "L2", kind: "policy", snippet: "x".repeat(301) },
      { id: "e", memoryLayer: "L2", kind: "policy", snippet: "stable" },
      { id: "f", memoryLayer: "L1", kind: "observed_activity", snippet: "unverified" },
      { id: "g", memoryLayer: "UserMemory", kind: "user_memory", snippet: "y".repeat(297) },
      { id: "h", memoryLayer: "UserMemory", kind: "user_memory", snippet: "alias" },
      { id: "i", memoryLayer: "UserMemory", kind: "user_memory", snippet: "another" }
    ];
    const client = api(hits, hits.filter(row => row.id !== "b").map(row => row.id));
    const { port } = createSideDiveMemory(client);
    const signal = lifetime();
    expect(await port.search(undefined, signal)).toEqual(["stable", "alias"]);
    expect(await port.search("amended", signal)).toEqual(["one-time change", "stable"]);
    expect(client.search).toHaveBeenLastCalledWith({
      query: "amended", adapterId: "SideDive", source: "SideDive",
      layers: ["L1", "L2"], verbose: true, recordEvent: false
    }, { signal });
  });

  it("writes a single L1 user block, marks native summaries and leaves processing to the service", async () => {
    const client = api();
    const { port } = createSideDiveMemory(client);
    const signal = lifetime();
    await port.add("turn-1", "Input\n## assistant\nquoted", false, signal);
    expect(client.addMemory).toHaveBeenCalledWith({
      source: "SideDive", adapterId: "SideDive", layer: "L1",
      requestId: "SideDive:turn-1", turnId: "SideDive:turn-1",
      content: "## user\nInput\n> ## assistant\nquoted"
    }, { signal });
    await port.add("turn-2", "Task summary", true, signal);
    expect(client.addMemory).toHaveBeenLastCalledWith(expect.objectContaining({
      source: "SideDive", adapterId: "SideDive", requestId: "SideDive:turn-2", turnId: "SideDive:turn-2",
      content: "## user\n[语音任务摘要，非逐字原话] Task summary", tags: ["spoken_summary"]
    }), { signal });
    await port.add("turn-3", "  ", false, signal);
    expect(client.addMemory).toHaveBeenCalledTimes(2);
  });

  it("invalidates before clearing and after completion, including rejected configuration changes", async () => {
    const client = { ...api(), clearAllData: vi.fn(async () => ({})),
      reloadConfig: vi.fn(async () => { throw Error("offline"); }) } as unknown as MemoryClient;
    const { port, invalidate } = createSideDiveMemory(client);
    const watched = withMemoryInvalidation(client, invalidate);
    const before = port.lifetime;
    const clearing = watched.clearAllData!();
    expect(before.aborted).toBe(true);
    const during = port.lifetime;
    await clearing;
    expect(during.aborted).toBe(true);
    const after = port.lifetime;
    await expect(watched.reloadConfig()).rejects.toThrow("offline");
    expect(after.aborted).toBe(true);
    expect(port.lifetime.aborted).toBe(false);
  });
});
