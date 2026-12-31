import { localCalendarDate } from "@memmy/agent-source-core";
import { MEMORY_BYOK_BUDGET_KV_KEY } from "../src/service/memory-token-budget-ledger.js";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmbedder } from "../src/model/embedder.js";
import { MemoryDb } from "../src/storage/db.js";
import { DEFAULT_MEMMY_CONFIG, type Embedder, type MemoryRow } from "../src/index.js";
import { createMemoryHttpServer, closeMemoryHttpServer } from "../src/server/http.js";
import { rememberEmbeddingIdentity } from "../src/model/embedding-identity.js";
import { Repositories } from "../src/storage/repositories.js";
import { attachMemoryVector } from "../src/storage/memory-vector-state.js";
import { accountRuntimeConfig, byokRuntimeConfig, createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
afterEach(() => fixture.cleanup());
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const key = "embedding-provenance-upgrade:v1";
const identity = { provider: "openai_compatible", model: "current" } as const;
const at = "2026-10-01T00:00:00.000Z";
const vector = (n = 3) => Array.from({ length: n }, (_, i) => i === 0 ? 1 : 0);
function embedder(texts: string[] = []): Embedder {
  return {
    config: { ...DEFAULT_MEMMY_CONFIG.embedding, ...identity, extraBody: { dimensions: 3 } },
    isRemote: () => true,
    status: () => ({ ...identity, configured: true, remote: true }),
    embed: async input => { texts.push(...input); return input.map(() => vector()); },
    embedOne: async text => { texts.push(text); return vector(); }
  };
}
function record(id: string, layer: "L1" | "L2", feedback = false): MemoryRow {
  return {
    id, userId: "local-user", memoryLayer: layer, timeline: at, memoryType: "LongTermMemory",
    status: "activated", visibility: "private", memoryValue: `Original content ${id}`, tags: ["keep"],
    info: { summary: `Summary ${id}` }, version: 1, createdAt: at, updatedAt: at,
    properties: { internal_info: { memory_layer: layer,
      ...(feedback ? { source: "feedback.experience.v1" } : {}),
      ...(layer === "L1" ? { trace: { summary: `Summary ${id}`, agentText: `Action ${id}`, userText: "User task", tool_calls: [] } }
        : { policy: { title: id, trigger: "Original trigger", procedure: "Original procedure" } })
    } }
  };
}
function withVector(memory: MemoryRow, field: "vec" | "vec_summary" | "vec_action", model: string | null, n = 3) {
  return attachMemoryVector(memory, { vectorField: field, vector: vector(n), embeddingProvider: identity.provider, embeddingModel: model });
}
function setup(model = embedder()) {
  const result = fixture.createTestService({ embedder: model });
  return { ...result, repos: new Repositories(result.db.db), model };
}

async function feedbackSession(service: ReturnType<typeof setup>["service"]) {
  const session = service.openSession({ namespace: { source: "codex", profileId: "test", userId: "local-user" } });
  const turn = await service.completeTurn("positive-provenance", {
    sessionId: session.sessionId, query: "Parse SEC 13F issuer fields", answer: "Parsed and checked the issuer fields."
  });
  return { sessionId: session.sessionId, episodeId: turn.episodeId, l1MemoryId: turn.l1MemoryId,
    channel: "explicit" as const, polarity: "positive" as const, magnitude: 1,
    rationale: "Verifier feedback: passed. The SEC 13F parsing result is correct.", rawPayload: { source: "verifier", score: 1 } };
}

describe("PR689 feedback vector provenance", () => {
  it("makes new feedback immediately retrievable and preserves provenance on merge", async () => {
    const { service, repos } = setup();
    const request = await feedbackSession(service);
    await service.feedback(request);
    const first = repos.vectors.exportRows().find(row => row.vector_field === "vec")!;
    expect(first).toMatchObject({ embedding_provider: identity.provider, embedding_model: identity.model });
    const query = rememberEmbeddingIdentity(vector(), identity);
    expect(repos.memories.searchVectorIds(query, "vec").map(hit => hit.id)).toContain(first.memory_id);
    await service.feedback({ ...request, rationale: request.rationale + " Keep using this verified parsing procedure." });
    const rows = repos.vectors.exportRows().filter(row => row.vector_field === "vec");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ memory_id: first.memory_id, embedding_provider: identity.provider, embedding_model: identity.model });
    expect(repos.memories.searchVectorIds(query, "vec").map(hit => hit.id)).toContain(first.memory_id);
  });

  it("records the model that actually generated feedback during a settings switch", async () => {
    const model = embedder();
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    model.embedOne = async () => { entered(); await gate; return vector(); };
    const { service, repos } = setup(model);
    const pending = service.feedback(await feedbackSession(service));
    await started;
    model.config.model = "new-model";
    release(); await pending;
    expect(repos.vectors.exportRows().find(row => row.vector_field === "vec")).toMatchObject({ embedding_model: "current" });
    expect(repos.memories.searchVectorIds(rememberEmbeddingIdentity(vector(), { ...identity, model: "new-model" }), "vec")).toHaveLength(0);
  });
});

