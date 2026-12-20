import { describe, expect, it, vi } from "vitest";
import type { PanelBrowseInput, PanelBrowseOutput, PanelBrowsePage } from "@memmy/local-api-contracts";
import { PanelBrowseClient } from "../panel-browse-client.js";
import { ApiRequestError } from "../http.js";
const at = "2026-10-27T00:00:00.000Z";
function page(viewId: string, n = 1): PanelBrowsePage {
  return {
    viewId,
    instanceId: "instance",
    safety: "safe",
    createdAt: at,
    serverTime: at,
    page: n,
    pageSize: 20,
    total: 40,
    totalPages: 2,
    hasNext: n < 2,
    hasPrev: n > 1,
    items: []
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function api(create: (input: PanelBrowseInput) => Promise<PanelBrowseOutput>) {
  return vi.fn(async (input: PanelBrowseInput): Promise<PanelBrowseOutput> => {
    if (input.op === "create") return create(input);
    if (input.op === "release") return { ok: true };
    if (input.op === "page") return page(input.viewId!, input.page);
    return { viewId: input.viewId!, instanceId: "instance", safety: "safe", updated: false, serverTime: at };
  });
}
const tick = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
describe("panel browse lifecycle", () => {
  const skill = { layer: "Skill", sourceAgent: "codex", q: "report" } as const;
  const stale = () => new ApiRequestError("Panel view expired; refresh", 409, "conflict");
  it.each(["check", "page"])("rebuilds an expired skill %s once, preserving the target and filter", async (op) => {
    let creates = 0;
    let expire = false;
    const request = vi.fn(async (input: PanelBrowseInput): Promise<PanelBrowseOutput> => {
      expect(input.filter).toMatchObject(skill);
      if (input.op === "release") return { ok: true };
      if (input.op === "create") return page(String(++creates));
      if (expire && input.op === op && input.viewId === "1") throw stale();
      return page(input.viewId!, input.page);
    });
    const client = new PanelBrowseClient(request, () => false);
    const events = { recovering: vi.fn(), invalidate: vi.fn() };
    await client.list("Skill", skill);
    if (op === "check") await client.list("Skill", { ...skill, page: 2 });
    expire = true;
    const next = () => client.list("Skill", { ...skill, page: 2 }, undefined, events);
    const results = await Promise.all([next(), next()]);
    expect(results).toMatchObject([
      { viewId: "2", page: 2 },
      { viewId: "2", page: 2 }
    ]);
    expect(creates).toBe(2);
    expect(events.recovering).toHaveBeenCalledOnce();
    expect(events.invalidate).not.toHaveBeenCalled();
  });
  it("refreshes only the changed page even if a different caller already replenished the server cache", async () => {
    let revision = 1;
    const request = vi.fn(async (input: PanelBrowseInput): Promise<PanelBrowseOutput> => {
      if (input.op === "check")
        return {
          viewId: "A",
          instanceId: "instance",
          safety: "safe",
          updated: false,
          pageRevision: input.page === 1 ? revision : 1,
          serverTime: at
        };
      return { ...page("A", input.page), pageRevision: revision };
    });
    const client = new PanelBrowseClient(request, () => false);
    await client.list("Skill", skill);
    const second = await client.list("Skill", { ...skill, page: 2 });
    revision++;
    expect(await client.list("Skill", skill)).toHaveProperty("pageRevision", 2);
    expect(await client.list("Skill", { ...skill, page: 2 })).toBe(second);
    expect(request.mock.calls.map(([x]) => x.op)).toEqual(["create", "page", "check", "page", "check"]);
  });
  it("shares one rebuild across pages and clamps to an empty result", async () => {
    let creates = 0;
    const request = async (input: PanelBrowseInput): Promise<PanelBrowseOutput> => {
      if (input.op === "release") return { ok: true };
      if (input.op === "create")
        return ++creates === 1 ? page("old") : { ...page("new"), total: 0, totalPages: 1, hasNext: false };
      throw stale();
    };
    const client = new PanelBrowseClient(request, () => false);
    await client.list("Skill", skill);
    const results = await Promise.all([client.list("Skill", skill), client.list("Skill", { ...skill, page: 2 })]);
    expect(results).toMatchObject([
      { page: 1, total: 0 },
      { page: 1, total: 0 }
    ]);
    expect(creates).toBe(2);
  });
  it.each([
    [stale(), 2],
    [new ApiRequestError("Panel view exceeds memory budget; narrow the filter", 409, "conflict"), 1],
    [new ApiRequestError("forbidden", 403), 1],
    [new Error("network"), 1],
    [new DOMException("Cancelled", "AbortError"), 1]
  ] as const)("does not loop or retry unrelated errors (%s)", async (error, limit) => {
    let creates = 0;
    const client = new PanelBrowseClient(
      async (input) => {
        if (input.op === "create") return page(String(++creates));
        if (input.op === "release") return { ok: true };
        throw error;
      },
      () => false
    );
    await client.list("Skill", skill);
    await expect(client.list("Skill", { ...skill, page: 2 })).rejects.toBe(error);
    expect(creates).toBe(limit);
  });
  it("withdraws unsafe data before awaiting replacement and ignores a result after account reset", async () => {
    const replacement = deferred<PanelBrowseOutput>();
    let starts = 0;
    const client = new PanelBrowseClient(
      async (input) => {
        if (input.op === "create") return ++starts === 1 ? page("old") : replacement.promise;
        if (input.op === "release") return { ok: true };
        throw new ApiRequestError("Panel view expired; visibility changed", 409, "conflict");
      },
      () => false
    );
    await client.list("Skill", skill);
    const events = { recovering: vi.fn(), invalidate: vi.fn() };
    const pending = client.list("Skill", skill, undefined, events).catch((e) => e);
    await tick();
    expect(events.invalidate).toHaveBeenCalledWith("visibility");
    client.reset();
    replacement.resolve(page("late"));
    expect((await pending).name).toBe("AbortError");
    await tick();
    expect(client.hasView("Skill")).toBe(false);
  });
  it("discards a late different-filter create and releases only that obsolete view", async () => {
    const old = deferred<PanelBrowseOutput>();
    const request = api(async (input) => (input.filter?.q === "old" ? old.promise : page("new")));
    const client = new PanelBrowseClient(request, () => false);
    const first = client.list("L1", { layer: "L1", q: "old" }).catch((error) => error);
    await tick();
    expect((await client.list("L1", { layer: "L1", q: "new" }))?.viewId).toBe("new");
    old.resolve(page("old"));
    await tick();
    expect((await first).name).toBe("AbortError");
    expect((await client.list("L1", { layer: "L1", q: "new", page: 2 }))?.viewId).toBe("new");
    expect(request.mock.calls.filter(([input]) => input.op === "release").map(([input]) => input.viewId)).toEqual([
      "old"
    ]);
  });
  it("shares creation and keeps it alive when one caller cancels", async () => {
    const created = deferred<PanelBrowseOutput>();
    const request = api(() => created.promise);
    const client = new PanelBrowseClient(request, () => false);
    const controller = new AbortController();
    const first = client.list("L1", {}, controller.signal).catch((error) => error);
    const second = client.list("L1", {});
    await tick();
    controller.abort();
    created.resolve(page("shared"));
    expect((await first).name).toBe("AbortError");
    expect((await second)?.viewId).toBe("shared");
    expect(request.mock.calls.filter(([input]) => input.op === "create")).toHaveLength(1);
    expect(request.mock.calls.some(([input]) => input.op === "release")).toBe(false);
  });
  it("retains a valid old view after failed refresh and swaps only after successful replacement", async () => {
    let fails = false;
    let id = "original";
    const request = api(async () => {
      if (fails) throw new Error("network");
      return page(id);
    });
    const client = new PanelBrowseClient(request, () => false);
    await client.list("L1", {});
    fails = true;
    client.refresh("L1");
    await expect(client.list("L1", { page: 2 })).rejects.toThrow("network");
    expect(await client.check("L1")).toHaveProperty("viewId", "original");
    expect(request.mock.calls.some(([input]) => input.op === "release")).toBe(false);
    fails = false;
    id = "replacement";
    expect(await client.list("L1", { page: 2 })).toMatchObject({ viewId: id, page: 1 });
    expect(request.mock.calls.some(([input]) => input.op === "release" && input.viewId === "original")).toBe(true);
  });
  it("evicts cached pages across sections under an aggregate budget", async () => {
    let id = 0;
    const request = api(async () => page(String(++id)));
    const client = new PanelBrowseClient(request, () => false, JSON.stringify(page("1")).length * 2 + 10);
    await client.list("L1", { layer: "L1" });
    await client.list("L2", { layer: "L2" });
    await client.list("L1", { layer: "L1" });
    expect(request.mock.calls.some(([input]) => input.op === "page" && input.viewId === "1")).toBe(true);
  });
  it("does not treat authentication or network errors as missing capability", async () => {
    const request = api(async () => {
      throw new Error("unauthorized");
    });
    const client = new PanelBrowseClient(
      request,
      (error) => error instanceof Error && error.message === "missing route"
    );
    await expect(client.list("L1", {})).rejects.toThrow("unauthorized");
    await expect(client.list("L1", {})).rejects.toThrow("unauthorized");
    expect(request.mock.calls).toHaveLength(2);
  });
});
