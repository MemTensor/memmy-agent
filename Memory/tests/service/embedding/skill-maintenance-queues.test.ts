import "../../fixtures/isolated-user-home.js";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDb, type MemoryService } from "../../../src/index.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { accountRuntimeConfig, byokRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await fixture.cleanup();
});

function scan(service: MemoryService, content = "Review the diff.") {
  return service.reconcileAgentSkills({
    namespace: { userId: "skill-reconcile-user", source: "claude_code", profileId: "default" },
    sourceAgentId: "codex", complete: true,
    skills: [{
      sourceSkillId: "review", sourceSkillPath: "/skills/review/SKILL.md", title: "Review", content,
      contentHash: createHash("sha256").update(content).digest("hex"), modifiedAt: "2026-10-01T00:00:00.000Z"
    }]
  }).skills[0]!.memoryId!;
}

function setup(config = accountRuntimeConfig(), dimensions = 2) {
  vi.useFakeTimers({ toFake: ["Date"] });
  config.embedding = { ...config.embedding, extraBody: { dimensions }, cache: false };
  const first = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
  const id = scan(first.service);
  const repos = new Repositories(first.db.db);
  const job = repos.runtime.getPendingJob(id, "embedding")!;
  const drain = (service = first.service) => service.runWorkerOnce(10, { targetMemoryIds: [id] });
  const reopen = async () => {
    const path = first.root + "/restart.sqlite";
    await first.db.db.backup(path);
    const db = new MemoryDb({ path });
    return fixture.createTestMemoryService({ config, mode: "dev", db, embedder: createEmbedder(config.embedding) });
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

it.each(["content", "vector", "generation"])("does not report an update when the %s changed before progress was read", async change => {
  const { service, id, drain, repos } = setup();
  mockEmbeddings(async () => ok());
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  const current = repos.memories.get(id)!;
  if (change === "vector") repos.memories.deleteVector(id, "vec");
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

it("allows repair after a real account recovery but not before", async () => {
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
  const run = await service.rebuildEmbeddings("repair");
  await drain();
  expect(calls).toBe(2);
  expect(await service.embeddingMaintenanceProgress(run.runId)).toMatchObject({ updated: 1, done: true });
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

describe.each(["repair", "rebuild"] as const)("Skill %s after a dimension correction", mode => {
  it("sends the corrected request once and persists a vector of the requested size", async () => {
    const { service, config, drain, id, db, reopen } = setup(byokRuntimeConfig(), 2048);
    const dimensions: number[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
      if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
      const { dimensions: n } = JSON.parse(String(init.body));
      dimensions.push(n);
      return n === 2048 ? Response.json({ error: { message: "unsupported dimensions" } }, { status: 400 })
        : Response.json({ data: [{ embedding: Array(n).fill(0.1) }] });
    });
    await drain();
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