function riskRejected() {
  return Response.json({ code: "CREDIT_METER_UNAVAILABLE", message: "待结算风险额度已达上限，请稍后重试" }, { status: 503 });
}

describe("manual repair of rejected embeddings", () => {
  it.each(["recovered", "no-probe", "other-owner", "relaxed", "still-oversize", "uncertain", "remote-limit", "reserved"])(
    "respects the existing outcome across restart (%s)", async mode => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const config = accountRuntimeConfig();
      const local = mode === "relaxed" || mode === "still-oversize";
      config.embedding = { ...config.embedding, cache: false, extraBody: { dimensions: 3 }, maxInputBytes: local ? 3 : undefined };
      const first = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
      const runtime = new Repositories(first.db.db);
      runtime.memories.insert(record("manual", "L2"));
      const repair = async (service: typeof first.service) => {
        const request = await service.rebuildEmbeddings("repair");
        await service.runWorkerOnce(5);
        return service.embeddingMaintenanceProgress(request.runId);
      };
      let sends = 0;
      let denied = true;
      vi.stubGlobal("fetch", async (url: string | URL) => {
        if (!String(url).endsWith("/embeddings")) return Response.json({ choices: [{ message: { content: "ok" } }] });
        sends++;
        if (!denied) return Response.json({ data: [{ embedding: vector() }] });
        if (mode === "uncertain") return Response.json({}, { status: 503 });
        if (mode === "remote-limit") return Response.json({ code: "CONTEXT_LENGTH_EXCEEDED" }, { status: 400 });
        if (mode === "reserved") return Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
        return riskRejected();
      });
      await repair(first.service);
      if (mode === "reserved") {
        for (const wait of [30_000, 120_000]) {
          vi.setSystemTime(Date.now() + wait);
          await first.service.runWorkerOnce(5);
        }
        await first.service.embeddingMaintenanceProgress();
      }
      const before = local ? 0 : mode === "reserved" ? 3 : 1;
      expect(sends).toBe(before);
      const row = runtime.runtime.listEmbeddingRetries()[0]!;
      expect(row.status).toBe("failed");
      denied = false;
      vi.setSystemTime(Date.now() + 600_000);
      if (mode !== "no-probe") await first.service["llm"].complete([{ role: "user", content: "probe" }], { operation: "test" });
      const path = first.db.path;
      await first.service.stop();
      first.db.close();
      config.embedding.maxInputBytes = mode === "still-oversize" ? 4 : 12_000;
      if (mode === "other-owner") config.embedding.actualModelContext = { ...config.embedding.actualModelContext!, ownerAccountId: "different" };
      const db = new MemoryDb({ path });
      const service = fixture.createTestMemoryService({ db, mode: "dev", config, embedder: createEmbedder(config.embedding) });
      service.reconcileWorkerStartup();
      const result = await repair(service);
      const resumes = mode === "recovered" || mode === "relaxed";
      // A different account can run its own request without reopening the
      // rejected retry of the original account.
      const processes = resumes || mode === "other-owner";
      expect(result).toMatchObject({ updated: processes ? 1 : 0, failed: processes ? 0 : 1 });
      expect(sends).toBe(before + Number(processes));
      if (mode === "other-owner") {
        const jobs = new Repositories(db.db).runtime;
        expect(jobs.getEmbeddingRetry(row.id)).toEqual(row);
        expect(jobs.latestJobForTarget("manual", "embedding")?.status).toBe("succeeded");
      }
      expect(new Repositories(db.db).runtime.getEmbeddingRetry(row.id)?.status).toBe(resumes ? "succeeded" : "failed");
    }
  );
});

