import "../../fixtures/isolated-user-home.js";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDb, type MemoryService } from "../../../src/index.js";
import { retrievalDocumentSourceHash } from "../../../src/algorithm/plugin-algorithms.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { accountRuntimeConfig, byokRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await fixture.cleanup();
});

function scan(service: MemoryService, content = "Review the diff.", folder?: string) {
  const sourceSkillId = folder ?? "review";
  return service.reconcileAgentSkills({
    namespace: { userId: "skill-reconcile-user", source: "claude_code", profileId: "default" },
    sourceAgentId: "codex", complete: true,
    skills: [{
      sourceSkillId, sourceSkillPath: `/skills/${sourceSkillId}/SKILL.md`, title: folder ?? "Review", content,
      contentHash: createHash("sha256").update(content).digest("hex"), modifiedAt: "2026-10-01T00:00:00.000Z"
    }]
  }).skills[0]!.memoryId!;
}

function setup(config = accountRuntimeConfig(), dimensions = 2) {
  vi.useFakeTimers({ toFake: ["Date"] });
  config.embedding = { ...config.embedding, extraBody: { dimensions }, cache: false };
  const configLoader = () => ({ config });
  const first = fixture.createTestService({ config, configLoader, embedder: createEmbedder(config.embedding) });
  const id = scan(first.service);
  const repos = new Repositories(first.db.db);
  const job = repos.runtime.getPendingJob(id, "embedding")!;
  const drain = (service = first.service) => service.runWorkerOnce(10, { targetMemoryIds: [id] });
  const reopen = async () => {
    const path = first.root + "/restart.sqlite";
    await first.db.db.backup(path);
    const db = new MemoryDb({ path });
    return fixture.createTestMemoryService({ config, configLoader, mode: "dev", db, embedder: createEmbedder(config.embedding) });
  };
  return { ...first, id, repos, job, drain, reopen, config };
}
function mockEmbeddings(send: () => Promise<Response>) {
  vi.stubGlobal("fetch", async (url: string | URL) => String(url).endsWith("/embeddings")
    ? send() : Response.json({ code: 0 }));
}
const ok = () => Response.json({ data: [{ embedding: [0.3, 0.4] }] });
const uncertain = () => Response.json({}, { status: 503 });

describe.each(["repair", "rebuild"] as const)("Skill %s across both embedding queues", mode => {
  it("tracks the queued scan through restart and verifies the written vector", async () => {
    const { service, drain, reopen, repos } = setup();
    const send = vi.fn(async () => ok());
    mockEmbeddings(send);
    const run = await service.rebuildEmbeddings(mode);
    expect(run).toMatchObject({ pending: 1, updated: 0 });
    expect(repos.runtime.listEmbeddingRetries()).toHaveLength(0);
    const restarted = await reopen();
    restarted.reconcileWorkerStartup();
    await drain(restarted);
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not create a second dispatch if the process exits during a scan request", async () => {
    const { service, drain, reopen, repos, job } = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(async () => { await gate; return uncertain(); });
    mockEmbeddings(send);
    const pending = drain();
    const { run, restarted } = await (async () => {
      try {
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const leased = repos.runtime.getJob(job.id);
        expect(leased).toMatchObject({ status: "leased", blockedReason: "embedding_dispatch" });
        const run = await service.rebuildEmbeddings(mode);
        expect(repos.runtime.getJob(job.id)).toEqual(leased);
        return { run, restarted: await reopen() };
      } finally {
        release();
        await pending;
      }
    })();
    vi.setSystemTime(Date.now() + 600_000);
    restarted.reconcileWorkerStartup();
    await drain(restarted);
    expect(send).toHaveBeenCalledOnce();
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 0, failed: 1, done: true });
  });

  it("keeps a terminal result after credential refresh but allows another destination", async () => {
    const { service, drain, config } = setup();
    const send = vi.fn(async () => ok()).mockImplementationOnce(async () => uncertain());
    mockEmbeddings(send);
    await drain();
    config.embedding.apiKey = "new-credential";
    const run = await service.rebuildEmbeddings(mode);
    await drain();
    expect(send).toHaveBeenCalledOnce();
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 0, failed: 1, done: true });
    config.embedding.model = "another-model";
    const next = await service.rebuildEmbeddings(mode);
    await drain();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await service.embeddingMaintenanceProgress(next.runId)).toMatchObject({ updated: 1, failed: 0 });
  });

  it("keeps reservation backoff and exhaustion even across restart and another click", async () => {
    const { service, job, repos, drain, reopen } = setup();
    const start = Date.now();
    const calls: number[] = [];
    mockEmbeddings(async () => {
      calls.push((Date.now() - start) / 1000);
      return Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
    });
    await drain();
    const before = repos.runtime.getJob(job.id);
    const run = await service.rebuildEmbeddings(mode);
    expect(repos.runtime.getJob(job.id)).toEqual(before);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ pending: 1, retrying: 1 });
    const restarted = await reopen();
    for (const seconds of [1, 29, 30, 149, 150, 600]) {
      vi.setSystemTime(start + seconds * 1000);
      restarted.reconcileWorkerStartup();
      await drain(restarted);
    }
    expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ failed: 1, updated: 0, done: true });
    await restarted.rebuildEmbeddings(mode);
    await drain(restarted);
    expect(calls).toEqual([0, 30, 150]);
  });
});

