import { AsyncLocalStorage } from "node:async_hooks";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHttpServer, type LlmClient, type LlmCompletionOptions, type LlmMessage } from "../src/index.js";
import { RETRIEVAL_QUERY_EXTRACT_PROMPT } from "../src/algorithm/plugin-algorithms.js";
import { interactiveModelSignal, interactiveWorkBudget, RETRIEVAL_BUDGET_HEADER } from "../src/model/request-scope.js";
import { Repositories } from "../src/storage/repositories.js";
import { closeMemoryHttpServer } from "../src/server/http.js";
import { addAgentSourceImport, createBatchReflectionLlm, createMemoryServiceFixture, LEGACY_TEST_CONFIG } from "./fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
const servers: Server[] = [];
const namespace = { source: "codex", profileId: "continuous-http", userId: "continuous-http-user" };
beforeEach(() => {
  vi.stubEnv("MEMMY_HOME", fixture.createTestRoot("continuous-http-memory-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeMemoryHttpServer));
  await fixture.cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs();
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected local TCP address");
  return `http://127.0.0.1:${address.port}`;
}
async function post(base: string, path: string, body: unknown) {
  return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function waitFor(check: () => boolean, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for continuous worker progress");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
function controlledCloudLlm(): LlmClient {
  const base = createBatchReflectionLlm([], "Controlled cloud summary");
  return {
    ...base,
    config: { ...base.config, provider: "openai_compatible", endpoint: "https://controlled-cloud.invalid/v1", model: "controlled-cloud-model" },
    status: () => ({ provider: "openai_compatible", model: "controlled-cloud-model", configured: true, remote: true })
  };
}

// Actual HTTP auto scheduling, MemoryService, SQLite and default provider caps.
// The model is an in-process substitute: no network model or desktop data.
describe("HTTP automatic continuous admission", () => {
  it("continues after fast imports and embedding finish while the first cloud summary is still slow", async () => {
    const gate = deferred(), context = new AsyncLocalStorage<string>();
    const llm = controlledCloudLlm(), complete = llm.completeJson.bind(llm);
    let slowId = "", active = 0, peak = 0, maximumLeased = 0;
    const summaryStarted: string[] = [];
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      active++; peak = Math.max(peak, active);
      try { if (context.getStore() === slowId) await gate.promise; return await complete<T>(messages, options); }
      finally { active--; }
    };
    const { service, db } = fixture.createTestService({ llm, skillLlm: llm });
    const targets = Array.from({ length: 8 }, (_, i) => addAgentSourceImport(service, namespace, `cloud import ${i}`, `continuous-cloud-${i}`).id);
    slowId = targets[0]!;
    const internal = service as unknown as { workerRunner: { deps: { jobHandlers: { processJob: (job: { jobType: string; targetMemoryId?: string }) => Promise<void> } } } };
    const handlers = internal.workerRunner.deps.jobHandlers, original = handlers.processJob.bind(handlers);
    handlers.processJob = job => {
      if (job.jobType === "import_summary") summaryStarted.push(job.targetMemoryId!);
      const leased = (db.db.prepare("SELECT COUNT(*) AS n FROM evolution_jobs WHERE status='leased'").get() as { n: number }).n;
      maximumLeased = Math.max(maximumLeased, leased);
      return context.run(job.targetMemoryId ?? "", () => original(job));
    };
    const base = await listen(createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 }));
    try {
      expect((await post(base, "/api/v1/worker/import-summaries/enqueue", { memoryIds: targets })).status).toBe(200);
      await waitFor(() => summaryStarted.includes(targets[4]!));
      expect(service.memoryProcessingStatus([slowId], { namespace }).items[0]?.state).toBe("summarizing");
      expect(active).toBeGreaterThanOrEqual(1);
      expect(peak).toBe(2);
      expect(maximumLeased).toBeLessThanOrEqual(4);
    } finally { gate.resolve(); }
    await waitFor(() => targets.every(id => service.memoryProcessingStatus([id], { namespace }).items[0]?.state === "ready"));
  });

  it("preserves the manual HTTP budget and target filter without turning it into an automatic drain", async () => {
    const { service, db } = fixture.createTestService({ llm: controlledCloudLlm() });
    const targets = Array.from({ length: 3 }, (_, i) => addAgentSourceImport(service, namespace, `manual target ${i}`, `manual-bound-${i}`).id);
    const base = await listen(createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 }));
    const response = await post(base, "/api/v1/worker/run", { limit: 1, targetMemoryIds: [targets[1]] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ leased: 1, succeeded: 1, embeddingRetries: { leased: 0 } });
    const rows = db.db.prepare("SELECT target_memory_id,status,attempts FROM evolution_jobs WHERE job_type='import_summary' ORDER BY enqueue_seq").all();
    expect(rows).toEqual([
      { target_memory_id: targets[0], status: "queued", attempts: 0 },
      { target_memory_id: targets[1], status: "succeeded", attempts: 1 },
      { target_memory_id: targets[2], status: "queued", attempts: 0 }
    ]);
    expect((db.db.prepare("SELECT COUNT(*) AS n FROM evolution_jobs WHERE status='leased'").get() as { n: number }).n).toBe(0);
  });

  it("stops automatic admission on HTTP shutdown while allowing admitted cloud requests to finish", async () => {
    const gate = deferred(), llm = controlledCloudLlm(), complete = llm.completeJson.bind(llm);
    let active = 0;
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      active++;
      try { await gate.promise; return await complete<T>(messages, options); } finally { active--; }
    };
    const { service, db } = fixture.createTestService({ llm, skillLlm: llm });
    const targets = Array.from({ length: 3 }, (_, i) => addAgentSourceImport(service, namespace, `shutdown import ${i}`, `continuous-stop-${i}`).id);
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 });
    const base = await listen(server);
    let closed = false, closing: Promise<void> | undefined;
    try {
      await post(base, "/api/v1/worker/import-summaries/enqueue", { memoryIds: targets });
      await waitFor(() => active === 2);
      closing = closeMemoryHttpServer(server).then(() => { closed = true; });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(closed).toBe(false);
    } finally { gate.resolve(); await closing; }
    expect(closed).toBe(true);
    expect(active).toBe(0);
    const rows = db.db.prepare("SELECT status,attempts,lease_token FROM evolution_jobs WHERE job_type='import_summary' ORDER BY enqueue_seq").all();
    expect(rows).toEqual([
      { status: "succeeded", attempts: 1, lease_token: null },
      { status: "succeeded", attempts: 1, lease_token: null },
      { status: "queued", attempts: 0, lease_token: null }
    ]);
    expect((db.db.prepare("SELECT COUNT(*) AS n FROM evolution_jobs WHERE status='leased'").get() as { n: number }).n).toBe(0);
  });
});

