import "../../fixtures/isolated-user-home.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDb, type MemoryRow } from "../../../src/index.js";
import { embeddingTextForMemory } from "../../../src/service/embedding/embedding-pipeline.js";
import { l2VectorCacheKey } from "../../../src/service/embedding/l2-vector-cache.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { accountRuntimeConfig, byokRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await fixture.cleanup();
});

function setup(layer: "L1" | "L2" | "L3" = "L3", text = "Check the diff") {
  vi.useFakeTimers({ toFake: ["Date"] });
  const config = accountRuntimeConfig();
  config.embedding = { ...config.embedding, extraBody: { dimensions: 2 }, cache: false };
  const configLoader = () => ({ config });
  const first = fixture.createTestService({ config, configLoader, embedder: createEmbedder(config.embedding) });
  const repos = new Repositories(first.db.db);
  const at = new Date().toISOString();
  const internal = {
    L1: { memory_kind: "work_memory", work_topic: "Review", requirement: text, reason: "Safety" },
    L2: { memory_kind: "policy", policy: { title: "Review", trigger: "PR", procedure: text,
      verification: "Tests", boundary: "Scoped" } },
    L3: { memory_kind: "world_model", world_model: { title: "Review", domain_key: "engineering|database",
      domain_tags: ["sqlite"], summary: "Check the diff", body: "Database changes",
      structure: { environment: [], inference: [], constraints: [] } } }
  } as const;
  const memory = repos.memories.insert({
    id: "target", userId: "__memmy_device_memory__", memoryLayer: layer, version: 1,
    memoryType: layer === "L1" ? "TraceMemory" : "LongTermMemory", timeline: at, createdAt: at, updatedAt: at,
    memoryValue: "Raw content", info: {}, status: "activated", visibility: "private", tags: [],
    properties: { internal_info: { memory_layer: layer, ...internal[layer] } }
  } satisfies MemoryRow);
  const { id, userId } = memory;
  const queue = () => {
    if (layer === "L3") first.service.reconcileWorkerStartup();
    else first.service["workerHandlers"].enqueueJob({
      jobType: "embedding", userId, targetMemoryId: id, createdAt: at,
      payload: layer === "L1" ? { reason: "work_memory.updated", contentHash: memory.contentHash }
        : { reason: "unified_l2.created" }
    });
    return repos.runtime.getPendingJob(id, "embedding");
  };
  const drain = (service = first.service, limit = 10) => service.runWorkerOnce(limit, { targetMemoryIds: [id] });
  const reopen = async () => {
    const path = first.root + "/restart.sqlite";
    await first.db.db.backup(path);
    const db = new MemoryDb({ path });
    return fixture.createTestMemoryService({ config, configLoader, mode: "dev", db, embedder: createEmbedder(config.embedding) });
  };
  const calls: Array<{ time: number; text: string }> = [];
  const start = Date.now();
  const reply = vi.fn(async () => Response.json({ data: [{ embedding: [0.3, 0.4] }] }));
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
    for (const text of JSON.parse(String(init.body)).input) calls.push({ time: (Date.now() - start) / 1000, text });
    return reply();
  });
  return { ...first, memory, id, config, repos, queue, drain, reopen, calls, reply, start };
}

const uncertain = async () => Response.json({}, { status: 503 });
const reserved = async () => Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });

describe.each(["L1", "L2", "L3"] as const)("%s embedding maintenance", layer => {
  it.each(["repair", "rebuild"] as const)("follows a queued job through %s and verifies the vector", async mode => {
    const { service, queue, drain, calls, repos, id } = setup(layer);
    const job = queue()!;
    const run = await service.rebuildEmbeddings(mode);
    expect(repos.runtime.getJob(job.id)).toEqual(job);
    expect(repos.runtime.listEmbeddingRetries()).toHaveLength(0);
    await drain();
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({
      done: true, updated: 1, failed: 0, statsAfter: { ready: 1, needsRepair: 0 }
    });
    expect(repos.memories.hasVector(id, layer === "L1" ? "vec_summary" : "vec")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain("Check the diff");
  });

  it("does not resend an uncertain request during repair, restart or rebuild", async () => {
    const { service, queue, drain, calls, reply, reopen, start } = setup(layer);
    queue();
    reply.mockImplementationOnce(uncertain);
    const run = await service.rebuildEmbeddings("repair");
    await drain();
    const restarted = await reopen();
    vi.setSystemTime(start + 620_000);
    restarted.reconcileWorkerStartup();
    await drain(restarted);
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ done: true, failed: 1, updated: 0 });
    await restarted.rebuildEmbeddings("rebuild");
    await drain(restarted);
    expect(calls).toHaveLength(1);
  });

  it("preserves the same reservation budget across queues and restarts", async () => {
    const { service, queue, drain, calls, reply, reopen, start } = setup(layer);
    reply.mockImplementation(reserved);
    queue();
    await drain();
    const run = await service.rebuildEmbeddings("repair");
    await drain();
    const restarted = await reopen();
    for (const seconds of [1, 29, 30, 149, 150, 620]) {
      vi.setSystemTime(start + seconds * 1000);
      restarted.reconcileWorkerStartup();
      await drain(restarted);
    }
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ done: true, failed: 1 });
    await restarted.rebuildEmbeddings("repair");
    await drain(restarted);
    expect(calls.map(c => c.time)).toEqual([0, 30, 150]);
  });
});