it("recovers a dispatch under the title actually sent when the queued Skill moved", async () => {
  const { service, id, job, repos, drain, reopen } = setup();
  const rescan = (current: MemoryService) => scan(current, undefined, "review-v2");
  expect(rescan(service)).toBe(id);
  expect(repos.runtime.getPendingJob(id, "embedding")?.id).toBe(job.id);
  const hash = retrievalDocumentSourceHash(repos.memories.getWithoutVectors(id)!);
  expect(hash).not.toBe(job.payload.retrievalSourceHash);
  let snapshot: MemoryService | undefined;
  const inputs: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
    inputs.push(...JSON.parse(String(init.body)).input);
    // Reopen the database as it was after dispatch, before the response was saved.
    snapshot ??= await reopen();
    return ok();
  });
  await drain();
  const restarted = snapshot!;
  const runtime = restarted["repos"].runtime;
  expect(runtime.getJob(job.id)?.blockedReason).toBe("embedding_dispatch");
  vi.setSystemTime(Date.now() + 620_000);
  restarted.reconcileWorkerStartup();
  await drain(restarted);
  for (let i = 0; i < 3; i++) {
    expect(rescan(restarted)).toBe(id);
    await drain(restarted);
  }
  expect(inputs).toEqual([expect.stringContaining("review-v2")]);
  expect(runtime.getJob(job.id)).toMatchObject({
    status: "dead_letter", blockedReason: "credit_uncertain", failureCount: 0,
    payload: { retrievalSourceHash: hash }
  });
  expect(runtime.latestJobForTarget(id, "embedding")?.id).toBe(job.id);
});

it("keeps a BYOK rejection for a moved Skill but allows new content", async () => {
  const { service, id, drain, repos, job } = setup(byokRuntimeConfig());
  const send = vi.fn(async () => ok()).mockImplementationOnce(async () =>
    Response.json({ error: { message: "invalid input" } }, { status: 400 }));
  mockEmbeddings(send);
  for (let i = 0; i < 4; i++) {
    expect(scan(service, undefined, "review-v2")).toBe(id);
    await drain();
  }
  expect(send).toHaveBeenCalledOnce();
  expect(repos.runtime.getJob(job.id)?.status).toBe("dead_letter");
  const next = scan(service, "Review the updated diff.", "review-v2");
  await service.runWorkerOnce(10, { targetMemoryIds: [next] });
  expect(send).toHaveBeenCalledTimes(2);
  expect(repos.memories.hasVector(next, "vec")).toBe(true);
});

