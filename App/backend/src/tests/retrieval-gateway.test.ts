import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createLocalApiServer } from "../adapters/inbound/local-api/server.js";
import { createHttpMemoryClient } from "../adapters/outbound/memory-client/http-memory-client.js";
import type { IdempotencyStore } from "../infrastructure/idempotency-store/index.js";
import type { AppStateStore } from "../infrastructure/app-state-store/index.js";
import { createPermissionManager } from "../permission/index.js";
import type { BackendServices } from "../services/index.js";
import { createProgressBus } from "../services/progress-bus.js";
import { createSearchService } from "../services/search-service.js";
import { createTurnService } from "../services/turn-service.js";

const payload = { sessionId: "session-1", query: "question", source: "codex" };

describe.each(["/api/v1/memory/search", "/api/v1/turns/start"])("%s retrieval context", url => {
  const headers = { "x-memmy-local-token": "test-token", "content-type": "application/json" };
  const budget = "x-memmy-retrieval-budget-ms";
  function gateway(fetchImpl: typeof fetch) {
    const memoryClient = createHttpMemoryClient({
      baseUrl: "http://memory.test", token: "", timeoutMs: 12_000, maxRetries: 1
    }, { fetchImpl });
    const outbound = vi.spyOn(memoryClient, url.endsWith("/search") ? "search" : "startTurn");
    const app = createLocalApiServer({
      composioMcpToken: "test-mcp",
      permissionManager: createPermissionManager({ runtimeToken: "test-token", appStateStore: {} as AppStateStore }),
      services: {
        progressBus: createProgressBus(),
        search: createSearchService({ memoryClient }),
        turn: createTurnService({ memoryClient, idempotencyStore: {} as IdempotencyStore })
      } as BackendServices
    });
    onTestFinished(async () => { await app.close(); });
    return { app, outbound };
  }

  it("shares a short inbound budget across dispatch and backoff, including an expired caller", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}, { status: 503 }));
    const { app } = gateway(fetchImpl);
    for (const ms of ["0", "80"]) {
      const result = await app.inject({ method: "POST", url, headers: { ...headers, [budget]: ms }, payload });
      expect(result.statusCode).toBe(504);
      expect(result.json().error.code).toBe("memory_retrieval_deadline_exceeded");
      expect(fetchImpl).toHaveBeenCalledTimes(ms === "0" ? 0 : 1);
    }
    const forwarded = Number(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get(budget));
    expect(forwarded).toBeGreaterThan(0);
    expect(forwarded).toBeLessThanOrEqual(80);
  });

  it.each([
    ["11000", "30000", 11_000],
    ["30000", "30000", 12_000],
    ["30000", "9000", 9_000]
  ] as const)("bounds the forwarded budget for setting %s and caller %s", async (setting, caller, limit) => {
    vi.stubEnv("MEMMY_INTERACTIVE_RETRIEVAL_TIMEOUT_MS", setting);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      error: { code: "memory_retrieval_deadline_exceeded", message: "deadline" }
    }, { status: 504 }));
    const { app } = gateway(fetchImpl);
    const result = await app.inject({ method: "POST", url, headers: { ...headers, [budget]: caller }, payload });
    expect(result.statusCode).toBe(504);
    const forwarded = Number(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get(budget));
    expect(forwarded).toBeGreaterThan(8_000);
    expect(forwarded).toBeLessThanOrEqual(limit);
  });

  it("never extends the cap for malformed or oversized budgets", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      error: { code: "memory_retrieval_deadline_exceeded", message: "deadline" }
    }, { status: 504 }));
    const { app } = gateway(fetchImpl);
    for (const ms of ["80oops", "20000"]) {
      const result = await app.inject({ method: "POST", url, headers: { ...headers, [budget]: ms }, payload });
      expect(result.statusCode).toBe(504);
      const forwarded = Number(new Headers(fetchImpl.mock.calls.at(-1)?.[1]?.headers).get(budget));
      expect(forwarded).toBeGreaterThan(80);
      expect(forwarded).toBeLessThanOrEqual(8_000);
      expect(result.headers["access-control-allow-headers"]).toContain(budget);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("aborts an active fetch on socket close even if the transport then reports 503", async () => {
    let entered!: (signal: AbortSignal) => void, release!: () => void, closed!: () => void;
    const active = new Promise<AbortSignal>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const disconnected = new Promise<void>(resolve => { closed = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      entered(init!.signal!);
      await gate;
      return Response.json({}, { status: 503 });
    });
    const { app, outbound } = gateway(fetchImpl);
    app.server.once("request", (_request, reply) => reply.once("close", closed));
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const caller = new AbortController();
    const response = fetch(address + url, {
      method: "POST", headers, body: JSON.stringify(payload), signal: caller.signal
    }).catch(error => error);
    try {
      const signal = await active;
      caller.abort();
      await disconnected;
      expect(signal.aborted).toBe(true);
    } finally {
      release();
      await response;
    }
    // The caller may finish before the gateway retry loop settles.
    await expect(outbound.mock.results[0]!.value).rejects.toBeDefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