describe("upgrade dimension probe", () => {
  it.each(["uncertain", "reserved", "risk", "login", "oversize", "malformed", "success-after-reservation"])(
    "persists the %s outcome across restarts and progress reads", async mode => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const config = accountRuntimeConfig();
      config.embedding = { ...config.embedding, extraBody: undefined, cache: false,
        maxInputBytes: mode === "oversize" ? 3 : undefined };
      const path = join(fixture.createTestRoot(), "upgrade.sqlite");
      const sends: number[] = [];
      const vectors: number[] = [];
      vi.stubGlobal("fetch", async (_url: string | URL, options: RequestInit) => {
        const text = JSON.parse(String(options.body)).input[0];
        const seconds = (Date.now() - start) / 1000;
        if (text === "embedding compatibility check") {
          sends.push(seconds);
          if (mode === "uncertain") return Response.json({}, { status: 503 });
          if (mode === "malformed") return Response.json({});
          if (mode === "login" && seconds < 600) return Response.json({}, { status: 401 });
          if (mode === "risk") return riskRejected();
          if (mode === "reserved" || (mode === "success-after-reservation" && sends.length < 3)) {
            return Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
          }
        } else vectors.push(seconds);
        return Response.json({ data: [{ embedding: vector() }] });
      });
      for (const seconds of [0, 29, 30, 149, 150, 300, 599, 600, 900, 1200]) {
        vi.setSystemTime(start + seconds * 1000);
        if (seconds === 600 && mode === "login") config.embedding.apiKey = "renewed";
        if (seconds === 600 && mode === "oversize") config.embedding.maxInputBytes = 12_000;
        const db = new MemoryDb({ path });
        const service = fixture.createTestMemoryService({ db, mode: "dev", config, embedder: createEmbedder(config.embedding) });
        const repos = new Repositories(db.db);
        if (!seconds) repos.memories.insert(withVector(record("old", "L2", true), "vec", "legacy"));
        await service.runWorkerOnce(5);
        await service.embeddingMaintenanceProgress();
        if (seconds >= 150 && ["uncertain", "reserved", "malformed"].includes(mode)) {
          const state = repos.runtime.getKv(key)?.value as { completedAt?: string; nextAttemptAt?: number };
          expect(state.nextAttemptAt).toBeUndefined();
          expect(state.completedAt).toBeUndefined();
        }
        await service.stop();
        db.close();
      }
      expect(sends).toEqual(mode === "risk" ? [0, 600, 1200] : mode === "login" ? [0, 600] : mode === "oversize" ? [600]
        : mode.includes("reserv") ? [0, 30, 150] : [0]);
      expect(vectors).toEqual(mode === "success-after-reservation" ? [150] : ["oversize", "login"].includes(mode) ? [600] : []);
    }
  );

  it("reuses a confirmed dimension after a local read failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    config.embedding.cache = false;
    const { service, db } = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
    const repos = new Repositories(db.db);
    repos.memories.insert(withVector(record("old", "L2", true), "vec", "legacy"));
    const send = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ data: [{ embedding: vector() }] }));
    vi.stubGlobal("fetch", send);
    vi.spyOn(service["embeddingMaintenanceReader"], "readTargets").mockRejectedValueOnce(new Error("unavailable"));
    await service.runWorkerOnce(5);
    expect(send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 300_000);
    await service.runWorkerOnce(5);
    expect(send.mock.calls.map(([, options]) => JSON.parse(String(options.body)).input[0])
      .filter(text => text === "embedding compatibility check")).toHaveLength(1);
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ done: true, updated: 1 });
  });
});

describe("ordinary main and maintenance ownership", () => {
  it("keeps L1 action work separate while sharing the summary job", async () => {
    const texts: string[] = [];
    const { service, repos } = setup(embedder(texts));
    const memory = repos.memories.insert(withVector(record("split", "L1"), "vec_action", null));
    service["workerHandlers"].enqueueJob({ jobType: "embedding", targetMemoryId: memory.id, userId: memory.userId });
    const run = await service.rebuildEmbeddings("rebuild");
    await service.runWorkerOnce(10);
    await service.runWorkerOnce(10);
    expect(texts.sort()).toEqual(["Action split", expect.stringContaining("Summary split")]);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 2, failed: 0, done: true });
  });

  it("follows a BYOK main job handed off to a transient retry", async () => {
    const { service, repos, model } = setup();
    const memory = repos.memories.insert(record("fallback", "L2"));
    service["workerHandlers"].enqueueJob({ jobType: "embedding", targetMemoryId: memory.id, userId: memory.userId });
    const run = await service.rebuildEmbeddings("repair");
    vi.spyOn(model, "embed").mockRejectedValueOnce(new Error("temporary outage"));
    vi.spyOn(model, "embedOne").mockRejectedValueOnce(new Error("temporary outage"));
    await service.runWorkerOnce(1);
    expect(repos.runtime.listEmbeddingRetries()).toHaveLength(1);
    await service.runWorkerOnce(10);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
  });
});