it("keeps the original reservation budget across a rename during backoff", async () => {
  const { service, id, drain, repos, job } = setup();
  const start = Date.now();
  const calls: number[] = [];
  mockEmbeddings(async () => {
    calls.push((Date.now() - start) / 1000);
    return Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
  });
  await drain();
  for (const seconds of [1, 29, 30, 149, 150, 600]) {
    vi.setSystemTime(start + seconds * 1000);
    expect(scan(service, undefined, "review-v2")).toBe(id);
    await drain();
  }
  expect(calls).toEqual([0, 30, 150]);
  expect(repos.runtime.getJob(job.id)).toMatchObject({
    blockedReason: "credit_reserved_exhausted",
    payload: { retrievalSourceHash: retrievalDocumentSourceHash(repos.memories.getWithoutVectors(id)!) }
  });
});

it.each(["content", "vector", "model", "generation"])("does not report an update when the %s changed before progress was read", async change => {
  const { service, id, drain, repos, db } = setup();
  mockEmbeddings(async () => ok());
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  const current = repos.memories.get(id)!;
  if (change === "vector") repos.memories.deleteVector(id, "vec");
  if (change === "model") {
    db.db.prepare("UPDATE memory_vector_entries SET embedding_model='other' WHERE memory_id=?").run(id);
    expect(await service.embeddingMaintenanceStats()).toMatchObject({ modelMismatch: 1, needsRepair: 1 });
  }
  if (change === "content") repos.memories.updateMaintenance({ ...current, memoryValue: "A different skill." });
  if (change === "generation") repos.memories.updateMaintenance({
    ...current, properties: { ...current.properties, internal_info: {
      ...current.properties.internal_info, external_evidence_candidate: { content_generation: "v2" }
    } }
  });
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 0, failed: 1, done: true });
});

it("allows new retrieval content after an uncertain scan", async () => {
  const { service, id, drain, repos } = setup();
  const send = vi.fn(async () => ok()).mockImplementationOnce(async () => uncertain());
  mockEmbeddings(send);
  await drain();
  repos.memories.updateMaintenance({ ...repos.memories.get(id)!, memoryValue: "New retrieval input." });
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(send).toHaveBeenCalledTimes(2);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, done: true });
});

it.each(["direct", "scan"])("allows %s repair after a real account recovery but not before", async route => {
  const { service, drain } = setup();
  let calls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!String(url).endsWith("/embeddings")) return Response.json({ choices: [{ message: { content: "ok" } }] });
    if (++calls === 1) return Response.json({
      code: "CREDIT_METER_UNAVAILABLE", message: "待结算风险额度已达上限，请稍后重试"
    }, { status: 503 });
    return ok();
  });
  await drain();
  expect(await service.rebuildEmbeddings("repair")).toMatchObject({ updated: 0, failed: 1 });
  vi.setSystemTime(Date.now() + 600_000);
  await service["llm"].complete([{ role: "user", content: "probe" }], { operation: "test" });
  if (route === "scan") scan(service);
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
  expect(await service.rebuildEmbeddings("repair")).toMatchObject({ enqueued: 0, done: true });
  await drain();
  expect(calls).toBe(2);
});

it("counts B's successful scan without releasing A's uncertain request", async () => {
  const { service, config, drain, repos, id, job } = setup();
  const original = config.embedding.actualModelContext!;
  const send = vi.fn(async () => ok()).mockImplementationOnce(async () => uncertain());
  mockEmbeddings(send);
  await drain();
  config.embedding.actualModelContext = { ...original, ownerAccountId: "other" };
  scan(service);
  expect(repos.runtime.getPendingJob(id, "embedding")?.status).toBe("queued");
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ done: true, updated: 1, failed: 0 });
  expect(await service.rebuildEmbeddings("repair")).toMatchObject({ enqueued: 0 });
  await drain();
  config.embedding.actualModelContext = original;
  expect(await service.embeddingMaintenanceStats()).toMatchObject({ ready: 1, needsRepair: 0 });
  expect(await service.rebuildEmbeddings("rebuild")).toMatchObject({ failed: 1 });
  await drain();
  expect(repos.runtime.getJob(job.id)?.blockedReason).toBe("credit_uncertain");
  expect(send).toHaveBeenCalledTimes(2);
});