describe.each(["L1", "L2"] as const)("%s recovery after a local input rejection", layer => {
  it.each(["maxInputBytes", "maxInputTokens"] as const)("requires a sufficient %s before repair", async limit => {
    const { service, config, queue, repos, drain, calls, id, reopen } = setup(layer);
    config.embedding[limit] = 1;
    const job = queue()!;
    await drain();
    const rejected = repos.runtime.getJob(job.id);
    expect(rejected).toMatchObject({ status: "dead_letter", blockedReason: "input_limit",
      payload: { retrievalModelKey: expect.any(String), retrievalSourceHash: expect.any(String), retrievalVersion: 1 } });
    expect(JSON.stringify(rejected?.payload)).not.toMatch(/cloud-uuid|Check the diff/);
    config.embedding.apiKey = "rotated";
    expect(await service.rebuildEmbeddings("repair")).toMatchObject({ failed: 1 });
    config.embedding[limit] = 2;
    expect(await service.rebuildEmbeddings("rebuild")).toMatchObject({ failed: 1 });
    expect(repos.runtime.listEmbeddingRetries()).toHaveLength(0);
    expect(calls).toEqual([]);

    config.embedding[limit] = 512;
    const restarted = await reopen();
    restarted.reconcileWorkerStartup();
    const run = await restarted.rebuildEmbeddings("repair");
    await drain(restarted);
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({
      done: true, updated: 1, failed: 0, statsAfter: { ready: 1 }
    });
    expect(restarted["repos"].memories.hasVector(id, layer === "L1" ? "vec_summary" : "vec")).toBe(true);
    await restarted.rebuildEmbeddings("repair");
    await drain(restarted);
    expect(calls).toHaveLength(1);
  });

  it.each(["main", "repair"])("uses the new model's input rules after %s was blocked", async source => {
    const { service, config, queue, drain, calls, reopen, reply } = setup(layer, "Verify the source and output. ".repeat(420));
    if (source === "main") queue();
    else await service.rebuildEmbeddings("repair");
    await drain();
    expect(calls).toEqual([]);
    const chunks = source === "repair";
    config.embedding = { ...byokRuntimeConfig().embedding, model: chunks ? "custom" : "text-embedding-3-large",
      cache: false, extraBody: { dimensions: 2 } };
    // The custom provider's existing planner fits both pieces into one HTTP batch.
    reply.mockImplementation(async () => Response.json({ data: calls.map(() => ({ embedding: [0.3, 0.4] })) }));
    const restarted = await reopen();
    const run = await restarted.rebuildEmbeddings("rebuild");
    await drain(restarted);
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({
      done: true, updated: 1, failed: 0, statsAfter: { ready: 1 }
    });
    expect(reply).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(chunks ? 2 : 1);
    expect(Buffer.byteLength(calls.map(call => call.text).join(""))).toBeGreaterThan(12_000);
  });

  it.each(["remote limit", "uncertain"])("keeps a sent %s protected after a local budget change", async reason => {
    const { config, queue, drain, calls, reopen, reply } = setup(layer);
    reply.mockImplementationOnce(reason === "uncertain" ? uncertain
      : async () => Response.json({ code: "CONTEXT_LENGTH_EXCEEDED" }, { status: 400 }));
    queue();
    await drain();
    config.embedding.maxInputBytes = 8_000;
    const restarted = await reopen();
    await restarted.rebuildEmbeddings("repair");
    await drain(restarted);
    expect(calls).toHaveLength(1);
  });
});

it("does not let a newer local rejection hide an earlier provider rejection on return to A", async () => {
  const { service, config, queue, drain, calls, reply, repos } = setup("L2");
  const original = { ...config.embedding };
  reply.mockImplementationOnce(async () => Response.json({ code: "CONTEXT_LENGTH_EXCEEDED" }, { status: 400 }));
  queue();
  await drain();
  Object.assign(config.embedding, { model: "B", maxInputBytes: 1 });
  const blocked = queue()!;
  await drain();
  expect(repos.runtime.getJob(blocked.id)?.blockedReason).toBe("input_limit");
  Object.assign(config.embedding, original, { maxInputBytes: 512 });
  expect(await service.rebuildEmbeddings("repair")).toMatchObject({ failed: 1 });
  await drain();
  expect(calls).toHaveLength(1);
});

