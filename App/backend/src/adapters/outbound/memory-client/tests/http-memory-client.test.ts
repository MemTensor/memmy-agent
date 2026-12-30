/** Http memory client tests. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpMemoryClient } from "../http-memory-client.js";
import { buildMemoryLayerUrl, MEMORY_LAYER_PATHS } from "../memory-layer-endpoints.js";
import { MemoryLayerError, MemoryLayerNetworkError } from "../errors.js";

let server: Server | undefined;

afterEach(async () => {
  await closeServer();
});

describe("HttpMemoryClient", () => {
  it("reports only the operation and timing of interrupted startup reads", async () => {
    const report = vi.fn();
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "private", timeoutMs: 1000, maxRetries: 0 }, {
      onReadInterrupted: report,
      fetchImpl: async () => { throw new DOMException("private details", "TimeoutError"); }
    });
    await expect(client.health({ userId: "private" })).rejects.toThrow("memory layer timeout");
    await expect(client.agentSources!.list()).rejects.toThrow("memory layer timeout");
    await expect(client.agentSources!.status(AbortSignal.abort())).rejects.toThrow();
    await expect(client.reloadConfig()).rejects.toThrow("memory layer timeout");
    expect(report.mock.calls).toEqual([
      [{ operation: "health", reason: "timeout", elapsedMs: expect.any(Number) }],
      [{ operation: "agentSources", reason: "timeout", elapsedMs: expect.any(Number) }],
      [{ operation: "agentSourceStatus", reason: "cancelled", elapsedMs: expect.any(Number) }]
    ]);
    report.mockImplementation(() => { throw new Error("log unavailable"); });
    await expect(client.health()).rejects.toThrow("memory layer timeout");
  });

  it("refreshes credentials before requests and never falls back to a stale token", async () => {
    const sent: (string | null)[] = [];
    let token: string | undefined;
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "stale", timeoutMs: 500, maxRetries: 0 }, {
      resolveToken: () => token,
      fetchImpl: (async (_url, init) => {
        sent.push(new Headers(init?.headers).get("authorization"));
        return new Response(JSON.stringify({ status: "pending", reason: "source_episode_closed" }));
      }) as typeof fetch
    });
    const input = { sourceTurn: { source: "codex", profileId: "default", conversationId: "session", turnId: "turn", startedAt: "2099-01-01T00:00:00.000Z", completedAt: "2099-01-01T00:01:00.000Z", completionEvidence: "final_answer:turn" }, channel: "agent_source_scan" as const, query: "Test", answer: "Done" };
    for (token of [undefined, "initialized", "rotated", undefined]) await client.completeSourceTurn(input);
    expect(sent).toEqual([null, "Bearer initialized", "Bearer rotated", null]);
  });

  it.each(["memory", "log"].flatMap(kind => ["timeout",503,401,403,404,409].map(failure => ({kind,failure}))))("leaves panel $kind retries to the frontend ($failure)", async ({kind,failure}) => {
    let calls = 0;
    const client = createHttpMemoryClient({baseUrl:"http://synthetic.invalid",timeoutMs:500,maxRetries:3}, {
      fetchImpl: (async () => { calls++; if(failure === "timeout")throw new DOMException("timed out","TimeoutError"); return new Response("{}", {status:failure as number}); }) as typeof fetch
    });
    await expect(kind === "memory" ? client.panelMemory!("memory-1") : client.panelLogDetail!(1)).rejects.toMatchObject({status:failure === "timeout" ? 503 : failure});
    expect(calls).toBe(1);
  });

  it("retains legacy getMemory backend retry for the compatibility path", async () => {
    let calls=0;
    const client=createHttpMemoryClient({baseUrl:"http://synthetic.invalid",timeoutMs:10,maxRetries:2}, {
      fetchImpl:(async()=>{if(++calls===1)throw new DOMException("timed out","TimeoutError");return new Response(JSON.stringify(getMemoryOutput()));}) as typeof fetch
    });
    expect((await client.getMemory({memoryId:"memory-1"})).item.id).toBe("memory-1");expect(calls).toBe(2);
  });

  it("recognizes a healthy older service without desktop scan endpoints and does not retry its 404", async () => {
    const calls: string[] = [];
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "fixture", timeoutMs: 500, maxRetries: 2 }, {
      fetchImpl: (async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ error: { code: "not_found", message: "route is not registered", requestId: "old-memory" } }), { status: 404 });
      }) as typeof fetch
    });
    await expect(client.agentSources!.status()).rejects.toMatchObject({ code: "memory_scan_upgrade_required", status: 503 });
    expect(calls).toHaveLength(1);
    await expect(client.agentSources!.list()).rejects.toMatchObject({ code: "memory_scan_upgrade_required" });
    expect(calls).toHaveLength(2);
    // A missing memory record is not a scanner compatibility failure.
    await expect(client.getMemory({ memoryId: "missing" })).rejects.not.toMatchObject({ code: "memory_scan_upgrade_required" });
  });
  it("posts a native turn without a Runtime Session and preserves pending reasons", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "fixture-token", timeoutMs: 500, maxRetries: 0 }, {
      fetchImpl: (async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ status: "pending", reason: "source_episode_closed" }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch
    });
    const input = {
      sourceTurn: { source: "codex", profileId: "default", conversationId: "native-session", turnId: "native-turn", startedAt: "2099-01-01T00:00:00.000Z", completedAt: "2099-01-01T00:01:00.000Z", completionEvidence: "final_answer:native-turn" },
      channel: "agent_source_scan" as const, query: "Run tests", answer: "Tests passed", toolCalls: [{ id: "call-a", name: "test", input: "npm test", output: "passed" }]
    };
    expect(await client.completeSourceTurn(input, { userId: "fixture-user" })).toEqual({ status: "pending", reason: "source_episode_closed" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://memory.test/api/v1/source-turns/complete");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(input);
    expect(new Headers(calls[0]?.init?.headers).get("x-memmy-user-id")).toBe("fixture-user");
  });
  it("hands scanned Sessions to L3 inside a full request envelope for their source", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "fixture-token", timeoutMs: 500, maxRetries: 0 }, {
      fetchImpl: (async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ batches: 2, serverTime: "2099-01-01T00:00:00.000Z" }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch
    });
    expect(await client.freezeScanSessions("codex", ["s-1", "s-2"])).toEqual({ batches: 2, serverTime: "2099-01-01T00:00:00.000Z" });
    expect(calls[0]?.url).toBe("http://memory.test/api/v1/l3/scan-sessions/freeze");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), adapterId: "agent-source:codex", source: "codex", sessionIds: ["s-1", "s-2"]
    });
  });
  it("uses the dedicated SideDive endpoint and rejects oversized references without retries", async () => {
    const calls: string[] = [];
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "fixture-token", timeoutMs: 500, maxRetries: 2 }, {
      fetchImpl: (async (url, init) => {
        calls.push(String(url));
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ query: "project" });
        return Response.json({ references: ["x".repeat(calls.length === 1 ? 1024 : 1025)] });
      }) as typeof fetch
    });
    const signal = new AbortController().signal;
    expect(await client.sideDiveRecall!("project", signal)).toEqual({ references: ["x".repeat(1024)] });
    await expect(client.sideDiveRecall!("project", signal)).rejects.toThrow();
    expect(calls).toEqual(Array(2).fill("http://memory.test/api/v1/memory/side-dive/recall"));
  });
  it("forwards a trusted input category and a clarification without a transcript", async () => {
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "local", timeoutMs: 500, maxRetries: 0 }, {
      fetchImpl: (async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toEqual({ query: "project", inputSource: "spoken_summary" });
        return Response.json({ references: [], metrics: { ambiguousProject: 1 } });
      }) as typeof fetch
    });
    expect(await client.sideDiveRecall!("project", new AbortController().signal, undefined, "spoken_summary"))
      .toEqual({ references: [], metrics: { ambiguousProject: 1 } });
  });

  it("reads aggregate SideDive progress without sending a heartbeat or leaking debug fields", async () => {
    const fetchImpl = vi.fn(async (url, init) => {
      expect(String(url)).toBe("http://memory.test/api/v1/memory/side-dive/index-status");
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      return Response.json({ state: "building", percent: 64, remainingSeconds: 210, total: 2500, indexed: 1600 });
    });
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "test", timeoutMs: 500, maxRetries: 2 }, { fetchImpl });
    await expect(client.sideDiveIndexStatus!(new AbortController().signal)).resolves.toEqual({
      state: "building", percent: 64, remainingSeconds: 210
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("only defines path templates for the final memory HTTP APIs", () => {
    expect(Object.values(MEMORY_LAYER_PATHS)).toEqual([
      "/api/v1/agent-sources/:sourceId/connection-state",
      "/api/v1/agent-sources",
      "/api/v1/agent-sources/scan",
      "/api/v1/agent-sources/scan/status",
      "/api/v1/agent-sources/scan/jobs/:jobId/results",
      "/api/v1/agent-sources/scan/stop",
      "/api/v1/agent-sources/scan/cancel",
      "/api/v1/health",
      "/api/v1/admin/reload-config",
      "/api/v1/admin/memory-token-budget",
      "/api/v1/admin/export",
      "/api/v1/admin/data",
      "/api/v1/sessions/open",
      "/api/v1/sessions/:sessionId/close",
      "/api/v1/turns/start",
      "/api/v1/turns/:turnId/complete",
      "/api/v1/source-turns/complete",
      "/api/v1/l3/scan-sessions/freeze",
      "/api/v1/memory/search",
      "/api/v1/memory/side-dive/recall",
      "/api/v1/memory/side-dive/prepare",
      "/api/v1/memory/side-dive/index-status",
      "/api/v1/models/embedding/infer",
      "/api/v1/memory/add",
      "/api/v1/agent-skills/reconcile",
      "/api/v1/skills/archive",
      "/api/v1/skills/reactivate",
      "/api/v1/memory/:id",
      "/api/v1/memory/:id",
      "/api/v1/evidence/skills/:id/approve",
      "/api/v1/evidence/skills/:id",
      "/api/v1/memory/recalls/:queryId",
      "/api/v1/worker/run",
      "/api/v1/worker/import-summaries/enqueue",
      "/api/v1/memory/processing/status",
      "/api/v1/memory/:id/processing/retry",
      "/api/v1/memory/logs",
      "/api/v1/panel/memory/:memoryId",
      "/api/v1/panel/overview",
      "/api/v1/panel/analysis",
      "/api/v1/panel/items",
      "/api/v1/panel/logs",
      "/api/v1/panel/logs/:id",
      "/api/v1/panel/stats",
      "/api/v1/panel/overview-stats",
      "/api/v1/panel/browse",
      "/api/v1/panel/task-summaries",
      "/api/v1/panel/task-details/:id/check",
      "/api/v1/panel/task-details/:id",
      "/api/v1/panel/task-details/:id/turns/:turnId/field",
      "/api/v1/panel/tasks",
      "/api/v1/panel/tasks/:id"
    ]);
    expect(
      buildMemoryLayerUrl("http://127.0.0.1:8765/", "closeSession", {
        sessionId: "session 1"
      })
    ).toBe("http://127.0.0.1:8765/api/v1/sessions/session%201/close");
    expect(() => buildMemoryLayerUrl("http://127.0.0.1:8765", "closeSession")).toThrow("Missing path param");
  });

  it("forwards observed Skill approval without inventing a namespace and validates the result", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", token: "fixture-token", timeoutMs: 500, maxRetries: 0 }, {
      fetchImpl: (async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ id: "skill 1", status: "activated", serverTime: now() }), {
          status: 200, headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    expect(await client.approveObservedSkill("skill 1")).toEqual({ id: "skill 1", status: "activated", serverTime: now() });
    expect(calls[0]?.url).toBe("http://memory.test/api/v1/evidence/skills/skill%201/approve");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({});
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer fixture-token");
    expect(new Headers(calls[0]?.init?.headers).has("x-memmy-user-id")).toBe(false);
  });

  it("saves an observed Skill with its version and does not retry an ambiguous edit", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let failed = false;
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", timeoutMs: 500, maxRetries: 2 }, {
      fetchImpl: (async (url, init) => {
        calls.push({ url: String(url), init });
        if (failed) throw new Error("connection lost after sending edit");
        return new Response(JSON.stringify({ id: "skill 1", status: "activated", version: 4, serverTime: now() }), {
          status: 200, headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    const input = { body: "# Release review\n\nCheck the actual result.", expectedVersion: 3 };
    expect(await client.updateObservedSkill("skill 1", input)).toMatchObject({ version: 4, status: "activated" });
    expect(calls[0]?.url).toBe("http://memory.test/api/v1/evidence/skills/skill%201");
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(input);
    failed = true;
    await expect(client.updateObservedSkill("skill 1", input)).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  it("does not auto-retry explicit reconcileAgentSkills connection mutations while keeping retries for passive skill scans", async () => {
    const calls: Array<{ body: Record<string, unknown> }> = [];
    let passiveFailuresRemaining = 0;
    let failConnection = false;
    const client = createHttpMemoryClient({ baseUrl: "http://memory.test", timeoutMs: 500, maxRetries: 2 }, {
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ body });
        if (failConnection) throw new TypeError("socket hang up after commit");
        if (passiveFailuresRemaining > 0) {
          passiveFailuresRemaining -= 1;
          throw new TypeError("transient scan network glitch");
        }
        return new Response(JSON.stringify({
          sourceAgentId: String(body.sourceAgentId ?? "codex"),
          skills: [],
          archived: 0,
          registrations: 0,
          serverTime: now()
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch
    });

    failConnection = true;
    await expect(client.reconcileAgentSkills({
      sourceAgentId: "codex",
      complete: false,
      connectionState: "connected",
      connectionKind: "skill",
      connectionEventId: "evt-connect-1",
      skills: []
    })).rejects.toThrow();
    expect(calls).toHaveLength(1);

    await expect(client.reconcileAgentSkills({
      sourceAgentId: "codex",
      complete: false,
      connectionState: "disconnected",
      disconnected: true,
      skills: []
    })).rejects.toThrow();
    expect(calls).toHaveLength(2);

    failConnection = false;
    passiveFailuresRemaining = 1;
    await expect(client.reconcileAgentSkills({
      sourceAgentId: "codex",
      complete: true,
      skills: []
    })).resolves.toMatchObject({ sourceAgentId: "codex" });
    expect(calls).toHaveLength(4);
  });

  it.each(["caller", "deadline"] as const)("classifies %s cancellation while reading a response body", async cause => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started=resolve; });
    let calls=0;
    const client=createHttpMemoryClient({baseUrl:"http://synthetic.invalid",token:"synthetic",timeoutMs:cause === "deadline" ? 30 : 1000,maxRetries:3}, {
      fetchImpl:(async (_url,init)=>{
        calls++;
        return {ok:true,json:()=>new Promise((_resolve,reject)=>{
          const fail=()=>reject(new DOMException("body aborted", "AbortError"));
          init!.signal!.addEventListener("abort",fail,{once:true});
          started();
          if(init!.signal!.aborted) fail();
        })} as Response;
      }) as typeof fetch
    });
    const pending=client.panelTaskCheck("synthetic",{signal:controller.signal}).catch(error=>error);
    await ready;
    if(cause === "caller") controller.abort();
    expect(await pending).toMatchObject({code:"memory_layer_unavailable",message:cause === "caller" ? "memory layer request cancelled" : "memory layer timeout"});
    expect(calls).toBe(1);
  });

  describe.each(["search", "startTurn"] as const)("retrieval budget for %s", entry => {
    const recall = (client: ReturnType<typeof createHttpMemoryClient>) => entry === "search"
      ? client.search({ query: "find the order" })
      : client.startTurn({ sessionId: "session-1", turnId: "turn-1", query: "find the order" });

    it("stops after the Memory service reports an exhausted budget", async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
        error: { code: "memory_retrieval_deadline_exceeded", message: "Memory retrieval deadline exceeded" }
      }, { status: 504 }));
      const client = createHttpMemoryClient({
        baseUrl: "http://memory.test", token: "test", timeoutMs: 20_000, maxRetries: 2
      }, { fetchImpl });

      await expect(recall(client)).rejects.toMatchObject({ code: "memory_retrieval_deadline_exceeded", status: 504 });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const budget = Number(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("x-memmy-retrieval-budget-ms"));
      expect(budget).toBeGreaterThan(0);
      expect(budget).toBeLessThanOrEqual(8_000);
    });

    it("uses one deadline for both attempts and backoff", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
      const budgetHeaders: number[] = [];
      const signals: Array<AbortSignal | null | undefined> = [];
      const timeoutMs = 500;
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        budgetHeaders.push(Number(new Headers(init?.headers).get("x-memmy-retrieval-budget-ms")));
        signals.push(init?.signal);
        if (budgetHeaders.length === 1) return Response.json({
          error: { code: "memory_layer_unavailable", message: "temporarily unavailable" }
        }, { status: 503 });
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        });
      });
      const client = createHttpMemoryClient({
        baseUrl: "http://memory.test", token: "test", timeoutMs, maxRetries: 3
      }, { fetchImpl });
      try {
        const result = recall(client).catch(error => error);
        await vi.advanceTimersByTimeAsync(499);
        expect(budgetHeaders).toEqual([500, 400]);
        expect(signals[0]).toBe(signals[1]);
        expect(signals[1]?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await result).toMatchObject({ code: "memory_retrieval_deadline_exceeded", status: 504 });
        expect(signals[1]?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } finally {
        random.mockRestore();
        vi.useRealTimers();
      }
    });

    it("does not retry if the upstream caller disconnects during backoff", async () => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}, { status: 503 }));
        const client = createHttpMemoryClient({
          baseUrl: "http://memory.test", token: "", timeoutMs: 8_000, maxRetries: 2
        }, { fetchImpl });
        const input = { sessionId: "session-1", query: "find the order" };
        const result = client[entry](input, { signal: controller.signal }).catch(error => error);
        await vi.advanceTimersByTimeAsync(1);
        controller.abort();
        await vi.advanceTimersByTimeAsync(500);
        expect(await result).toBe(controller.signal.reason);
        expect(fetchImpl).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    });

    it("does not send a retry after the deadline expires during backoff", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}, { status: 503 }));
        const client = createHttpMemoryClient({
          baseUrl: "http://memory.test", token: "test", timeoutMs: 40, maxRetries: 2
        }, { fetchImpl });
        const result = recall(client).catch(error => error);
        await vi.advanceTimersByTimeAsync(40);
        expect(await result).toMatchObject({ code: "memory_retrieval_deadline_exceeded", status: 504 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(fetchImpl).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("propagates a cancelled panel subscription to fetch without retrying", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let observed: AbortSignal | undefined;
    let calls = 0;
    const client = createHttpMemoryClient({baseUrl:"http://memory.test",token:"test",timeoutMs:1000,maxRetries:3}, {
      fetchImpl: (async (_url, init) => {
        calls++;
        observed = init?.signal ?? undefined;
        started();
        return new Promise<Response>((_resolve, reject) => observed!.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), {once:true}));
      }) as typeof fetch
    });
    const result = client.panelTaskCheck("task", {signal:controller.signal}).catch(error => error);
    await ready;
    controller.abort();
    expect(await result).toMatchObject({message:"memory layer request cancelled"});
    expect(observed?.aborted).toBe(true);
    expect(calls).toBe(1);
  });

  it("calls every final runtime path and parses schema-valid responses", async () => {
    const requests: Array<{
      method: string;
      path: string;
      authorization: string | undefined;
      timeZone: string | undefined;
      userId: string | undefined;
      body: unknown;
    }> = [];
    const baseUrl = await startServer(async (request, response) => {
      const body = await readJson(request);
      requests.push({
        method: request.method ?? "",
        path: new URL(request.url ?? "/", "http://localhost").pathname,
        authorization: request.headers.authorization,
        timeZone: request.headers["x-memmy-time-zone"] as string | undefined,
        userId: request.headers["x-memmy-user-id"] as string | undefined,
        body
      });
      sendJson(response, fixtureFor(request.method ?? "", new URL(request.url ?? "/", "http://localhost").pathname, body));
    });
    const client = createHttpMemoryClient({
      baseUrl,
      token: "memory-token",
      timeoutMs: 500,
      maxRetries: 0
    });

    await expect(client.health()).resolves.toMatchObject({ ok: true });
    await expect(client.reloadConfig({ reason: "profile_switched" })).resolves.toMatchObject({
      changed: true,
      models: {
        summary: { routing: "fixed" }
      }
    });
    await expect(client.getMemoryTokenBudget()).resolves.toMatchObject({
      dailyLimitM: 10,
      paused: false
    });
    await expect(client.exportBundle!()).resolves.toMatchObject({ manifest: { service: "memmy-memory-service" } });
    await expect(client.clearAllData!()).resolves.toMatchObject({ ok: true, cleared: {} });
    await expect(client.openSession(openSessionInput())).resolves.toMatchObject({ status: "open" });
    await expect(client.closeSession(closeSessionInput())).resolves.toMatchObject({ status: "closed" });
    await expect(client.startTurn(startTurnInput())).resolves.toMatchObject({ status: [] });
    await expect(client.completeTurn(completeTurnInput())).resolves.toMatchObject({ scheduledEvolution: false });
    await expect(client.search(searchInput())).resolves.toEqual({ injectedContext: "" });
    await expect(client.search({ ...searchInput(), verbose: true })).resolves.toMatchObject({ debug: { hits: [] } });
    await expect(client.embeddingInference?.({ texts: ["query", "document"], role: "document" })).resolves.toEqual({
      embeddings: [[1, 0], [0, 1]],
      model: { provider: "local", model: "test-embedding", mode: "local", dimension: 2 }
    });
    await expect(client.addMemory(addMemoryInput())).resolves.toMatchObject({ id: "memory-1" });
    await expect(client.getMemory({ memoryId: "memory-1" })).resolves.toMatchObject({ item: { id: "memory-1" } });
    await expect(client.deleteMemory({ memoryId: "memory-1", source: "codex" })).resolves.toMatchObject({ status: "deleted" });
    await expect(client.recallEvidence("turn-1")).resolves.toMatchObject({
      queryId: "turn-1",
      hits: [],
      diagnostics: {
        candidateMemoryIds: ["memory-1"],
        injectedMemoryIds: ["memory-1"],
        capture: { status: "completed" }
      }
    });
    await expect(
      client.memoryApiLogs({ tools: ["memory_add", "memory_search"], limit: 20, offset: 0 })
    ).resolves.toMatchObject({ logs: [] });
    await expect(client.panelOverview({ timeZone: "Asia/Shanghai" })).resolves.toMatchObject({ counts: { memories: 0 } });
    await expect(client.panelAnalysis()).resolves.toMatchObject({ metrics: { avgRecallScore: 0 } });
    await expect(client.panelItems(panelItemsInput(), { userId: "account-user-1" })).resolves.toMatchObject({ items: [] });
    await expect(client.panelTasks({ page: 1 })).resolves.toMatchObject({ tasks: [] });
    await expect(client.deletePanelTask("episode-1")).resolves.toMatchObject({ ok: true, id: "episode-1" });

    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /api/v1/health",
      "POST /api/v1/admin/reload-config",
      "GET /api/v1/admin/memory-token-budget",
      "GET /api/v1/admin/export",
      "DELETE /api/v1/admin/data",
      "POST /api/v1/sessions/open",
      "POST /api/v1/sessions/session-1/close",
      "POST /api/v1/turns/start",
      "POST /api/v1/turns/turn-1/complete",
      "POST /api/v1/memory/search",
      "POST /api/v1/memory/search",
      "POST /api/v1/models/embedding/infer",
      "POST /api/v1/memory/add",
      "GET /api/v1/memory/memory-1",
      "DELETE /api/v1/memory/memory-1",
      "GET /api/v1/memory/recalls/turn-1",
      "GET /api/v1/memory/logs",
      "GET /api/v1/panel/overview",
      "GET /api/v1/panel/analysis",
      "GET /api/v1/panel/items",
      "GET /api/v1/panel/tasks",
      "DELETE /api/v1/panel/tasks/episode-1"
    ]);
    expect(requests.every((request) => request.authorization === "Bearer memory-token")).toBe(true);
    expect(requests.find((request) => request.path === "/api/v1/panel/overview")?.timeZone)
      .toBe("+08:00");
    expect(requests.find((request) => request.path === "/api/v1/panel/items")?.userId)
      .toBe("account-user-1");
    expect(
      requests
        .filter((request) => requestBodySource(request.body) !== undefined)
        .map((request) => `${request.method} ${request.path}:${requestBodySource(request.body)}`)
    ).toEqual([
      "POST /api/v1/sessions/open:codex",
      "POST /api/v1/sessions/session-1/close:codex",
      "POST /api/v1/turns/start:codex",
      "POST /api/v1/turns/turn-1/complete:codex",
      "POST /api/v1/memory/search:codex",
      "POST /api/v1/memory/search:codex",
      "POST /api/v1/memory/add:codex",
      "DELETE /api/v1/memory/memory-1:codex"
    ]);
    expect(requests.find((request) => request.path === "/api/v1/admin/reload-config")?.body).toEqual({
      reason: "profile_switched"
    });
    expect(requests.find((request) => request.path === "/api/v1/memory/add")?.body).toMatchObject({
      content: "remember this",
      source: "codex"
    });
  });

  it("forwards memory log Agent filters to the Memory service", async () => {
    const requestUrls: URL[] = [];
    const baseUrl = await startServer(async (request, response) => {
      requestUrls.push(new URL(request.url ?? "/", "http://localhost"));
      sendJson(response, memoryApiLogsOutput());
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 0 });

    await client.memoryApiLogs({
      tools: ["memory_search"],
      sourceAgent: "cursor",
      limit: 20,
      offset: 0
    });
    await client.memoryApiLogs({
      tools: ["memory_search"],
      excludedSourceAgents: ["memmy-agent", "cursor"],
      limit: 20,
      offset: 0
    });

    expect(requestUrls[0]?.searchParams.get("tools")).toBe("memory_search");
    expect(requestUrls[0]?.searchParams.get("sourceAgent")).toBe("cursor");
    expect(requestUrls[1]?.searchParams.getAll("excludedSourceAgents")).toEqual(["memmy-agent", "cursor"]);
  });

  it("forwards L1 panel item Agent filters to the Memory service", async () => {
    const requestUrls: URL[] = [];
    const baseUrl = await startServer(async (request, response) => {
      requestUrls.push(new URL(request.url ?? "/", "http://localhost"));
      sendJson(response, panelItemsOutput());
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 0 });

    await client.panelItems({ layer: "L1", sourceAgent: "cursor", page: 2 });
    await client.panelItems({ layer: "L1", excludedSourceAgents: ["memmy-agent", "cursor"], page: 1 });

    expect(requestUrls[0]?.searchParams.get("layer")).toBe("L1");
    expect(requestUrls[0]?.searchParams.get("sourceAgent")).toBe("cursor");
    expect(requestUrls[0]?.searchParams.get("page")).toBe("2");
    expect(requestUrls[1]?.searchParams.getAll("excludedSourceAgents")).toEqual(["memmy-agent", "cursor"]);
  });

  it("limits worker requests to the scan's imported memories", async () => {
    let requestBody: unknown;
    const baseUrl = await startServer(async (request, response) => {
      requestBody = await readJson(request);
      sendJson(response, {
        leased: 0,
        succeeded: 0,
        failed: 0,
        jobs: [],
        embeddingRetries: { leased: 0, succeeded: 0, failed: 0, items: [] },
        changeSeq: 0,
        syncCursor: "cursor-0",
        serverTime: now()
      });
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 0 });

    await client.runWorker({ limit: 20, targetMemoryIds: ["memory-a", "memory-b"] });

    expect(requestBody).toEqual({
      limit: 20,
      targetMemoryIds: ["memory-a", "memory-b"]
    });
  });

  it("does not replay a worker request after a server failure", async () => {
    let calls = 0;
    const baseUrl = await startServer(async (_request, response) => {
      calls += 1;
      response.writeHead(500, { "content-type": "application/json" });
      response.end("{}");
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 3 });

    await expect(client.runWorker({ limit: 20 })).rejects.toThrow("memory layer 5xx");
    expect(calls).toBe(1);
  });

  it("retries 5xx responses and succeeds before max retries is exhausted", async () => {
    let calls = 0;
    const baseUrl = await startServer(async (_request, response) => {
      calls += 1;
      if (calls < 3) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end("{}");
        return;
      }

      sendJson(response, healthOutput());
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 3 });

    await expect(client.health()).resolves.toMatchObject({ ok: true });
    expect(calls).toBe(3);
  });

  it("does not repeat expensive panel reads after a 5xx response", async () => {
    let calls = 0;
    const baseUrl = await startServer(async (_request, response) => {
      calls += 1;
      response.writeHead(500, { "content-type": "application/json" });
      response.end("{}");
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 3 });

    await expect(client.panelOverview()).rejects.toMatchObject({ code: "memory_layer_unavailable" });
    await expect(client.panelAnalysis()).rejects.toMatchObject({ code: "memory_layer_unavailable" });
    expect(calls).toBe(2);
  });

  it("throws memory_layer_unavailable when 5xx retries are exhausted", async () => {
    let calls = 0;
    const baseUrl = await startServer(async (_request, response) => {
      calls += 1;
      response.writeHead(500, { "content-type": "application/json" });
      response.end("{}");
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 3 });

    await expect(client.health()).rejects.toMatchObject({
      code: "memory_layer_unavailable",
      status: 503
    });
    expect(calls).toBe(4);
  });

  it("does not retry 4xx responses and maps the API error body", async () => {
    let calls = 0;
    const baseUrl = await startServer(async (_request, response) => {
      calls += 1;
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "invalid_argument", message: "x", requestId: "req-1" } }));
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 3 });

    await expect(client.health()).rejects.toMatchObject({
      code: "invalid_argument",
      status: 400,
      message: "x",
      requestId: "req-1"
    });
    expect(calls).toBe(1);
  });

  it("downgrades unrecognized 4xx error bodies instead of leaking zod enum text", async () => {
    // The memory layer returns a code not in the local ApiErrorCode enum (and lacks a requestId):
    // the old implementation used strict parse to throw a ZodError → the upper-layer envelope passed "Invalid option: expected one of ..." through to the UI.
    const baseUrl = await startServer(async (_request, response) => {
      response.writeHead(422, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "memory_layer_specific_code", message: "上游原始细节" } }));
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 0 });

    const error = await client.health().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(MemoryLayerError);
    const memoryError = error as MemoryLayerError;
    expect(memoryError.code).toBe("internal");
    expect(memoryError.status).toBe(422);
    expect(memoryError.message).toBe("memory layer returned an unrecognized error response");
    // Never treat raw Zod validation text or raw upstream copy as the upper-layer-facing message.
    expect(memoryError.message).not.toMatch(/Invalid option/);
    expect(memoryError.message).not.toContain("上游原始细节");
  });

  it("downgrades malformed 5xx-shaped error bodies to memory_layer_unavailable", async () => {
    const baseUrl = await startServer(async (_request, response) => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "weird" } }));
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 0 });

    // 503 already throws memory_layer_unavailable in the 5xx branch; this confirms it is still a stable code.
    await expect(client.health()).rejects.toMatchObject({ code: "memory_layer_unavailable" });
  });

  it.each(["memory_starting", "memory_upgrading"] as const)(
    "preserves the structured startup 503 code %s",
    async (code) => {
      const baseUrl = await startServer(async (_request, response) => {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({
          error: { code, message: `Memory ${code}`, requestId: "memory-startup-1", retryable: true, phase: "migrate" }
        }));
      });
      const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 500, maxRetries: 0 });

      await expect(client.health()).rejects.toMatchObject({
        code,
        status: 503,
        requestId: "memory-startup-1"
      });
    }
  );

  it("throws MemoryLayerNetworkError for connection failures", async () => {
    const baseUrl = await startServer(async (_request, response) => {
      sendJson(response, healthOutput());
    });
    await closeServer();
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 100, maxRetries: 0 });

    await expect(client.health()).rejects.toBeInstanceOf(MemoryLayerNetworkError);
  });

  it("throws MemoryLayerError 503 for request timeouts", async () => {
    const baseUrl = await startServer(async () => {
      return undefined;
    });
    const client = createHttpMemoryClient({ baseUrl, token: "", timeoutMs: 50, maxRetries: 0 });

    await expect(client.health()).rejects.toBeInstanceOf(MemoryLayerError);
    await expect(client.health()).rejects.toMatchObject({
      code: "memory_layer_unavailable",
      status: 503
    });
  });
});

async function startServer(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Promise<string> {
  server = createServer((request, response) => {
    handler(request, response).catch((error: unknown) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : "server error" }));
    });
  });

  await new Promise<void>((resolve) => {
    server?.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("server did not bind a port");
  }

  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(): Promise<void> {
  const active = server;
  server = undefined;
  if (!active?.listening) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    active.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.method === "GET" || request.method === "HEAD") {
    return undefined;
  }

  let body = "";
  for await (const chunk of request) {
    body += String(chunk);
  }

  return body ? JSON.parse(body) : undefined;
}

function sendJson(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function requestBodySource(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const source = (body as Record<string, unknown>).source;
  return typeof source === "string" ? source : undefined;
}

function fixtureFor(method: string, path: string, body: unknown): unknown {
  if (method === "GET" && path === "/api/v1/health") return healthOutput();
  if (method === "POST" && path === "/api/v1/admin/reload-config") return reloadConfigOutput();
  if (method === "GET" && path === "/api/v1/admin/memory-token-budget") {
    return {
      dailyLimitM: 10,
      totalLimitM: 500,
      dailyUsed: 0,
      lifetimeUsed: 0,
      paused: false,
      trigger: null,
      nextLocalMidnightAt: now()
    };
  }
  if (method === "GET" && path === "/api/v1/admin/export") {
    return { manifest: { service: "memmy-memory-service" }, tables: {} };
  }
  if (method === "DELETE" && path === "/api/v1/admin/data") {
    return { ok: true, cleared: {}, clearedAt: now(), serverTime: now() };
  }
  if (method === "POST" && path === "/api/v1/sessions/open") return openSessionOutput();
  if (method === "POST" && path === "/api/v1/sessions/session-1/close") return closeSessionOutput();
  if (method === "POST" && path === "/api/v1/turns/start") return startTurnOutput(body);
  if (method === "POST" && path === "/api/v1/turns/turn-1/complete") return completeTurnOutput();
  if (method === "POST" && path === "/api/v1/memory/search") return searchOutput(body);
  if (method === "POST" && path === "/api/v1/models/embedding/infer") {
    return {
      embeddings: [[1, 0], [0, 1]],
      model: { provider: "local", model: "test-embedding", mode: "local", dimension: 2 }
    };
  }
  if (method === "POST" && path === "/api/v1/memory/add") return addMemoryOutput(body);
  if (method === "GET" && path === "/api/v1/memory/memory-1") return getMemoryOutput();
  if (method === "DELETE" && path === "/api/v1/memory/memory-1") return deleteMemoryOutput();
  if (method === "GET" && path === "/api/v1/memory/recalls/turn-1") {
    return {
      recallEventId: "recall-1",
      queryId: "turn-1",
      query: "remember",
      hits: [],
      diagnostics: {
        candidateMemoryIds: ["memory-1"],
        injectedMemoryIds: ["memory-1"],
        capture: { status: "completed" }
      },
      createdAt: now(),
      serverTime: now()
    };
  }
  if (method === "GET" && path === "/api/v1/memory/logs") return memoryApiLogsOutput();
  if (method === "GET" && path === "/api/v1/panel/overview") return panelOverviewOutput();
  if (method === "GET" && path === "/api/v1/panel/analysis") return panelAnalysisOutput();
  if (method === "GET" && path === "/api/v1/panel/items") return panelItemsOutput();
  if (method === "GET" && path === "/api/v1/panel/tasks") return panelTasksOutput();
  if (method === "DELETE" && path === "/api/v1/panel/tasks/episode-1") {
    return { ok: true, id: "episode-1", deletedMemoryIds: [], serverTime: now() };
  }

  throw new Error(`unexpected route ${method} ${path}`);
}

function healthOutput() {
  return {
    ok: true,
    version: "1.0.0",
    uptimeMs: 1,
    mode: "local",
    storage: { backend: "sqlite", schemaVersion: "3", ready: true },
    capabilities: { routes: ["/api/v1/health"], tools: [], memoryLayers: ["L1", "L2", "L3", "Skill"], supportsCli: true },
    models: modelStatuses(),
    serverTime: now()
  };
}

function reloadConfigOutput() {
  return {
    changed: true,
    requiresRestart: false,
    models: modelStatuses(),
    reloadedAt: now()
  };
}

function modelStatuses() {
  return {
    summary: { provider: "openai_compatible", model: "memory_summary", configured: true, remote: true, routing: "fixed" },
    evolution: { provider: "openai_compatible", model: "memory_evolution", configured: true, remote: true, routing: "follow" },
    embedding: { provider: "local", model: "hash-embedding-v1", configured: true, remote: false, mode: "local" }
  };
}

function openSessionOutput() {
  return { sessionId: "session-1", status: "open", episodeId: "episode-1", resumed: false, serverTime: now() };
}

function closeSessionOutput() {
  return { ok: true, sessionId: "session-1", status: "closed", closedEpisodeIds: ["episode-1"], serverTime: now() };
}

function startTurnOutput(body: unknown) {
  const input = body as { sessionId: string; turnId?: string };
  return {
    turnId: input.turnId ?? "turn-1",
    contextPacketId: "context-1",
    sessionId: input.sessionId,
    injectedContext: { markdown: "", sections: [] },
    searchEventId: "search-1",
    sourceMemoryIds: [],
    hits: [],
    status: [],
    serverTime: now()
  };
}

function completeTurnOutput() {
  return {
    turnId: "turn-1",
    sessionId: "session-1",
    l1MemoryId: "memory-1",
    l1MemoryIds: ["memory-1"],
    closedEpisodeIds: [],
    rawTurnId: "raw-1",
    episodeId: "episode-1",
    scheduledEvolution: false,
    jobs: [],
    changeSeq: 1,
    serverTime: now()
  };
}

function searchOutput(body: unknown) {
  const input = typeof body === "object" && body !== null ? body as { verbose?: boolean } : {};
  if (input.verbose !== true) {
    return { injectedContext: "" };
  }
  return {
    injectedContext: "",
    debug: {
      searchEventId: "search-1",
      hits: [],
      sourceMemoryIds: [],
      status: [],
      sections: [],
      serverTime: now()
    }
  };
}

function addMemoryOutput(body: unknown) {
  const input = body as { content: string; source?: string };
  return {
    id: "memory-1",
    kind: "trace",
    memoryLayer: "L1",
    status: "activated",
    title: input.content,
    summary: input.content,
    tags: input.source ? [input.source] : [],
    createdAt: now(),
    serverTime: now()
  };
}

function getMemoryOutput() {
  return {
    item: {
      id: "memory-1",
      kind: "trace",
      memoryLayer: "L1",
      status: "activated",
      title: "memory-1",
      summary: "",
      tags: ["codex"],
      createdAt: now(),
      updatedAt: now(),
      version: 1,
      body: "",
      sourceMemoryIds: [],
      metadata: { source: "codex" }
    },
    version: 1
  };
}

function deleteMemoryOutput() {
  return { ok: true, id: "memory-1", kind: "trace", status: "deleted", changeSeq: 2, syncCursor: "cursor-2", auditId: "audit-1", serverTime: now() };
}

/**
 * Builds a schema-valid empty Memory API logs response.
 *
 * @returns the empty log-list output.
 */