it("joins a queued scan when the effective account changes before dispatch", async () => {
  const { service, config, drain, repos } = setup();
  const send = vi.fn(async () => uncertain());
  mockEmbeddings(send);
  config.embedding.actualModelContext = { ...config.embedding.actualModelContext!, ownerAccountId: "other" };
  const run = await service.rebuildEmbeddings("repair");
  expect(repos.runtime.listEmbeddingRetries()).toHaveLength(0);
  await drain();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 0, failed: 1 });
  await service.rebuildEmbeddings("repair");
  await drain();
  expect(send).toHaveBeenCalledOnce();
});

it("keeps an uncertain repair for the original account while allowing a different account", async () => {
  const { service, config, drain, repos, id } = setup();
  const send = vi.fn(async () => ok()).mockImplementationOnce(async () => ok()).mockImplementationOnce(async () => uncertain());
  mockEmbeddings(send);
  await drain();
  const repair = async () => {
    const run = await service.rebuildEmbeddings("rebuild");
    await drain();
    return service.embeddingMaintenanceProgress(run.runId);
  };
  expect(await repair()).toMatchObject({ updated: 0, failed: 1 });
  expect(repos.runtime.getEmbeddingRetryByTarget("skill", id, "vec")?.blockedReason).toBe("credit_uncertain");
  const original = config.embedding.actualModelContext!;
  config.embedding.apiKey = "rotated";
  expect(await repair()).toMatchObject({ updated: 0, failed: 1 });
  expect(send).toHaveBeenCalledTimes(2);
  config.embedding.actualModelContext = { ...original, ownerAccountId: "other" };
  expect(await repair()).toMatchObject({ updated: 1, failed: 0 });
  config.embedding.actualModelContext = original;
  expect(await repair()).toMatchObject({ updated: 0, failed: 1 });
  expect(send).toHaveBeenCalledTimes(3);
});

it("reads maintenance targets saved before queue information was recorded", async () => {
  const { service, db, drain, reopen } = setup();
  mockEmbeddings(async () => ok());
  await drain();
  const run = await service.rebuildEmbeddings("rebuild");
  const removed = db.db.prepare(`UPDATE runtime_kv SET value_json=json_remove(value_json, '$.targets[0].queue')
    WHERE key LIKE 'embedding-maintenance:%' AND json_extract(value_json, '$.targets[0].queue')='embedding_retry'`).run();
  expect(removed.changes).toBe(1);
  const restarted = await reopen();
  await drain(restarted);
  expect(await restarted.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
});

it("stays on the original failed job until its scheduled retry", async () => {
  const { service, job, drain, repos } = setup();
  const at = Date.now();
  const [lease] = repos.runtime.leaseQueuedJobs(1);
  expect(lease?.id).toBe(job.id);
  repos.runtime.failJob(job.id, "temporarily unavailable", new Date(at).toISOString(), false, lease,
    { availableAt: new Date(at + 60_000).toISOString() });
  const send = vi.fn(async () => ok());
  mockEmbeddings(send);
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(send).not.toHaveBeenCalled();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ pending: 1, retrying: 1 });
  vi.setSystemTime(at + 60_000);
  await drain();
  expect(send).toHaveBeenCalledOnce();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, done: true });
});

async function rejectedDimension() {
  const ctx = setup(byokRuntimeConfig(), 2048);
  const dimensions: number[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
    const { dimensions: n } = JSON.parse(String(init.body));
    dimensions.push(n);
    return n === 2048 ? Response.json({ error: { message: "unsupported dimensions" } }, { status: 400 })
      : Response.json({ data: [{ embedding: Array(n).fill(0.1) }] });
  });
  await ctx.drain();
  vi.setSystemTime(Date.now() + 1000);
  return { ...ctx, dimensions };
}