it("does not assume a legacy input_limit without a model or local origin was unsent", async () => {
  const { service, config, queue, repos, drain, calls } = setup("L1");
  const job = queue()!;
  repos.db.prepare("UPDATE evolution_jobs SET status='dead_letter', blocked_reason='input_limit' WHERE id=?").run(job.id);
  config.embedding.model = "another-model";
  expect(await service.rebuildEmbeddings("repair")).toMatchObject({ failed: 1 });
  await drain();
  expect(calls).toEqual([]);
});

it.each(["pending", "in flight", "uncertain"])("respects a %s repair before L3 startup", async phase => {
  const { service, queue, drain, calls, reply, reopen, start } = setup();
  const run = await service.rebuildEmbeddings("repair");
  let snapshot: ReturnType<typeof reopen> | undefined;
  reply.mockImplementationOnce(async () => {
    if (phase === "in flight") await (snapshot = reopen());
    return uncertain();
  });
  if (phase === "pending") expect(queue()).toBeUndefined();
  await drain();
  const restarted = await (snapshot ?? reopen());
  vi.setSystemTime(start + 620_000);
  restarted.reconcileWorkerStartup();
  await drain(restarted);
  expect(calls).toHaveLength(1);
  expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ done: true, failed: 1, updated: 0 });
});

describe.each(["L1", "L2", "L3"] as const)("%s overlapping queues", layer => {
  it.each(["success", "reservation", "uncertain"] as const)("settles a previously queued repair after main %s", async outcome => {
    const { service, calls, start, id, repos, memory, drain, reply } = setup(layer);
    const run = await service.rebuildEmbeddings("repair");
    // A normal producer may enqueue after maintenance, including on an older build.
    service["workerHandlers"].enqueueJob({ jobType: "embedding", userId: memory.userId, targetMemoryId: id });
    if (outcome === "reservation") reply.mockImplementation(reserved);
    if (outcome === "uncertain") reply.mockImplementation(uncertain);
    const main = repos.runtime.leaseQueuedJobs(1, 60, [id], false, ["embedding"]);
    expect(main).toHaveLength(1);
    await service["workerRunner"].runLeasedEmbeddingJobs(main);
    for (const seconds of [1, 30, 150, 620]) {
      vi.setSystemTime(start + seconds * 1000);
      await drain();
    }
    expect(calls.map(c => c.time)).toEqual(outcome === "reservation" ? [0, 30, 150] : [0]);
    expect(repos.runtime.embeddingRetryQueueStats().failed).toBe(0);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({
      done: true, updated: Number(outcome === "success"), failed: Number(outcome !== "success")
    });
  });
});

it.each(["manual_retry", "lifecycle_retry"])("keeps protected L1 failures closed on %s", async source => {
  const { service, calls, memory, repos, queue, drain } = setup("L1");
  const original = queue()!;
  // A legacy job can carry the only evidence that a request was sent.
  repos.db.prepare("UPDATE evolution_jobs SET status='dead_letter', blocked_reason='credit_uncertain' WHERE id=?")
    .run(original.id);
  service["workerHandlers"].enqueueJob({
    jobType: "embedding", targetMemoryId: memory.id, userId: memory.userId,
    payload: { source: `memory.processing.${source}`, previousErrorCode: "embedding_failed", contentHash: memory.contentHash }
  });
  await drain();
  expect(calls).toHaveLength(0);
  expect(repos.runtime.getPendingJob(memory.id, "embedding")).toBeUndefined();
  expect(repos.runtime.getJob(original.id)?.blockedReason).toBe("credit_uncertain");
});

