import { afterEach, expect, it, vi } from "vitest";
import { createHttpMemoryRuntimeClient } from "../memory-runtime-client.js";
import { SkillPageTiming } from "../skill-page-timing.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("correlates a shared recovery, records cached checks and never incorporates identifiers into the cache key", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const traces: string[] = [];
  const ops: string[] = [];
  let creates = 0;
  vi.stubGlobal("fetch", async (_: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.op === "release") return Response.json({ ok: true });
    ops.push(body.op);
    traces.push(new Headers(init.headers).get("x-memmy-skill-trace")!);
    expect(body).not.toHaveProperty("timing");
    if (body.op === "create") creates++;
    if (creates === 1 && body.op === "page") {
      return Response.json(
        { error: { code: "conflict", message: "Panel view expired; refresh" } },
        { status: 409 }
      );
    }
    const base = {
      viewId: "test-" + creates,
      instanceId: "instance",
      safety: "safe",
      serverTime: new Date().toISOString()
    };
    const page = body.page ?? 1;
    return Response.json(
      body.op === "check"
        ? { ...base, updated: false }
        : {
            ...base,
            createdAt: base.serverTime,
            items: [],
            page,
            total: 30,
            totalPages: 2,
            pageSize: 20,
            hasPrev: page > 1,
            hasNext: page === 1
          },
      { headers: { "x-memmy-panel-ms": "0.01" } }
    );
  });
  const client = createHttpMemoryRuntimeClient({
    baseUrl: "http://127.0.0.1:18100",
    localToken: "never-log"
  });
  const read = async (action: "page" | "repeat") => {
    const timing = new SkillPageTiming(action, 1, 2);
    timing.submit();
    const page = await client.listPanelItems({ layer: "Skill", q: "secret query", page: 2 }, undefined, {
      timing,
      recovering() {},
      invalidate() {}
    });
    timing.end("completed", page.page);
    timing.end("cancelled");
    return timing.snapshot();
  };
  const [first, shared] = await Promise.all([read("page"), read("repeat")]);
  expect(ops).toEqual(["create", "page", "create", "page"]);
  expect(first.recovered).toBe(true);
  expect(shared.reused).toBe(true);
  expect(first.requests).toHaveLength(4);
  expect(first.queues.map((q) => q.stage)).toEqual([
    "browse",
    "create",
    "http",
    "http",
    "create",
    "http",
    "http"
  ]);
  expect(first.queues.every((q) => q.dispatched && q.waitMs >= 0)).toBe(true);
  expect(shared.requests).toEqual(first.requests);
  expect(new Set(traces.map((id) => id.split(".")[0])).size).toBe(1);
  expect(new Set(traces).size).toBe(4);
  expect(traces[0]).toMatch(/^[a-f0-9]{16}\.[a-f0-9]{16}$/);
  expect((await read("page")).cached).toBe(true);
  expect(ops.at(-1)).toBe("check");
  expect(log).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret query|never-log/);
  log.mockImplementation(() => {
    throw new Error("sink unavailable");
  });
  expect((await read("page")).cached).toBe(true);
});

it("ends once after paint and cancels superseded operations without a late completion", () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const frames = new Map<number, () => void>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
  const first = new SkillPageTiming("firstPageChange", 1, 2);
  first.submit();
  first.received();
  first.committed(2);
  frames.get(1)!();
  first.end("superseded");
  expect(frames.has(2)).toBe(false);
  const last = new SkillPageTiming("page", 2, 3);
  last.committed(3);
  frames.get(3)!();
  expect(log).toHaveBeenCalledTimes(1);
  frames.get(4)!();
  last.end("cancelled");
  expect(log).toHaveBeenCalledTimes(2);
  expect(log.mock.calls[0][1]).toMatchObject({ action: "firstPageChange", result: "superseded" });
  expect(log.mock.calls[1][1]).toMatchObject({
    finalPage: 3,
    result: "completed",
    approximatePaintMs: expect.any(Number)
  });
});