it.each(["queued", "settled", "renamed", "reopened", "startup"])(
  "uses the corrected Skill vector without a second repair request (%s)", async phase => {
    const { service, config, drain, id, repos, reopen, dimensions } = await rejectedDimension();
    config.embedding.extraBody = { dimensions: 1024 };
    if (phase !== "startup") {
      scan(service);
      expect(repos.runtime.getPendingJob(id, "embedding")?.payload.retrievalDimension).toBe(1024);
    }
    if (phase === "renamed") expect(scan(service, undefined, "review-v2")).toBe(id);
    if (phase === "settled" || phase === "renamed" || phase === "reopened") await drain();
    const current = phase === "reopened" || phase === "startup" ? await reopen() : service;
    if (current !== service) {
      current.reconcileWorkerStartup();
      await drain(current);
    }
    const run = await current.rebuildEmbeddings("repair");
    await drain(current);
    expect(await current.embeddingMaintenanceProgress(run.runId)).toMatchObject({
      done: true, updated: phase === "queued" ? 1 : 0, failed: 0, statsAfter: { needsRepair: 0 }
    });
    expect(await current.embeddingMaintenanceStats()).toMatchObject({
      dimension: 1024, ready: 1, contentMismatch: 0, needsRepair: 0, retryQueue: { failed: 0 }
    });
    expect(current["repos"].vectors.getMany([id]).get(id)?.[0]?.vector).toHaveLength(1024);
    expect(current["repos"].runtime.listEmbeddingRetries()).toHaveLength(0);
    expect(await current.rebuildEmbeddings("repair")).toMatchObject({ enqueued: 0, done: true });
    await drain(current);
    expect(dimensions).toEqual([2048, 1024]);
  }
);

it.each([
  { evidence: "legacy", patch: { retrievalSourceHash: null, retrievalDimension: null }, failed: 0 },
  { evidence: "model default", patch: { retrievalDimension: 0 }, failed: 0 },
  { evidence: "wrong retrieval text", patch: { retrievalSourceHash: "old" }, failed: 1 },
  { evidence: "wrong generation", patch: { externalSkillGeneration: "previous" }, failed: 1 },
  { evidence: "wrong dimension", patch: { retrievalDimension: 2048 }, failed: 1 },
  { evidence: "wrong local user", patch: {}, failed: 1 },
  { evidence: "later failure", patch: {}, failed: 1 }
])(
  "requires current successful scan evidence in both maintenance reads ($evidence)", async ({ evidence, patch, failed }) => {
    const { service, config, drain, id, repos, db, job } = await rejectedDimension();
    config.embedding.extraBody = { dimensions: 1024 };
    scan(service);
    const run = await service.rebuildEmbeddings("repair");
    await drain();
    // A matching raw hash must not override different retrieval text or a different generation.
    const payload = { contentHash: repos.memories.getWithoutVectors(id)!.contentHash, ...patch };
    const change = db.db.prepare(`UPDATE evolution_jobs SET payload_json=json_patch(payload_json, ?)
      WHERE target_memory_id=? AND job_type='embedding' AND status='succeeded'`).run(JSON.stringify(payload), id);
    expect(change.changes).toBe(1);
    if (evidence === "wrong local user") {
      db.db.prepare("UPDATE evolution_jobs SET user_id='other' WHERE target_memory_id=? AND status='succeeded'").run(id);
    }
    if (evidence === "later failure") {
      db.db.prepare("UPDATE evolution_jobs SET updated_at=? WHERE id=?").run(new Date(Date.now() + 1000).toISOString(), job.id);
    }
    expect(await service.embeddingMaintenanceStats()).toMatchObject({ needsRepair: failed, contentMismatch: failed });
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({
      done: true, updated: 1 - failed, failed, statsAfter: { needsRepair: failed }
    });
  }
);