describe("interactive HTTP recall with ongoing worker jobs", () => {
  const identifier = "AB-20261030-419";
  const extractOperation = `retrieval.${RETRIEVAL_QUERY_EXTRACT_PROMPT.id}.v${RETRIEVAL_QUERY_EXTRACT_PROMPT.version}`;
  const config = { ...LEGACY_TEST_CONFIG, algorithm: { ...LEGACY_TEST_CONFIG.algorithm,
    retrieval: { ...LEGACY_TEST_CONFIG.algorithm.retrieval, llmFilterEnabled: false, tier2TopK: 10, keywordTopK: 10 }
  } };

  function insertOrders(repos: Repositories) {
    const insert = (id: string, order: string, at: string) => {
      const summary = "订单 金额";
      const userText = `查询订单 ${order} 的金额`;
      repos.memories.insert({
        id, timeline: at, createdAt: at, updatedAt: at, userId: namespace.userId,
        memoryType: "LongTermMemory", memoryLayer: "L1", visibility: "private", status: "activated",
        memoryKey: id, memoryValue: `${summary}\n${userText}\n已付款`, tags: [], info: {}, version: 1,
        properties: { internal_info: { memory_layer: "L1", memory_kind: "trace", trace: {
          key: id, ts: Date.parse(at), summary, userText, agentText: "已付款",
          tool_calls: [], value: 0.5, priority: 0.5
        } } }
      });
    };
    insert("trace_old_order", identifier, "2026-10-01T00:00:00Z");
    for (let index = 0; index < 40; index++) {
      insert(`trace_recent_order_${index}`, `CD-20261031-${index}`, `2026-10-20T00:00:${String(index).padStart(2, "0")}Z`);
    }
  }

  it.each(["search", "turn start"] as const)("recalls the older exact record via %s while two cloud summary jobs are blocked", async entry => {
    const llm = controlledCloudLlm(), workerGate = deferred();
    const complete = llm.completeJson.bind(llm);
    let runningWorkers = 0;
    const extraction: Array<{ activeWorkers: number; interactive: boolean }> = [];
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      if (options.operation === extractOperation) {
        extraction.push({ activeWorkers: runningWorkers, interactive: interactiveModelSignal()?.aborted === false });
        return { queryVecText: "订单金额", keywords: ["订单", "金额"] } as unknown as T;
      }
      expect(interactiveModelSignal()).toBeUndefined();
      runningWorkers++;
      try {
        await workerGate.promise;
        return await complete<T>(messages, options);
      } finally { runningWorkers--; }
    };
    const { service, db } = fixture.createTestService({ llm, config });
    const targets = Array.from({ length: 2 }, (_, index) =>
      addAgentSourceImport(service, namespace, `Import background note ${index}`, `retrieval-lane-${index}`).id);
    const repos = new Repositories(db.db);
    insertOrders(repos);
    const base = await listen(createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 }));
    try {
      const session = await post(base, "/api/v1/sessions/open", { namespace: { ...namespace, sessionKey: "order-recall" } });
      expect(session.status).toBe(200);
      const { sessionId } = await session.json() as { sessionId: string };
      expect((await post(base, "/api/v1/worker/import-summaries/enqueue", { memoryIds: targets })).status).toBe(200);
      await waitFor(() => runningWorkers === 2);
      const started = performance.now();
      const response = entry === "search"
        ? await post(base, "/api/v1/memory/search", {
            namespace, sessionId, query: `请查订单 ${identifier} 的金额`, layers: ["L1"], verbose: true, limit: 5
          })
        : await post(base, "/api/v1/turns/start", {
            namespace, sessionId, turnId: "order-turn", layers: ["L1"],
            query: `请查旧订单的金额。${"这是订单付款相关背景。".repeat(80)} 编号 ${identifier} ${"这是订单付款相关背景。".repeat(80)}`
          });
      expect(response.status).toBe(200);
      const result = await response.json() as { debug?: { hits: Array<{ id: string }> }; hits?: Array<{ id: string }> };
      expect((result.debug?.hits ?? result.hits)?.map(hit => hit.id)).toContain("trace_old_order");
      expect(extraction).toEqual([{ activeWorkers: 2, interactive: true }]);
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(runningWorkers).toBe(2);
    } finally { workerGate.resolve(); }
    await waitFor(() => targets.every(id => service.memoryProcessingStatus([id], { namespace }).items[0]?.state === "ready"));
  });

  it.each(["/api/v1/memory/search", "/api/v1/turns/start"])("keeps the deadline error while %s waits to write", async path => {
    const { service } = fixture.createTestService({ config });
    const base = await listen(createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 }));
    const session = await post(base, "/api/v1/sessions/open", { namespace: { ...namespace, sessionKey: "write-wait" } });
    const { sessionId } = await session.json() as { sessionId: string };
    const body = { namespace, sessionId, query: "查一下订单金额", turnId: "blocked-write" };
    const held = deferred(), release = deferred();
    const writing = service.withForegroundWrite(async () => { held.resolve(); await release.promise; });
    await held.promise;
    try {
      const result = await fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json", [RETRIEVAL_BUDGET_HEADER]: "200" },
        body: JSON.stringify(body)
      });
      expect(result.status).toBe(504);
      expect(await result.json()).toMatchObject({ error: { code: "memory_retrieval_deadline_exceeded" } });
    } finally {
      release.resolve();
      await writing;
    }
    expect((await post(base, path, body)).status).toBe(200);
  });

  it("uses the shorter HTTP budget when the configured ceiling exceeds eight seconds", async () => {
    vi.stubEnv("MEMMY_INTERACTIVE_RETRIEVAL_TIMEOUT_MS", "12000");
    const llm = controlledCloudLlm();
    let remaining = 0;
    llm.completeJson = async <T extends Record<string, unknown>>() => {
      remaining = interactiveWorkBudget(30_000).deadlineAt - Date.now();
      return { queryVecText: "订单金额", keywords: ["订单", "金额"] } as unknown as T;
    };
    const { service, db } = fixture.createTestService({ llm, config });
    insertOrders(new Repositories(db.db));
    const base = await listen(createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 }));
    const response = await fetch(base + "/api/v1/memory/search", {
      method: "POST", headers: { "content-type": "application/json", [RETRIEVAL_BUDGET_HEADER]: "10000" },
      body: JSON.stringify({ namespace, query: identifier, layers: ["L1"] })
    });
    expect(response.status).toBe(200);
    expect(remaining).toBeGreaterThan(8_000);
    expect(remaining).toBeLessThanOrEqual(10_000);
  });

  it.each(["disconnect", "budget"] as const)("propagates the HTTP %s to the active model call", async mode => {
    const llm = controlledCloudLlm();
    const entered = deferred(), modelCanceled = deferred();
    const abort = new AbortController();
    let reason: unknown;
    llm.completeJson = async () => {
      const signal = interactiveModelSignal()!;
      signal.throwIfAborted();
      entered.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => {
        reason = signal.reason;
        modelCanceled.resolve();
        reject(reason);
      }, { once: true }));
    };
    const { service, db } = fixture.createTestService({ llm, config });
    insertOrders(new Repositories(db.db));
    const base = await listen(createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 60_000 }));
    const result = fetch(`${base}/api/v1/memory/search`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(mode === "budget" ? { [RETRIEVAL_BUDGET_HEADER]: "300" } : {}) },
      body: JSON.stringify({ namespace, query: identifier, layers: ["L1"], verbose: true }),
      signal: abort.signal
    }).catch(error => error);
    try {
      await entered.promise;
      if (mode === "disconnect") abort.abort();
      await modelCanceled.promise;
      expect(reason).toMatchObject({ name: mode === "budget" ? "TimeoutError" : "AbortError" });
      const response = await result;
      if (mode === "budget") {
        expect(response.status).toBe(504);
        expect(await response.json()).toMatchObject({
          error: { code: "memory_retrieval_deadline_exceeded", message: "Memory retrieval deadline exceeded" }
        });
      } else expect(response).toMatchObject({ name: "AbortError" });
    } finally { abort.abort(); await result; }
  });
});
