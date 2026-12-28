import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { SideDiveMemory, type MemoryPort } from "../src/main/side-dive/memory.js";
import { NativeContext } from "../src/main/side-dive/native-context.js";

function scope() {
  let generation = new AbortController();
  const search = vi.fn<MemoryPort["search"]>(async () => ["preference"]);
  const add = vi.fn<MemoryPort["add"]>(async () => {});
  const memory = new SideDiveMemory({ search, add, get lifetime() { return generation.signal; } });
  return { memory, search, add, clear() { generation.abort(); generation = new AbortController(); } };
}

describe("SideDive background memory", () => {
  it("restores the interrupted initial preferences after a cold first task without a second lookup", async () => {
    const { search, memory } = scope();
    const interrupted = Promise.withResolvers<string[]>();
    search.mockImplementationOnce(() => interrupted.promise)
      .mockResolvedValueOnce(["older hit"]).mockResolvedValueOnce(["[较新] correct"]);
    memory.preload();
    await tick();
    const read = memory.lookup("current", new AbortController().signal)!;
    expect(search.mock.calls[0][1].aborted).toBe(true);
    expect(read()).toBeUndefined();
    interrupted.resolve(["stale"]);
    await tick();
    await tick();
    await tick();
    expect(search.mock.calls.map(([q]) => q)).toEqual([undefined, "current", undefined]);
    expect(read()).toContain("[较新] correct");
    expect(read()).toContain("older hit");
    expect(read()).not.toContain("stale");
    memory.dispose();
  });

  it("drops an interrupted cold preload across a memory identity change", async () => {
    const { search, memory, clear } = scope();
    memory.preload();
    const read = memory.lookup("current", new AbortController().signal)!;
    clear();
    await tick();
    await tick();
    expect(search).not.toHaveBeenCalled();
    expect(read()).toBeUndefined();
    expect(memory.readyPreferences()).toBeUndefined();
    memory.dispose();
  });

  it("refreshes an acknowledged preference in the open panel using only a new Search result", async () => {
    const { search, add, memory } = scope();
    search.mockResolvedValueOnce([]).mockResolvedValueOnce(["read by service"]);
    memory.preload();
    await tick();
    memory.complete("before", "ordinary task", true);
    await tick();
    memory.preload();
    await tick();
    expect(search).toHaveBeenCalledOnce();
    add.mockResolvedValueOnce(true);
    memory.complete("after", "words never echoed", true);
    await tick();
    expect(memory.readyPreferences()).toBeUndefined();
    expect(search).toHaveBeenCalledOnce();
    await tick();
    expect(search).toHaveBeenCalledTimes(2);
    expect(memory.readyPreferences()).toContain("read by service");
    expect(memory.readyPreferences()).not.toContain("words never echoed");
    memory.dispose();
  });

  it.each([false, true])("retires a task hit predating a confirmed change (late=%s)", async late => {
    const { memory, add, search } = scope();
    let finish!: (rows: string[]) => void;
    search.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(["new default"]);
    const owner = new AbortController();
    const read = memory.lookup("next request", owner.signal)!;
    await tick();
    if (!late) {
      finish(["old default"]);
      await tick();
      expect(read()).toContain("old default");
    }
    add.mockResolvedValueOnce(true);
    memory.complete("earlier", "unverified write body");
    await tick();
    expect(read()).toBeUndefined();
    if (late) {
      expect(search.mock.calls[0][1].aborted).toBe(true);
      finish(["old default"]);
      await tick();
    }
    await tick();
    expect(read()).toContain("new default");
    expect(read()).not.toContain("old default");
    expect(read()).not.toContain("unverified");
    expect(search.mock.calls.map(([q]) => q)).toEqual(["next request", undefined]);
    owner.abort();
    expect(read()).toBeUndefined();
    memory.dispose();
  });

  it("lets a foreground task preempt the refresh and retries only the interrupted preference read", async () => {
    const { memory, search, add } = scope();
    let finish!: (rows: string[]) => void;
    search.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(["task hit"]).mockResolvedValueOnce(["approved"]);
    add.mockResolvedValueOnce(true);
    memory.complete("previous", "change");
    await tick();
    await tick();
    const read = memory.lookup("confirmed", new AbortController().signal)!;
    expect(search.mock.calls[0][1].aborted).toBe(true);
    finish(["stale"]);
    await tick();
    await tick();
    await tick();
    expect(read()).toContain("task hit");
    expect(memory.readyPreferences()).toContain("approved");
    expect(search.mock.calls.map(([q]) => q)).toEqual([undefined, "confirmed", undefined]);
    memory.dispose();
  });

  it("does not retry a failed refresh or carry one across a reset", async () => {
    const { memory, search, add, clear } = scope();
    add.mockResolvedValue(true);
    search.mockRejectedValueOnce(Error("offline"));
    memory.complete("a", "first");
    await tick();
    await tick();
    await tick();
    expect(search).toHaveBeenCalledOnce();
    memory.complete("b", "second");
    await tick();
    clear();
    await tick();
    await tick();
    expect(search).toHaveBeenCalledOnce();
    expect(memory.readyPreferences()).toBeUndefined();
    memory.dispose();
  });

  it("drops in-flight older preferences and ignores late acknowledgements after identity change", async () => {
    const { memory, add, search, clear } = scope();
    let stale!: (rows: string[]) => void;
    search.mockImplementationOnce(() => new Promise(resolve => { stale = resolve; }));
    memory.preload();
    await tick();
    add.mockResolvedValueOnce(true);
    memory.complete("voice", "change preference");
    await tick();
    stale(["old"]);
    await tick();
    expect(memory.readyPreferences()).toBeUndefined();
    let finish!: (changed: boolean) => void;
    add.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    memory.complete("last", "change again");
    await tick();
    clear();
    memory.preload();
    await tick();
    finish(true);
    await tick();
    expect(memory.readyPreferences()).toContain("preference");
    memory.dispose();
  });

  it("keeps ready preferences separate from same-task search results", async () => {
    const { memory, search } = scope();
    memory.preload();
    await tick();
    search.mockResolvedValueOnce(["previous report"]);
    const owner = new AbortController();
    const snapshot = memory.lookup("use my usual report", owner.signal)!;
    expect(snapshot()).toContain("preference");
    await tick();
    expect(snapshot()).toContain("previous report");
    owner.abort();
    expect(snapshot()).toBeUndefined();
    expect(memory.readyPreferences()).not.toContain("previous report");
    memory.dispose();
  });

  it("keeps the service chronology when a later relevance search ranks an older result first", async () => {
    const { memory, search, clear } = scope();
    search.mockResolvedValueOnce(["[较新] second", "[较早] first"])
      .mockResolvedValueOnce(["first", "unrelated detail"]);
    memory.preload();
    await tick();
    const read = memory.lookup("continue", new AbortController().signal)!;
    const before = read();
    await tick();
    expect(JSON.parse(read()!.split("\n").at(-1)!)).toEqual({
      preferences: ["[较新] second", "[较早] first"], related: ["first", "unrelated detail"],
    });
    expect(memory.readyPreferences()).toBe(before);
    clear();
    expect(read()).toBeUndefined();
    expect(memory.readyPreferences()).toBeUndefined();
    memory.dispose();
  });

  it("does not duplicate identical hits or reuse expired preferences with a live task", async () => {
    const { memory, search } = scope();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      search.mockResolvedValueOnce(["shared", "expires"]).mockResolvedValueOnce(["shared", "task"]);
      memory.preload();
      await tick();
      const read = memory.lookup("new", new AbortController().signal)!;
      await tick();
      expect(read()!.match(/shared/g)).toHaveLength(1);
      clock.mockReturnValue(300101);
      expect(read()).not.toContain("expires");
      expect(read()).toContain("shared");
      expect(read()).toContain("task");
    } finally { clock.mockRestore(); memory.dispose(); }
  });

  it("does not submit an old voice task after a memory reset during the same call", async () => {
    const { memory, clear, add } = scope();
    const context = new NativeContext(memory);
    const s = context.open(async () => {}, vi.fn());
    s.created({ id: "a", history: s.offer.history, state_revision: 0 }, "a");
    clear();
    s.receive({ type: "memory.update", update: { base_revision: 0, update_id: "a",
      upsert_tasks: [{ id: 7, source: "spoken_summary", state: "done", request: "earlier task" }] } });
    await tick();
    expect(add).not.toHaveBeenCalled();
    context.close();
    memory.dispose();
  });

  it("turns synchronous client failures into a miss without logging or surfacing the exception", async () => {
    const { memory, search, add } = scope();
    search.mockImplementationOnce(() => { throw Error("stale config"); });
    add.mockImplementationOnce(() => { throw Error("stale config"); });
    const read = memory.lookup("task", new AbortController().signal)!;
    memory.complete("a", "done");
    await tick();
    expect(read()).toBeUndefined();
    expect(add).toHaveBeenCalledOnce();
    memory.dispose();
  });

  it("samples preferences on demand, coalesces opens and expires without polling", async () => {
    const { search, memory, clear } = scope();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      memory.preload();
      memory.preload();
      expect(memory.readyPreferences()).toBeUndefined();
      expect(search).not.toHaveBeenCalled();
      await tick();
      expect(search).toHaveBeenCalledOnce();
      expect(memory.readyPreferences()).toContain("preference");
      memory.preload();
      now.mockReturnValue(301001);
      expect(memory.readyPreferences()).toBeUndefined();
      expect(search).toHaveBeenCalledOnce();
      memory.preload();
      await tick();
      expect(search).toHaveBeenCalledTimes(2);
      clear();
      expect(memory.readyPreferences()).toBeUndefined();
    } finally { now.mockRestore(); memory.dispose(); }
  });

  it("allows one search in flight and only the newest pending revision", async () => {
    const { memory, search, clear } = scope();
    let resolve!: (v: string[]) => void;
    search.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    memory.preload();
    await tick();
    const owner = new AbortController();
    const stale = memory.lookup("earlier", owner.signal)!;
    const read = memory.lookup("latest", owner.signal)!;
    expect(search.mock.calls[0]?.[1].aborted).toBe(true);
    expect(read()).toBeUndefined();
    resolve(["late preference"]);
    await tick();
    await tick();
    expect(search.mock.calls.map(([q]) => q)).toEqual([undefined, "latest"]);
    expect(memory.readyPreferences()).toBeUndefined();
    expect(stale()).toBeUndefined();
    expect(read()).toContain("preference");
    clear();
    expect(read()).toBeUndefined();
    const next = memory.lookup("another task", owner.signal)!;
    owner.abort();
    await tick();
    expect(next()).toBeUndefined();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("isolates writes from search, caps backlog, and drops the old identity on reset", async () => {
    const { memory, add, search, clear } = scope();
    let release!: () => void;
    add.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    memory.complete("one", "first");
    expect(add).not.toHaveBeenCalled();
    await tick();
    for (let i = 0; i < 24; i++) memory.complete(String(i), "stale");
    memory.preload();
    await tick();
    expect(add).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    clear();
    expect(add.mock.calls[0]?.[3].aborted).toBe(true);
    release();
    await tick();
    expect(add).toHaveBeenCalledOnce();
    add.mockRejectedValueOnce(Error("offline"));
    memory.complete("new", "second");
    memory.complete("next", "third");
    await tick();
    expect(add.mock.calls.map(([id]) => id)).toEqual(["one", "new", "next"]);
    memory.complete("disposed", "drop");
    memory.dispose();
    await tick();
    expect(add).toHaveBeenCalledTimes(3);
  });

  it("keeps the realtime acknowledgement ahead of add, even on replay and reconnect", async () => {
    const { memory, add } = scope();
    const context = new NativeContext(memory);
    const open = () => {
      const send = vi.fn(async (_packet: object) => {});
      const s = context.open(send, vi.fn());
      s.created({ id: "a", history: s.offer.history, state_revision: s.offer.state_snapshot.revision }, "a");
      return { s, send };
    };
    const { s, send } = open();
    const packet = (base_revision: number, state: string) => ({
      type: "memory.update", update: { base_revision, update_id: "id-" + base_revision,
        upsert_tasks: [
          { id: 1, source: "spoken_summary", state, request: "voice summary" },
          { id: 2, source: "typed", state, submission_id: "local", request: "expanded instructions" },
          { id: 3, source: "typed", state, submission_id: "foreign", request: "unknown input" },
          { id: 4, source: "tool", state, request: "untrusted" },
          { id: 5, source: "spoken_summary", state, request: "" },
          { id: 6, source: "typed", state, request: "missing submission ID" },
        ] },
    });
    context.submitted("local", "typed words");
    s.receive(packet(0, "active"));
    await tick();
    expect(add).not.toHaveBeenCalled();
    expect(() => s.receive(packet(2, "done"))).toThrow();
    await tick();
    expect(add).not.toHaveBeenCalled();
    s.receive(packet(1, "done"));
    s.receive(packet(1, "done"));
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ revision: 2, type: "memory.updated" }));
    expect(add).not.toHaveBeenCalled();
    await tick();
    const fresh = open();
    expect(fresh.s.offer.state_snapshot.tasks).toEqual(packet(1, "done").update.upsert_tasks);
    fresh.s.receive(packet(2, "done"));
    await tick();
    expect(fresh.send).toHaveBeenCalledWith(expect.objectContaining({ revision: 3, type: "memory.updated" }));
    context.close();
    expect(add.mock.calls.map(([id, text, summary]) => [id, text, summary])).toEqual([
      [s.offer.history.id + ":1", "voice summary", true],
      [s.offer.history.id + ":2", "typed words", false],
    ]);
    memory.dispose();
  });
});