describe.each(["repair", "rebuild"] as const)("Skill %s after a dimension correction", mode => {
  it("sends the corrected request once and persists a vector of the requested size", async () => {
    const { service, config, drain, id, db, reopen, dimensions } = await rejectedDimension();
    expect(await service.rebuildEmbeddings(mode)).toMatchObject({ failed: 1 });
    config.embedding.extraBody = { dimensions: 1024 };
    const run = await service.rebuildEmbeddings(mode);
    await drain();
    expect(dimensions).toEqual([2048, 1024]);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
    expect(db.db.prepare("SELECT embedding_dim FROM memory_vector_entries WHERE memory_id=?").get(id))
      .toMatchObject({ embedding_dim: 1024 });
    const restarted = await reopen();
    restarted.reconcileWorkerStartup();
    scan(restarted);
    await drain(restarted);
    expect(dimensions).toEqual([2048, 1024]);
  });

  it("keeps an uncertain legacy result with no proof of a different dimension", async () => {
    const { service, config, drain, job, db } = setup();
    const send = vi.fn(async () => uncertain());
    mockEmbeddings(send);
    await drain();
    db.db.prepare("UPDATE evolution_jobs SET payload_json=json_remove(payload_json,'$.retrievalDimension') WHERE id=?").run(job.id);
    config.embedding.maxInputBytes = 64000;
    config.embedding.apiKey = "refreshed";
    config.embedding.extraBody = { dimensions: 3 };
    await service.rebuildEmbeddings(mode);
    scan(service);
    await drain();
    expect(send).toHaveBeenCalledOnce();
  });
});

it("can replace a BYOK repair rejected at a different dimension", async () => {
  const { service, config, drain } = setup(byokRuntimeConfig());
  const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0, 0] }] }))
    .mockImplementationOnce(async () => ok())
    .mockImplementationOnce(async () => Response.json({ error: { message: "unsupported dimensions" } }, { status: 400 }));
  mockEmbeddings(send);
  await drain();
  const failed = await service.rebuildEmbeddings("rebuild");
  await drain();
  expect(await service.embeddingMaintenanceProgress(failed.runId)).toMatchObject({ failed: 1 });
  config.embedding.extraBody = { dimensions: 3 };
  const next = await service.rebuildEmbeddings("repair");
  await drain();
  expect(await service.embeddingMaintenanceProgress(next.runId)).toMatchObject({ updated: 1 });
  expect(send).toHaveBeenCalledTimes(3);
});

const reserved = () => Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });

describe.each(["account", "model"] as const)("Skill repair switching %s", change => {
  it.each(["queued", "backoff", "exhausted", "restart", "rebuild"] as const)(
    "does not spend a second budget on the original destination (%s)", async mode => {
      const { service, config, drain, reopen, id, repos } = setup();
      const first = config.embedding.actualModelContext!;
      const model = config.embedding.model;
      const start = Date.now();
      const set = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
      const calls: number[] = [];
      const exhausted = mode === "exhausted";
      const select = (other: boolean) => {
        if (change === "account") config.embedding.actualModelContext = other ? { ...first, ownerAccountId: "other" } : first;
        else config.embedding.model = other ? "second" : model;
      };
      mockEmbeddings(async () => {
        const at = (Date.now() - start) / 1000;
        calls.push(at);
        return exhausted || at === 160 ? reserved() : uncertain();
      });
      await drain();
      if (exhausted) {
        set(30); await drain();
        set(150); await drain();
      }
      select(true);
      set(160);
      const run = await service.rebuildEmbeddings(mode === "rebuild" ? "rebuild" : "repair");
      const retry = repos.runtime.getEmbeddingRetryByTarget("skill", id, "vec");
      expect(retry?.status).toBe("pending");
      const attempted = mode !== "queued" && mode !== "rebuild";
      if (attempted) await drain();
      select(false);
      set(175);
      const current = mode === "restart" || exhausted ? await reopen() : service;
      current.reconcileWorkerStartup();
      for (const t of [175, 189, 190, 310, 1200]) {
        set(t);
        await drain(current);
      }
      expect(calls).toEqual([...(exhausted ? [0, 30, 150] : [0]), ...(attempted ? [160] : [])]);
      const progress = await current.embeddingMaintenanceProgress(run.runId);
      expect(progress).toMatchObject({ done: true, updated: 0 });
      if (change === "account") expect(progress?.failed).toBe(1);
      expect(await drain(current)).toMatchObject({ leased: 0, embeddingRetries: { leased: 0 } });
      await current.rebuildEmbeddings("repair");
      scan(current);
      await drain(current);
      expect(calls.at(-1)).toBe(attempted ? 160 : 0);
    });
});