describe("one-time upgrade repair", () => {
  it("repairs only existing bad action and feedback vectors, keeping healthy vectors and other fields", async () => {
    const texts: string[] = [];
    const { service, repos } = setup(embedder(texts));
    for (const [id, model, dim] of [["unknown", null, 3], ["old", "old-model", 3], ["wrong-dim", "current", 2]] as const) {
      repos.memories.insert(withVector(withVector(record(id, "L1"), "vec_summary", "current"), "vec_action", model, dim));
      repos.memories.insert(withVector(record(`feedback-${id}`, "L2", true), "vec", model, dim));
    }
    repos.memories.insert(withVector(withVector(record("healthy-action", "L1"), "vec_summary", "current"), "vec_action", "current"));
    repos.memories.insert(withVector(record("healthy-feedback", "L2", true), "vec", "current"));
    repos.memories.insert(withVector(record("no-action", "L1"), "vec_summary", "current"));
    repos.memories.insert(withVector(record("other-policy", "L2"), "vec", null));
    const before = repos.vectors.exportRows();
    const beforeMemory = repos.memories.get("unknown")!;
    await service.runWorkerOnce(200);
    const run = repos.runtime.getKv(key)!.value as any;
    expect(run.targets).toHaveLength(6);
    expect(run.targets.every((target: any) => target.result === "updated")).toBe(true);
    expect(run.completedAt).toBeTruthy();
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 6, failed: 0, done: true });
    const after = repos.vectors.exportRows();
    for (const row of before.filter(row => row.vector_field === "vec_summary" || /healthy|other-policy/.test(row.memory_id))) {
      expect(after.find(item => item.memory_id === row.memory_id && item.vector_field === row.vector_field)).toEqual(row);
    }
    expect(after.some(row => row.memory_id === "no-action" && row.vector_field === "vec_action")).toBe(false);
    const saved = repos.memories.get("unknown")!;
    expect(saved.properties).toEqual(beforeMemory.properties);
    expect(saved.memoryValue).toBe(beforeMemory.memoryValue);
    expect(saved.info).toEqual(beforeMemory.info);
    expect(texts.filter(text => text.startsWith("Action "))).toHaveLength(3);
    expect(texts).toHaveLength(6);
    expect(repos.memories.searchVectorIds(rememberEmbeddingIdentity(vector(), identity), "vec_action")).toHaveLength(4);
    expect(repos.memories.searchVectorIds(rememberEmbeddingIdentity(vector(), identity), "vec")).toHaveLength(4);
  });

  it("keeps separate summary/action targets in manual maintenance", async () => {
    const { service, repos } = setup();
    repos.memories.insert(withVector(record("both-fields", "L1"), "vec_action", null));
    const run = await service.rebuildEmbeddings("repair");
    expect(run.enqueued).toBe(2);
    await service.runWorkerOnce(200);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 2, failed: 0, done: true });
    expect(repos.vectors.exportRows().map(row => row.vector_field).sort()).toEqual(["vec_action", "vec_summary"]);
  });

  it("resumes only unfinished targets after restart, then never repeats after completion", async () => {
    const texts: string[] = [];
    const { service, repos, db, model } = setup(embedder(texts));
    for (let i = 0; i < 3; i++) repos.memories.insert(withVector(record(`legacy-${i}`, "L2", true), "vec", null));
    await service.runWorkerOnce(1);
    expect(texts).toHaveLength(1);
    const restarted = fixture.createTestMemoryService({ db, embedder: model });
    await restarted.runWorkerOnce(200);
    expect(texts).toHaveLength(3);
    const completed = repos.runtime.getKv(key)!;
    expect((completed.value as any).completedAt).toBeTruthy();
    const again = fixture.createTestMemoryService({ db, embedder: model });
    await again.runWorkerOnce(200);
    expect(texts).toHaveLength(3);
    expect(repos.runtime.getKv(key)).toEqual(completed);
  });

  it("keeps unavailable/failed repair durable and retries without a false completed marker", async () => {
    let configured = false, fail = true;
    const model = embedder();
    model.status = () => ({ ...identity, configured, remote: true });
    model.embed = async texts => { if (fail) throw new Error("synthetic model outage"); return texts.map(() => vector()); };
    model.embedOne = async () => { if (fail) throw new Error("synthetic model outage"); return vector(); };
    const { service, repos, db } = setup(model);
    repos.memories.insert(withVector(record("legacy", "L2", true), "vec", null));
    await service.runWorkerOnce(200);
    let run = repos.runtime.getKv(key)!.value as any;
    expect(run.completedAt).toBeUndefined();
    expect(run.error).toContain("unavailable");
    configured = true;
    repos.runtime.setKv(key, { ...run, nextAttemptAt: 1 });
    await service.runWorkerOnce(200);
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ updated: 0, retrying: 1, done: false });
    db.db.prepare("UPDATE embedding_retry_queue SET max_attempts = 2, next_attempt_at = 0").run();
    await service.runWorkerOnce(200);
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ updated: 0, failed: 1, done: false });
    run = repos.runtime.getKv(key)!.value as any;
    expect(run.completedAt).toBeUndefined();
    expect(run.nextAttemptAt).toBeGreaterThan(Date.now());
    fail = false;
    repos.runtime.setKv(key, { ...run, nextAttemptAt: 1 });
    const restarted = fixture.createTestMemoryService({ db, embedder: model });
    await restarted.runWorkerOnce(200);
    expect(await restarted.embeddingMaintenanceProgress()).toMatchObject({ updated: 1, failed: 0, done: true });
  });

  it("lets upgrade and manual repair track one queued feedback vector job", async () => {
    const inputs: string[] = [];
    const { service, repos } = setup(embedder(inputs));
    const memory = repos.memories.insert(withVector(record("pending-feedback", "L2", true), "vec", null));
    const job = service["workerHandlers"].enqueueJob({
      jobType: "embedding", targetMemoryId: memory.id, userId: memory.userId
    });
    const manual = await service.rebuildEmbeddings("repair");
    await service["embeddingMaintenance"]().resumeUpgrade();
    const upgrade = repos.runtime.getKv(key)!.value as { runId: string };
    expect(upgrade).toMatchObject({ targets: [{ queue: "main", jobId: job.id }] });
    expect(repos.runtime.listEmbeddingRetries()).toHaveLength(0);
    await service.runWorkerOnce(10);
    for (const runId of [manual.runId, upgrade.runId]) {
      expect(await service.embeddingMaintenanceProgress(runId)).toMatchObject({ updated: 1, failed: 0, done: true });
    }
    expect(inputs).toHaveLength(1);
  });

  it("checks actual dimensions when the model has no declared dimensions", async () => {
    const model = embedder(); model.config.extraBody = undefined;
    const { service, repos } = setup(model);
    repos.memories.insert(withVector(record("legacy", "L2", true), "vec", "current", 2));
    await service.runWorkerOnce(200);
    expect(repos.vectors.exportRows()[0]!.embedding_dim).toBe(3);
    expect((repos.runtime.getKv(key)!.value as any).completedAt).toBeTruthy();
  });

  it("automatically starts the upgrade in the production HTTP worker without a manual repair", async () => {
    const { service, repos, root } = setup();
    repos.memories.insert(withVector(record("legacy-startup", "L2", true), "vec", null));
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, configPath: join(root, "config.json"), workerStartupFallbackMs: 0 });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      await expect.poll(() => (repos.runtime.getKv(key)?.value as any)?.completedAt).toBeTruthy();
      expect(repos.vectors.exportRows()[0]).toMatchObject({ embedding_model: "current" });
    } finally { await closeMemoryHttpServer(server); }
  });

  it("wakes automatically at the persisted retry deadline after restarting an unavailable upgrade", async () => {
    const model = embedder();
    let configured = false;
    model.status = () => ({ ...identity, configured, remote: true });
    const { service, repos, db, root } = setup(model);
    repos.memories.insert(withVector(record("legacy-timer", "L2", true), "vec", null));
    await service.runWorkerOnce();
    const run = repos.runtime.getKv(key)!.value as any;
    expect(run.candidates).toHaveLength(1);
    const due = Date.now() + 150;
    repos.runtime.setKv(key, { ...run, nextAttemptAt: due });
    configured = true;
    const restarted = fixture.createTestMemoryService({ db, embedder: model });
    expect(restarted.nextWorkerRunAt()).toBe(due);
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service: restarted, configPath: join(root, "config.json"), workerStartupFallbackMs: 0 });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      await expect.poll(() => (repos.runtime.getKv(key)?.value as any)?.completedAt).toBeTruthy();
    } finally { await closeMemoryHttpServer(server); }
  });

  it("shares one upgrade plan across concurrent worker calls", async () => {
    const model = embedder(); model.config.extraBody = undefined;
    let calls = 0, release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    model.embedOne = async () => { calls++; entered(); await gate; return vector(); };
    const { service, repos } = setup(model);
    repos.memories.insert(withVector(record("legacy-concurrent", "L2", true), "vec", null));
    const first = service.runWorkerOnce();
    await started;
    const runId = (repos.runtime.getKv(key)!.value as any).runId;
    const second = service.runWorkerOnce();
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(repos.runtime.getKv(key)!.value).toMatchObject({ runId, completedAt: expect.any(String) });
  });

  it("regenerates changed feedback content instead of writing a stale upgrade vector", async () => {
    const model = embedder();
    const { service, repos } = setup(model);
    repos.memories.insert(withVector(record("legacy-edited", "L2", true), "vec", null));
    let edited = false;
    model.embed = async texts => {
      if (!edited) {
        edited = true;
        const memory = repos.memories.get("legacy-edited")!;
        repos.memories.update({ ...memory, memoryValue: "Revised content", properties: {
          ...memory.properties, internal_info: { ...memory.properties.internal_info,
            policy: { title: "Revised", trigger: "Revised trigger", procedure: "Revised procedure" } }
        } });
      }
      return texts.map(() => vector());
    };
    // Limit the first drain to the stale input so continuous refill cannot also
    // finish its replacement before the intermediate-state assertion.
    await service.runWorkerOnce(1);
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ done: false, updated: 0 });
    await service.runWorkerOnce();
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ done: true, updated: 1 });
  });

  it("finishes an empty upgrade without requiring a configured model or creating retries", async () => {
    const model = embedder(); model.status = () => ({ ...identity, configured: false, remote: true });
    const { service, repos } = setup(model);
    await service.runWorkerOnce();
    expect((repos.runtime.getKv(key)!.value as any).completedAt).toBeTruthy();
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ enqueued: 0, done: true });
  });


  it("schedules another round when the model changes during an upgrade job", async () => {
    const model = embedder();
    let changed = false;
    model.embed = async texts => {
      const generatedBy = { ...identity, model: model.config.model! };
      if (!changed) { model.config.model = "switched"; changed = true; }
      return texts.map(() => rememberEmbeddingIdentity(vector(), generatedBy));
    };
    const { service, repos } = setup(model);
    repos.memories.insert(withVector(record("legacy-switch", "L2", true), "vec", null));
    await service.runWorkerOnce();
    const run = repos.runtime.getKv(key)!.value as any;
    expect(run.completedAt).toBeUndefined();
    expect(run.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(service.nextWorkerRunAt()).toBeLessThanOrEqual(run.nextAttemptAt);
    repos.runtime.setKv(key, { ...run, nextAttemptAt: 1 });
    await service.runWorkerOnce();
    expect(repos.vectors.exportRows()[0]!.embedding_model).toBe("switched");
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ updated: 1, done: true });
  });

});