function memoryApiLogsOutput() {
  return { logs: [], total: 0, limit: 20, offset: 0, serverTime: now() };
}

function panelOverviewOutput() {
  return { counts: { memories: 0, userMemories: 0, skills: 0, experiences: 0, worldModels: 0 }, dailyActivity: panelDays(), sourceDistribution: [] };
}

function panelAnalysisOutput() {
  return {
    metrics: {
      avgRecallScore: 0,
      recallEvents: 0,
      activeSkills: 0,
      recentlyUsedSkills: 0,
      avgToolLatencyMs: 0,
      p95ToolLatencyMs: 0
    },
    dailyMemoryWrites: panelDays(),
    dailySkillEvolutions: panelDays(),
    toolLatency: { tools: [], series: [] }
  };
}

function panelItemsOutput() {
  return { items: [], page: 1, pageSize: 20, total: 0, totalPages: 1, hasNext: false, hasPrev: false, serverTime: now() };
}

function panelTasksOutput() {
  return { tasks: [], page: 1, pageSize: 20, total: 0, totalPages: 1, hasNext: false, hasPrev: false, serverTime: now() };
}

function now() {
  return "2026-05-29T10:00:00.000Z";
}

function panelDays() {
  return [
    "2026-05-23",
    "2026-05-24",
    "2026-05-25",
    "2026-05-26",
    "2026-05-27",
    "2026-05-28",
    "2026-05-29"
  ].map((date) => ({ date, count: 0 }));
}

function openSessionInput() {
  return { sessionId: "host-session-1", source: "codex" };
}

function closeSessionInput() {
  return { sessionId: "session-1", source: "codex" };
}

function startTurnInput() {
  return { turnId: "turn-1", sessionId: "session-1", query: "question", source: "codex" };
}

function completeTurnInput() {
  return { turnId: "turn-1", sessionId: "session-1", query: "question", answer: "answer", source: "codex" };
}

function searchInput() {
  return { query: "retry", source: "codex" };
}

function addMemoryInput() {
  return { content: "remember this", source: "codex" };
}

function panelItemsInput() {
  return { layer: "L1" as const, status: "activated" as const, page: 1 };
}
