import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDb, type MemoryService } from "../../../src/index.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { stableHash } from "../../../src/utils/id.js";
import { accountRuntimeConfig, byokRuntimeConfig, createFailingLlm, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fixture.cleanup();
});

const content = "Review the diff.";
function scan(service: MemoryService) {
  return service.reconcileAgentSkills({
    namespace: { userId: "skill-reconcile-user", source: "claude_code", profileId: "default" },
    sourceAgentId: "codex", complete: true,
    skills: [{
      sourceSkillId: "review", sourceSkillPath: "/skills/review/SKILL.md", title: "Review", content,
      contentHash: createHash("sha256").update(content).digest("hex"), modifiedAt: "2026-10-01T00:00:00.000Z"
    }]
  }).skills[0]!.memoryId!;
}

type Queue = "embedding" | "user_memory_embedding" | "embedding_retry";
function seed(queue: Queue, service: MemoryService, repos: Repositories) {
  if (queue === "embedding") return scan(service);
  const at = new Date().toISOString();
  const id = "test-memory";
  if (queue === "user_memory_embedding") {
    repos.userMemories.insert({
      id, sourceTurnId: id, userId: "local-user", memoryTypes: [], content, normalizedUserTextHash: stableHash(content),
      sourceTurnRefs: [], status: "active", createdAt: at, updatedAt: at
    });
    repos.runtime.enqueueJob({ id, jobType: queue, status: "queued", targetMemoryId: id, userId: "local-user",
      payload: { contentHash: stableHash(content) }, attempts: 0, maxAttempts: 3, createdAt: at, updatedAt: at });
  } else {
    repos.memories.insert({
      id, timeline: at, userId: "local-user", memoryType: "TraceMemory", status: "activated", visibility: "private",
      memoryValue: content, tags: [], info: {}, properties: { internal_info: { memory_layer: "L1" } },
      memoryLayer: "L1", version: 1, createdAt: at, updatedAt: at
    });
    repos.runtime.enqueueEmbeddingRetry({ id, targetKind: "trace", targetId: id, vectorField: "vec_summary", sourceText: content });
  }
  return id;
}

function rows(queue: Queue, db: MemoryDb, id: string) {
  return db.db.prepare(queue === "embedding_retry"
    ? "SELECT status, blocked_reason FROM embedding_retry_queue WHERE target_id=?"
    : "SELECT status, blocked_reason FROM evolution_jobs WHERE target_memory_id=? AND job_type IN ('embedding','user_memory_embedding')"
  ).all(id);
}
const ok = () => Response.json({ data: [{ embedding: [0.3, 0.4] }] });