describe("automatic provenance repair budget gates", () => {
  function budgetSetup(kind: "local" | "account" | "byok", enabled = true) {
    const texts: string[] = [];
    const config = kind === "account" ? accountRuntimeConfig() : byokRuntimeConfig();
    config.tokenBudget = { dailyLimitM: 1, totalLimitM: 500 };
    config.algorithm = { ...config.algorithm, enableMemoryAdd: enabled };
    if (kind === "local") config.embedding.mode = "local";
    const model = embedder(texts);
    Object.assign(model.config, config.embedding, identity, { extraBody: { dimensions: 3 } });
    model.isRemote = () => kind !== "local";
    model.status = () => ({ ...identity, configured: true, remote: kind !== "local" });
    config.embedding = { ...model.config };
    const result = fixture.createTestService({ config, embedder: model });
    const repos = new Repositories(result.db.db);
    repos.runtime.setKv(MEMORY_BYOK_BUDGET_KV_KEY, {
      dailyUsed: 1_000_000, lifetimeUsed: 1_000_000, dailyDate: localCalendarDate()
    });
    repos.memories.insert(withVector(record("budget-action", "L1"), "vec_action", null));
    repos.memories.insert(withVector(record("budget-feedback", "L2", true), "vec", null));
    return { ...result, repos, model, config, texts };
  }

  it.each(["local", "account"] as const)("repairs historical vectors with %s embedding despite an exhausted BYOK budget", async kind => {
    const { service, repos, texts } = budgetSetup(kind);
    expect(service.isMemoryBudgetPaused()).toBe(true);
    await service.runWorkerOnce();
    expect(texts).toHaveLength(2);
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ updated: 2, done: true });
    const query = rememberEmbeddingIdentity(vector(), identity);
    expect(repos.memories.searchVectorIds(query, "vec_action").map(hit => hit.id)).toContain("budget-action");
    expect(repos.memories.searchVectorIds(query, "vec").map(hit => hit.id)).toContain("budget-feedback");
    await service.runWorkerOnce();
    expect(texts).toHaveLength(2);
  });

  it("holds budgeted embedding until its budget recovers", async () => {
    const { service, repos, texts } = budgetSetup("byok");
    await service.runWorkerOnce();
    expect(texts).toHaveLength(0);
    expect(repos.runtime.getKv(key)).toBeUndefined();
    repos.runtime.setKv(MEMORY_BYOK_BUDGET_KV_KEY, {
      dailyUsed: 0, lifetimeUsed: 1_000_000, dailyDate: localCalendarDate()
    });
    await service.runWorkerOnce();
    expect(texts).toHaveLength(2);
    expect(await service.embeddingMaintenanceProgress()).toMatchObject({ updated: 2, done: true });
  });

  it("keeps the local retry deadline after restart while the BYOK budget remains exhausted", async () => {
    const { service, repos, model, db, config, root, texts } = budgetSetup("local");
    model.status = () => ({ ...identity, configured: false, remote: false });
    await service.runWorkerOnce();
    const run = repos.runtime.getKv(key)?.value as any;
    expect(run?.candidates).toHaveLength(2);
    const due = Date.now() + 150;
    repos.runtime.setKv(key, { ...run, nextAttemptAt: due });
    model.status = () => ({ ...identity, configured: true, remote: false });
    const restarted = fixture.createTestMemoryService({ db, config, embedder: model });
    expect(restarted.nextWorkerRunAt()).toBe(due);
    const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service: restarted, configPath: join(root, "config.json"), workerStartupFallbackMs: 0 });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      await expect.poll(() => (repos.runtime.getKv(key)?.value as any)?.completedAt).toBeTruthy();
      expect(texts).toHaveLength(2);
    } finally { await closeMemoryHttpServer(server); }
  });

  it("does not start or schedule automatic repair when memory writes are disabled", async () => {
    const { service, repos, texts } = budgetSetup("local", false);
    await service.runWorkerOnce();
    expect(texts).toHaveLength(0);
    expect(repos.runtime.getKv(key)).toBeUndefined();
    repos.runtime.setKv(key, { nextAttemptAt: Date.now() + 1000 });
    expect(service.nextWorkerRunAt()).toBeUndefined();
  });
});