it("carries the task deadline across a switch and lets an unrestricted account finish", async () => {
  const { service, config, drain } = setup();
  const start = Date.now();
  const send = vi.fn(async () => ok()).mockImplementationOnce(async () => uncertain())
    .mockImplementationOnce(async () => reserved());
  mockEmbeddings(send);
  await drain();
  config.embedding.actualModelContext = { ...config.embedding.actualModelContext!, ownerAccountId: "other" };
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  config.embedding.actualModelContext = { ...config.embedding.actualModelContext!, ownerAccountId: "third" };
  vi.setSystemTime(start + 29_000);
  await drain();
  expect(send).toHaveBeenCalledTimes(2);
  vi.setSystemTime(start + 30_000);
  await drain();
  expect(send).toHaveBeenCalledTimes(3);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, done: true });
});

it("preserves B's own remaining attempts after returning to a protected A, including after restart", async () => {
  const { service, config, drain, reopen } = setup();
  const start = Date.now();
  const original = config.embedding.actualModelContext!;
  const other = { ...original, ownerAccountId: "other" };
  const calls: number[] = [];
  mockEmbeddings(async () => {
    calls.push((Date.now() - start) / 1000);
    return config.embedding.actualModelContext === original ? uncertain() : reserved();
  });
  await drain();
  config.embedding.actualModelContext = other;
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  config.embedding.actualModelContext = original;
  vi.setSystemTime(start + 30_000);
  await drain();
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ done: true, failed: 1 });
  config.embedding.actualModelContext = other;
  const current = await reopen();
  const next = await current.rebuildEmbeddings("repair");
  for (const t of [30, 60, 149, 150, 300]) {
    vi.setSystemTime(start + t * 1000);
    await drain(current);
  }
  expect(calls).toEqual([0, 0, 30, 150]);
  expect(await current.embeddingMaintenanceProgress(next.runId)).toMatchObject({ done: true, failed: 1 });
});

it("redirects an already queued repair to the in-flight scan and checks its final vector", async () => {
  const { service, repos, drain, job, id } = setup();
  const send = vi.fn(async () => ok());
  mockEmbeddings(send);
  await drain();
  const run = await service.rebuildEmbeddings("rebuild");
  const pending = repos.runtime.enqueueJob({ ...job, id: "late-scan" });
  const [leased] = repos.runtime.leaseQueuedJobs(1);
  expect(leased?.id).toBe(pending.id);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  send.mockImplementationOnce(async () => { await gate; return ok(); });
  const running = service["workerRunner"].runLeasedEmbeddingJobs([leased!]);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await service["workerRunner"].runEmbeddingRetryOnce(5, [id]);
    expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ pending: 1, updated: 0, failed: 0 });
    expect(await service["workerRunner"].runEmbeddingRetryOnce(5, [id])).toMatchObject({ leased: 0 });
  } finally {
    release();
    await running;
  }
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, failed: 0, done: true });
  expect(send).toHaveBeenCalledTimes(2);
});

