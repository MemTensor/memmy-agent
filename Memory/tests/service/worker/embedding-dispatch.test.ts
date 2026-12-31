import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryDb, MemoryService } from "../../../src/index.js";
import { localCalendarDate } from "@memmy/agent-source-core";
import { MEMORY_BYOK_BUDGET_KV_KEY } from "../../../src/service/memory-token-budget-ledger.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { embeddingTextForMemory } from "../../../src/service/embedding/embedding-pipeline.js";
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
  it.each(["unchanged", "input", "dimensions"])("recovers a pre-upgrade HTTP checkpoint (%s)", async change => {
    const config = accountRuntimeConfig();
    config.embedding.cache = false;
    const extraBody = Object.freeze({ dimensions: 2, input: ["must not override the checked text"] });
    config.embedding.extraBody = extraBody;
    const { db, service } = fixture.createTestService({ llm: createFailingLlm(), config, embedder: createEmbedder(config.embedding) });
    const repos = new Repositories(db.db);
    const id = seed(queue, service, repos);
    const text = queue === "embedding" ? embeddingTextForMemory(repos.memories.get(id)!) : content;
    const operation = queue === "embedding" ? "embedding.query" : "embedding.document";
    // The released client stored the response under this exact JSON order, before saving the final vector.
    const identity = { input: [change === "input" ? "older text" : text], dimensions: change === "dimensions" ? 3 : 2 };
    const key = createHash("sha256").update(JSON.stringify([operation, identity])).digest("hex") + "_0";
    const steps = JSON.stringify({ [key]: { data: [{ embedding: [0.3, 0.4] }] } });
    if (queue === "embedding_retry") {
      db.db.prepare("UPDATE embedding_retry_queue SET model_steps_json=? WHERE target_id=?").run(steps, id);
    } else {
      db.db.prepare("UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.modelSteps',json(?)) WHERE target_memory_id=? AND job_type=?")
        .run(steps, id, queue);
    }
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ input: [text], dimensions: 2 });
      return Response.json({ data: [{ embedding: [0.6, 0.8] }] });
    });
    vi.stubGlobal("fetch", send);
    await service.runWorkerOnce(10, { targetMemoryIds: [id] });
    expect(send).toHaveBeenCalledTimes(change === "unchanged" ? 0 : 1);
    expect(rows(queue, db, id)).toEqual([{ status: "succeeded", blocked_reason: null }]);
    const vector = queue === "user_memory_embedding" ? repos.userMemories.get(id)?.embedding
      : repos.vectors.getMany([id]).get(id)?.[0]?.vector;
    expect(vector?.[0]).toBeCloseTo(change === "unchanged" ? 0.3 : 0.6);
  });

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

describe.each(["user_memory_embedding", "embedding_retry"] as const)("%s with no reload notification", queue => {
  it.each(["to platform", "to BYOK", "BYOK exhausted after claim"] as const)(
    "uses the admitted model and live daily usage when switching %s", async scenario => {
      const root = fixture.createTestRoot();
      const db = new MemoryDb({ path: root + "/budget.sqlite" });
      const account = accountRuntimeConfig();
      const byok = byokRuntimeConfig();
      for (const config of [account, byok]) {
        config.tokenBudget = { dailyLimitM: 1, totalLimitM: 500 };
        config.embedding.cache = false;
      }
      const toPlatform = scenario === "to platform";
      const afterClaim = scenario === "BYOK exhausted after claim";
      let current = toPlatform ? byok : account;
      // Resolve real model delegates per fill instead of injecting a fixed fixture embedder.
      const service = new MemoryService({
        db, mode: "dev", config: current, configLoader: () => ({ config: current }),
        fetchAppMemoryBudget: async () => null, l3MachineProbe: () => new Promise(() => undefined),
        l3FieldEnvironment: () => ({ machineId: "f".repeat(64), homeDir: root, tempRoots: [] })
      });
      try {
        const repos = new Repositories(db.db);
        const id = seed(queue, service, repos);
        current = toPlatform ? account : byok;
        repos.runtime.setKv(MEMORY_BYOK_BUDGET_KV_KEY, {
          dailyUsed: afterClaim ? 0 : 1_000_000, lifetimeUsed: 1_000_000, dailyDate: localCalendarDate()
        });
        const table = queue === "embedding_retry" ? "embedding_retry_queue" : "evolution_jobs";
        if (afterClaim) {
          db.db.exec(`CREATE TEMP TRIGGER exhaust_budget AFTER UPDATE OF lease_count ON ${table}
            WHEN NEW.lease_count > OLD.lease_count BEGIN
              UPDATE runtime_kv SET value_json=json_set(value_json,'$.dailyUsed',1000000)
                WHERE key='${MEMORY_BYOK_BUDGET_KV_KEY}';
            END`);
        }
        const sends: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
          if (!String(url).endsWith("/embeddings")) return Response.json({ code: 0 });
          sends.push(String(url));
          return ok();
        });
        const signal = AbortSignal.timeout(3000);
        await service.runWorkerOnce(4, { targetMemoryIds: [id], priorityCohortOnly: true }, { continuous: true, signal });
        expect(signal.aborted).toBe(false);
        expect(db.db.prepare(`SELECT lease_count FROM ${table} WHERE id=?`).pluck().get(id))
          .toBe(toPlatform || afterClaim ? 1 : 0);
        expect(sends).toEqual(toPlatform ? [account.embedding.endpoint + "/embeddings"] : []);
        expect(rows(queue, db, id)).toEqual([{
          status: toPlatform ? "succeeded" : queue === "embedding_retry" ? "pending" : "queued", blocked_reason: null
        }]);
        if (!toPlatform) expect(service.nextWorkerRunAt()).toBeGreaterThan(Date.now());
      } finally {
        await service.stop();
        db.close();
      }
    }
  );
});