it("does not bind a new revision to an old L2 failure lacking input hashes", async () => {
  const { memory, repos, queue, drain, service, calls, start } = setup("L2");
  const original = queue()!;
  repos.db.prepare("UPDATE evolution_jobs SET status='dead_letter', blocked_reason='credit_reserved_exhausted' WHERE id=?")
    .run(original.id);
  const before = await service.rebuildEmbeddings("repair");
  await drain();
  expect(await service.embeddingMaintenanceProgress(before.runId)).toMatchObject({ done: true, failed: 1 });
  expect(calls).toHaveLength(0);
  const updatedAt = new Date(start + 1_000).toISOString();
  vi.setSystemTime(start + 1_000);
  repos.memories.update({ ...memory, memoryValue: "new revision", updatedAt });
  const after = await service.rebuildEmbeddings("repair");
  await drain();
  expect(calls).toHaveLength(1);
  expect(await service.embeddingMaintenanceProgress(after.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
});

it("preserves A's unknown request while B finishes and permits a freshly saved version of A", async () => {
  const { service, config, calls, reply, drain, memory, repos } = setup("L2");
  const rebuild = async () => {
    const run = await service.rebuildEmbeddings("rebuild");
    await drain();
    return service.embeddingMaintenanceProgress(run.runId);
  };
  const owner = config.embedding.actualModelContext!;
  reply.mockImplementationOnce(uncertain);
  expect(await rebuild()).toMatchObject({ failed: 1 });
  config.embedding.apiKey = "rotated";
  expect(await rebuild()).toMatchObject({ failed: 1 });
  config.embedding.actualModelContext = { ...owner, ownerAccountId: "B" };
  expect(await rebuild()).toMatchObject({ updated: 1 });
  config.embedding.actualModelContext = owner;
  expect(await rebuild()).toMatchObject({ failed: 1 });
  expect(calls).toHaveLength(2);
  const changed = repos.memories.update({ ...memory, memoryValue: "Intermediate revision" });
  repos.memories.update({ ...changed, memoryValue: memory.memoryValue });
  expect(await rebuild()).toMatchObject({ updated: 1, failed: 0 });
  expect(calls).toHaveLength(3);
  expect(calls[0]?.text).toBe(calls[2]?.text);
});

it("rechecks the actual L2 input even if raw memoryValue did not change", async () => {
  const { service, calls, reply, drain, repos, memory, queue } = setup("L2");
  queue();
  reply.mockImplementationOnce(uncertain);
  await drain();
  const info = memory.properties.internal_info;
  repos.memories.updateMaintenance({ ...memory, properties: { ...memory.properties, internal_info: {
    ...info, policy: { ...info.policy as object, title: "Changed title" }
  } } });
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(calls).toHaveLength(2);
  expect(calls[1]?.text).toContain("Changed title");
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0 });
});

it("reports a stale main result if the input changed before the progress read", async () => {
  const { service, queue, drain, repos, memory } = setup("L1");
  queue();
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  repos.memories.updateMaintenance({ ...repos.memories.get(memory.id)!, properties: {
    ...memory.properties, internal_info: { ...memory.properties.internal_info, requirement: "Different input" }
  } });
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 0, failed: 1, done: true });
});

it("credits an embedder cache hit to the main request even without an HTTP dispatch", async () => {
  const { service, config, calls, drain, memory, queue } = setup("L2");
  config.embedding.cache = true;
  await service["embedder"].embedOne(embeddingTextForMemory(memory), "query");
  expect(calls).toHaveLength(1);
  queue();
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(calls).toHaveLength(1);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
});

it("tracks a cached L2 main result without sending a maintenance request", async () => {
  const { service, config, calls, drain, memory, repos, queue } = setup("L2");
  const cached = l2VectorCacheKey(config.embedding, "query", embeddingTextForMemory(memory));
  repos.runtime.setKv(cached, [0.2, 0.8]);
  queue();
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(calls).toHaveLength(0);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
});

it("tracks the existing in-flight repair when a main job arrives after dispatch", async () => {
  const { service, calls, drain, repos, id, queue, reply } = setup("L2");
  const run = await service.rebuildEmbeddings("repair");
  let lease: string | null | undefined;
  reply.mockImplementationOnce(async () => {
    lease = repos.runtime.listEmbeddingRetries()[0]?.leaseToken;
    queue();
    const main = repos.runtime.leaseQueuedJobs(1, 60, [id], false, ["embedding"]);
    expect(main).toHaveLength(1);
    await service["workerRunner"].runLeasedEmbeddingJobs(main);
    expect(repos.runtime.listEmbeddingRetries()[0]?.leaseToken).toBe(lease);
    return Response.json({ data: [{ embedding: [0.3, 0.4] }] });
  });
  await drain();
  expect(lease).toBeTruthy();
  expect(calls).toHaveLength(1);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
});

it.each(["model", "dimension"])("allows a new %s without reopening the original unknown L3 request", async change => {
  const { service, calls, reply, config, drain, queue } = setup();
  queue();
  reply.mockImplementationOnce(uncertain);
  await drain();
  const original = { ...config.embedding };
  if (change === "model") config.embedding.model = "another";
  else config.embedding.extraBody = { dimensions: 3 };
  const run = await service.rebuildEmbeddings("repair");
  reply.mockImplementationOnce(async () => Response.json({ data: [{ embedding: change === "model" ? [0.3, 0.4] : [0.1, 0.2, 0.3] }] }));
  await drain();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0 });
  Object.assign(config.embedding, original);
  await service.rebuildEmbeddings("rebuild");
  await drain();
  expect(calls).toHaveLength(2);
});