describe("Viewer maintenance dimension probe", () => {
  it.each(["uncertain", "reserved", "success", "byok"] as const)(
    "reuses the settled %s probe per destination across restarts without polling writes", async mode => {
      const config = mode === "byok" ? byokRuntimeConfig() : accountRuntimeConfig();
      config.embedding = { ...config.embedding, cache: false, maxRetries: 0 };
      const first = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
      const sends: string[] = [];
      let recovered = false;
      vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
        if (!String(url).endsWith("/embeddings")) return Response.json({ choices: [{ message: { content: "ok" } }] });
        const model = JSON.parse(String(init.body)).model as string;
        sends.push(model);
        if (recovered || mode === "success") return Response.json({ data: [{ embedding: vector() }] });
        if (mode === "reserved") return Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
        return Response.json({ error: { message: "sensitive provider detail" } }, { status: 503 });
      });
      const expected = mode === "success" ? 3 : 0;
      const original = config.embedding.model;
      await Promise.all([first.service.embeddingMaintenanceStats(), first.service.embeddingMaintenanceStats()]);
      config.embedding.model = "second";
      await first.service.embeddingMaintenanceStats();
      config.embedding.model = original;
      config.embedding.apiKey = "refreshed";
      config.embedding.maxInputBytes = 3000;
      expect((await first.service.embeddingMaintenanceStats()).dimension).toBe(expected);
      expect(sends).toEqual([original, "second"]);
      const path = join(first.root, "reopened.sqlite");
      await first.db.db.backup(path);
      const db = new MemoryDb({ path });
      const reopened = fixture.createTestMemoryService({ config, db, mode: "dev", embedder: createEmbedder(config.embedding) });
      const changes = () => db.db.prepare("SELECT total_changes() AS n").get();
      const before = changes();
      for (let i = 0; i < 8; i++) expect((await reopened.embeddingMaintenanceStats()).dimension).toBe(expected);
      expect(changes()).toEqual(before);
      expect(sends).toEqual([original, "second"]);
      const history = new Repositories(db.db).runtime.listKv("embedding-probe:");
      expect(history).toHaveLength(2);
      expect(JSON.stringify(history)).not.toMatch(/sensitive provider detail|refreshed|cloud-uuid|connectivity test/);
      recovered = true;
      await reopened.rebuildEmbeddings("repair");
      expect((await reopened.embeddingMaintenanceStats()).dimension).toBe(3);
      expect(sends).toHaveLength(mode === "success" ? 2 : 3);
    });

  it("does not persist an account hold that stopped the probe before dispatch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    const { service, db } = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
    let sends = 0;
    vi.stubGlobal("fetch", async (url: string | URL) => {
      if (!String(url).endsWith("/embeddings")) return riskRejected();
      sends++;
      return Response.json({ data: [{ embedding: vector() }] });
    });
    await expect(service["llm"].complete([{ role: "user", content: "test" }], { operation: "test" })).rejects.toThrow();
    expect((await service.embeddingMaintenanceStats()).dimension).toBe(0);
    expect(sends).toBe(0);
    expect(new Repositories(db.db).runtime.listKv("embedding-probe:")).toHaveLength(0);
    vi.setSystemTime(Date.now() + 600_000);
    expect((await service.embeddingMaintenanceStats()).dimension).toBe(3);
    expect(sends).toBe(1);
  });

  it.each(["uncertain", "reserved", "success", "configured"])(
    "does not dispatch again on refresh or reopening the panel (%s)", async mode => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const config = accountRuntimeConfig();
      config.embedding.cache = false;
      if (mode === "configured") config.embedding.extraBody = { dimensions: 3 };
      const { service } = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
      const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service });
      const local = globalThis.fetch;
      let sends = 0;
      vi.stubGlobal("fetch", async (url: string | URL) => {
        if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
        sends++;
        if (mode === "reserved") return Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
        if (mode === "uncertain") return Response.json({}, { status: 503 });
        return Response.json({ data: [{ embedding: vector() }] });
      });
      try {
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("No local port");
        for (const seconds of [0, 5, 10, 15, 20, 25, 30, 35, 150, 600]) {
          vi.setSystemTime(start + seconds * 1000);
          const response = await local(`http://127.0.0.1:${address.port}/api/v1/embeddings/maintenance`,
            { headers: { "x-memmy-viewer": "1" } });
          expect(response.status).toBe(200);
          const stats = await response.json();
          if (mode === "uncertain" || mode === "reserved") expect(stats.dimensionError).toBeTruthy();
          else expect(stats.dimension).toBe(3);
        }
        expect(sends).toBe(mode === "configured" ? 0 : 1);
      } finally {
        await closeMemoryHttpServer(server);
      }
    }
  );

  it.each(["model", "account", "repair", "test"])("allows a fresh probe on %s and reuses success", async action => {
    const config = accountRuntimeConfig();
    const model = embedder();
    Object.assign(model.config, config.embedding, { extraBody: undefined });
    const probe = vi.spyOn(model, "embedOne").mockRejectedValueOnce(new Error("probe failed"));
    const { service } = fixture.createTestService({ config, embedder: model });
    vi.stubGlobal("fetch", async () => Response.json({ choices: [{ message: { content: "ok" } }] }));
    expect(await service.embeddingMaintenanceStats()).toMatchObject({ dimensionError: "probe failed" });
    model.config.apiKey = "refreshed";
    expect(await service.embeddingMaintenanceStats()).toMatchObject({ dimensionError: "probe failed" });
    if (action === "model") model.config.model = "other-model";
    if (action === "account") model.config.actualModelContext = { ...model.config.actualModelContext!, ownerAccountId: "other" };
    if (action === "repair") await Promise.all([service.rebuildEmbeddings("repair"), service.rebuildEmbeddings("repair")]);
    if (action === "test") expect((await service.testModels()).models.embedding.ok).toBe(true);
    expect(await service.embeddingMaintenanceStats()).toMatchObject({ dimension: 3 });
    expect(await service.embeddingMaintenanceStats()).toMatchObject({ dimension: 3 });
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
