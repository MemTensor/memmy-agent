import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jobTypeConsumesMemoryBudget } from "@memmy/agent-source-core";
import { MemoryDb } from "../../../src/storage/db.js";
import { Repositories, type EvolutionJobRecord } from "../../../src/storage/repositories.js";
import { WorkerRunner, type WorkerRunnerDeps } from "../../../src/service/worker/worker-runner.js";
import { JOB_POLICY_VERSION } from "../../../src/service/worker/job-policy-registry.js";
import { createCapturingEmbedder } from "../../fixtures/memory-service-fixture.js";

const at = "2026-10-22T00:00:00.000Z";
const epoch = Date.parse(at);
const resources: Array<{ root: string; db: MemoryDb }> = [];
function harness() {
  const root = mkdtempSync(join(tmpdir(), "memmy-worker-shadow-"));
  const db = new MemoryDb({ path: join(root, "memory.sqlite") });
  resources.push({ root, db });
  const repos = new Repositories(db.db);
  const executed: string[] = [];
  const deps: WorkerRunnerDeps = {
    repos, embedder: createCapturingEmbedder([]), capture: { embedAfterCapture: true },
    embeddingRetryWorkerId: "shadow-test", memoryAddEnabled: () => true,
    memoryBudgetPaused: () => false, memoryBudgetJobConsumes: () => false,
    memoryBudgetModelSources: () => ({ embedding: { mode: "local" } }),
    memoryBudgetNextWakeAtMs: () => Date.now(), summaryModelConfigured: () => true,
    scheduling: { algorithm: "wrr" },
    nowIso: () => new Date().toISOString(), encodeChangeCursor: String,
    namespaceIdFromMemory: () => "synthetic",
    runWorkerNoWrite: async () => { throw new Error("unexpected disabled worker"); },
    restartFailedProcessing: () => 0,
    previewPolicyEvidenceReconciliation: () => ({ orphanPolicyIds: [], affectedWorldModelIds: [], affectedSkillIds: [], restorablePolicyIds: [] }),
    reconcileOrphanedPolicies: () => 0,
    enqueueJob: () => { throw new Error("unexpected startup enqueue"); },
    enqueueEmbeddingRetry: () => { throw new Error("unexpected replacement"); },
    appendJobChange: () => {}, appendEmbeddingRetryChange: () => {},
    jobHandlers: { processJob: async (job) => { executed.push(job.id); } },
    embeddingJobs: {
      prepareEmbeddingJob: () => { throw new Error("unexpected main embedding"); },
      applyEmbeddingVector: () => {}, enqueueEmbeddingRetryAfterFailure: () => false,
      persistEmbeddingVector: (input) => {
        const memory = repos.memories.get(input.memoryId)!;
        input.finalize?.(memory, false, new Date().toISOString());
        return memory;
      }
    }
  };
  const runner = new WorkerRunner(deps);
  function job(id: string, jobType: EvolutionJobRecord["jobType"] = "reflection", targetMemoryId?: string, payload: Record<string, unknown> = {}) {
    return repos.runtime.enqueueJob({ id, jobType, userId: "user", targetMemoryId,
      payload, status: "queued", attempts: 0, maxAttempts: 3, createdAt: at, updatedAt: at });
  }
  function retry(id: string) {
    db.db.prepare(`INSERT INTO memories(id,timeline,user_id,memory_value,memory_layer,created_at,updated_at)
      VALUES (?,?,'user','synthetic','L1',?,?)`).run(id, at, at, at);
    return repos.runtime.enqueueEmbeddingRetry({ id, targetKind: "trace", targetId: id,
      vectorField: "vec_summary", sourceText: "synthetic", now: epoch });
  }
  return { db, repos, deps, runner, job, retry, executed };
}
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();
  for (const { root, db } of resources.splice(0)) {
    if (db.db.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("production scheduling without comparison queries", () => {
  it.each([undefined, "1"])("only reads candidates for real claims with the former Shadow flag set to %s", async (flag) => {
    vi.stubEnv("MEMMY_WORKER_SCHEDULER_SHADOW", flag);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    const h = harness();
    const { runtime } = h.repos;
    const previews = [
      vi.spyOn(runtime, "previewQueuedJobs"),
      vi.spyOn(runtime, "previewDueEmbeddingRetries"),
      vi.spyOn(runtime.scheduling, "refreshPolicies"),
      vi.spyOn(runtime.scheduling, "pendingPolicyCount"),
      vi.spyOn(runtime.scheduling, "unregisteredPolicyCount")
    ];
    const candidates = vi.spyOn(runtime.scheduling, "candidates");
    const pages = vi.spyOn(runtime.scheduling, "candidatePage");
    const active = vi.spyOn(runtime.scheduling, "refreshActivePolicies");
    h.job("old");
    h.job("new");
    expect(runtime.getJob("new")!.policyVersion).toBe(JOB_POLICY_VERSION);
    h.db.db.exec("UPDATE evolution_jobs SET policy_version = 0, queue_lane = 'import' WHERE id = 'old'");
    expect(await h.runner.runWorkerOnce(1)).toMatchObject({ leased: 1, succeeded: 1 });
    expect(runtime.getJob("old")).toMatchObject({ queueLane: "evolution", policyVersion: JOB_POLICY_VERSION });
    vi.setSystemTime(epoch + 6_000);
    h.db.db.exec("UPDATE evolution_jobs SET status = 'queued', attempts = 0 WHERE id = 'old'");
    expect(runtime.getJob("old")!.policyVersion).toBeNull();
    h.retry("retry");
    h.db.db.exec("UPDATE embedding_retry_queue SET policy_version = NULL");
    expect(await h.runner.runWorkerOnce(3)).toMatchObject({ succeeded: 2, embeddingRetries: { succeeded: 1 } });
    expect(h.executed).toEqual(["old", "old", "new"]);
    expect(runtime.getJob("old")!.policyVersion).toBe(JOB_POLICY_VERSION);
    vi.setSystemTime(epoch + 12_000);
    expect((await h.runner.runWorkerOnce(1)).leased).toBe(0);
    expect(active).toHaveBeenCalled();
    expect(pages).toHaveBeenCalled();
    for (const preview of previews) expect(preview).not.toHaveBeenCalled();
    for (const [input] of candidates.mock.calls) expect(input.includeUnregistered).toBe(true);
  });

  it("applies target filters to both queues", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(epoch);
    const h = harness(); h.job("target-job", "import_summary", "target-A"); h.job("other-job", "import_summary", "target-B"); h.retry("target-B");
    expect((await h.runner.runWorkerOnce(4, { targetMemoryIds: ["target-A"] })).leased).toBe(1);
    expect(h.executed).toEqual(["target-job"]);
    expect(h.repos.runtime.getJob("other-job")!.status).toBe("queued");
    expect(h.repos.runtime.getEmbeddingRetry("target-B")!.status).toBe("pending");
  });

  it("holds summary jobs while allowing embedding retries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(epoch);
    const h = harness(); h.job("held-summary", "import_summary"); h.job("reflection"); h.retry("retry");
    h.deps.summaryModelConfigured = () => false;
    const result = await h.runner.runWorkerOnce(4);
    expect(result).toMatchObject({ leased: 1, succeeded: 1, embeddingRetries: { leased: 1, succeeded: 1 } });
    expect(h.repos.runtime.getJob("held-summary")!.status).toBe("queued");
  });

  it("keeps budget-gated models and retries out of execution", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(epoch);
    const h = harness(); h.job("held-summary", "import_summary"); h.job("held-evolution"); h.job("database-only", "l2_association"); h.retry("held-retry");
    const sources = { memory_summary: { source: "byok" }, memory_evolution: { source: "byok" }, embedding: { source: "byok", mode: "remote" } };
    h.deps.memoryBudgetPaused = () => true;
    h.deps.memoryBudgetModelSources = () => sources;
    h.deps.memoryBudgetJobConsumes = (type) => jobTypeConsumesMemoryBudget(type, sources);
    expect(await h.runner.runWorkerOnce(4)).toMatchObject({ leased: 1, succeeded: 1, embeddingRetries: { leased: 0 } });
    expect(h.executed).toEqual(["database-only"]);
    expect(h.repos.runtime.getEmbeddingRetry("held-retry")!.status).toBe("pending");
  });
});