describe.each(["embedding", "user_memory_embedding", "embedding_retry"] as const)("%s paid dispatch", queue => {
  it.each(["before send", "in flight", "response saved"] as const)("recovers a database snapshot taken %s", async stage => {
    const config = accountRuntimeConfig();
    config.embedding.cache = false;
    const embedder = createEmbedder(config.embedding);
    const { db, root, service } = fixture.createTestService({ llm: createFailingLlm(), config, embedder });
    const id = seed(queue, service, new Repositories(db.db));
    const snapshot = root + "/crash.sqlite";
    const request = { targetMemoryIds: [id] };
    const embedOne = embedder.embedOne.bind(embedder);
    vi.spyOn(embedder, "embedOne").mockImplementation(async (text, role) => {
      if (stage === "before send") await db.db.backup(snapshot);
      const vector = await embedOne(text, role);
      if (stage === "response saved") await db.db.backup(snapshot);
      return vector;
    });
    const send = vi.fn(async () => {
      if (stage === "in flight") await db.db.backup(snapshot);
      return ok();
    });
    vi.stubGlobal("fetch", send);
    await service.runWorkerOnce(10, request);
    expect(send).toHaveBeenCalledOnce();
    expect(rows(queue, db, id)).toEqual([{ status: "succeeded", blocked_reason: null }]);

    // Discard work performed after the snapshot, including the old process's model cache.
    send.mockClear().mockImplementation(async () => ok());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 600_000);
    const restored = new MemoryDb({ path: snapshot });
    const restarted = fixture.createTestMemoryService({ db: restored, llm: createFailingLlm(), config, embedder: createEmbedder(config.embedding), mode: "dev" });
    for (let i = 0; i < 2; i++) {
      restarted.reconcileWorkerStartup();
      if (queue === "embedding") expect(scan(restarted)).toBe(id);
      await restarted.runWorkerOnce(10, request);
    }
    expect(send).toHaveBeenCalledTimes(stage === "before send" ? 1 : 0);
    expect(rows(queue, restored, id)).toEqual([stage === "in flight"
      ? { status: queue === "embedding_retry" ? "failed" : "dead_letter", blocked_reason: "credit_uncertain" }
      : { status: "succeeded", blocked_reason: null }]);
  });

  it("fences a late response and stops the replacement lease without another attempt", async () => {
    const config = accountRuntimeConfig();
    const { db, service } = fixture.createTestService({ llm: createFailingLlm(), config, embedder: createEmbedder(config.embedding) });
    const id = seed(queue, service, new Repositories(db.db));
    const send = vi.fn(async () => ok()).mockImplementationOnce(async () => {
      // Expire the active lease while the response is in transit, without a process restart.
      if (queue === "embedding_retry") {
        db.db.prepare("UPDATE embedding_retry_queue SET lease_until=0 WHERE target_id=?").run(id);
      } else {
        db.db.prepare("UPDATE evolution_jobs SET leased_until=NULL WHERE target_memory_id=? AND job_type=?").run(id, queue);
      }
      return ok();
    });
    vi.stubGlobal("fetch", send);
    for (let i = 0; i < 3; i++) await service.runWorkerOnce(10, { targetMemoryIds: [id] });
    expect(send).toHaveBeenCalledOnce();
    expect(rows(queue, db, id)).toEqual([{
      status: queue === "embedding_retry" ? "failed" : "dead_letter", blocked_reason: "credit_uncertain"
    }]);
    const failures = queue === "embedding_retry"
      ? db.db.prepare("SELECT attempts FROM embedding_retry_queue WHERE target_id=?").pluck().get(id)
      : db.db.prepare("SELECT failure_count FROM evolution_jobs WHERE target_memory_id=? AND job_type=?").pluck().get(id, queue);
    expect(failures).toBe(0);
  });

  it("keeps the reservation backoff after an explicit rejection", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    const { db, service } = fixture.createTestService({ llm: createFailingLlm(), config, embedder: createEmbedder(config.embedding) });
    const id = seed(queue, service, new Repositories(db.db));
    const send = vi.fn(async () => ok()).mockResolvedValueOnce(Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 }));
    vi.stubGlobal("fetch", send);
    const run = () => service.runWorkerOnce(10, { targetMemoryIds: [id] });
    await run();
    vi.setSystemTime(Date.now() + 29_999);
    await run();
    expect(send).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 1);
    await run();
    expect(send).toHaveBeenCalledTimes(2);
    expect(rows(queue, db, id)).toEqual([{ status: "succeeded", blocked_reason: null }]);
  });
});

it.each([true, false])("requires the durable pre-send write only for platform embeddings (account=%s)", async account => {
  const config = account ? accountRuntimeConfig() : byokRuntimeConfig();
  const { service, db } = fixture.createTestService({ llm: createFailingLlm(), config, embedder: createEmbedder(config.embedding) });
  const id = scan(service);
  db.db.exec(`CREATE TRIGGER reject_marker BEFORE UPDATE OF blocked_reason ON evolution_jobs
    WHEN NEW.blocked_reason='embedding_dispatch' BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
  const send = vi.fn(async () => ok());
  vi.stubGlobal("fetch", send);
  await service.runWorkerOnce(1, { targetMemoryIds: [id] });
  expect(send).toHaveBeenCalledTimes(account ? 0 : 1);
  expect(rows("embedding", db, id)).toEqual([{ status: account ? "failed" : "succeeded", blocked_reason: null }]);
});