it("filters protected work out of a BYOK batch and sends the remaining inputs together", async () => {
  const { service, config, drain, repos, id, job } = setup(byokRuntimeConfig());
  const batches: number[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
    const { input } = JSON.parse(String(init.body));
    batches.push(input.length);
    return Response.json({ data: input.map(() => ({ embedding: [1, 0] })) });
  });
  // Simulate an older protected destination without injecting transport policy into BYOK.
  const [lease] = repos.runtime.leaseQueuedJobs(1);
  repos.runtime.failJob(job.id, "uncertain", new Date().toISOString(), true, lease, { blockedReason: "credit_uncertain" });
  const model = config.embedding.model;
  config.embedding.model = "other";
  await service.rebuildEmbeddings("repair");
  config.embedding.model = model;
  const memory = repos.memories.get(id)!;
  const ids = [id];
  for (const name of ["one", "two"]) {
    const copy = { ...memory, id: name, memoryValue: name, properties: { internal_info: { memory_layer: "Skill" as const } } };
    repos.memories.insert(copy);
    repos.runtime.enqueueEmbeddingRetry({ targetId: name, targetKind: "skill", vectorField: "vec",
      embedRole: "query", sourceText: name });
    ids.push(name);
  }
  const result = await service["workerRunner"].runEmbeddingRetryOnce(8, ids);
  expect(batches).toEqual([2]);
  expect(result.succeeded).toBe(2);
  expect(await drain()).toMatchObject({ embeddingRetries: { leased: 0 } });
});

it("waits out a previous destination deadline after the retry slot was replaced, then clears just that backoff", async () => {
  const { service, config, repos, drain, id } = setup();
  const start = Date.now();
  const original = config.embedding.actualModelContext!;
  const send = vi.fn(async () => ok())
    .mockImplementationOnce(async () => uncertain()).mockImplementationOnce(async () => reserved());
  mockEmbeddings(send);
  await drain();
  config.embedding.actualModelContext = { ...original, ownerAccountId: "other" };
  const first = await service.rebuildEmbeddings("repair");
  await drain();
  repos.runtime.deleteEmbeddingRetriesForMemory(id);
  expect(await service.embeddingMaintenanceProgress(first.runId)).toMatchObject({ done: true, failed: 1 });
  const next = await service.rebuildEmbeddings("repair");
  await drain();
  expect(repos.runtime.getEmbeddingRetryByTarget("skill", id, "vec")).toMatchObject({
    status: "pending", nextAttemptAt: start + 30_000, attempts: 0
  });
  vi.setSystemTime(start + 29_000);
  expect(await drain()).toMatchObject({ embeddingRetries: { leased: 0 } });
  vi.setSystemTime(start + 30_000);
  await drain();
  expect(await service.embeddingMaintenanceProgress(next.runId)).toMatchObject({ updated: 1, done: true });
  config.embedding.actualModelContext = original;
  await service.rebuildEmbeddings("rebuild");
  await drain();
  expect(send).toHaveBeenCalledTimes(3);
  const guards = repos.runtime.listKv("skill-vec:");
  expect(guards.map(row => row.value)).toEqual([expect.objectContaining({ stopped: "credit_uncertain" })]);
  expect(JSON.stringify(guards)).not.toContain("Review the diff.");
  repos.runtime.scrubImportedSkillCopies(id);
  expect(repos.runtime.listKv("skill-vec:")).toEqual([]);
});

it("keeps the job limit and its second backoff when each attempt uses a fresh destination", async () => {
  const { service, config, drain } = setup();
  const start = Date.now();
  const calls: number[] = [];
  mockEmbeddings(async () => {
    calls.push((Date.now() - start) / 1000);
    return calls.length === 1 ? ok() : reserved();
  });
  await drain();
  const run = await service.rebuildEmbeddings("rebuild");
  for (const t of [0, 29, 30, 60, 149, 150, 300]) {
    config.embedding.actualModelContext = { ...config.embedding.actualModelContext!, ownerAccountId: String(t) };
    vi.setSystemTime(start + t * 1000);
    await drain();
  }
  expect(calls).toEqual([0, 0, 30, 150]);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ done: true, failed: 1 });
});
