import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MEMMY_CONFIG, MemoryDb, createMemoryHttpServer, type LlmClient } from "../../../src/index.js";
import type { LlmMessage } from "../../../src/model/types.js";
import { ModelExecutionInterruptedError } from "../../../src/model/execution-continuity.js";
import { ObservationMemoryPipeline } from "../../../src/service/evidence/observation-memory-pipeline.js";
import { closeMemoryHttpServer } from "../../../src/server/http.js";
import { observationMemoryState } from "../../../src/service/observation-memory-state.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { createMemoryServiceFixture, runWorkerRoundsWithDueRetries } from "../../fixtures/memory-service-fixture.js";

const { cleanup, createTestMemoryService, createTestService } = createMemoryServiceFixture();
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await closeMemoryHttpServer(server);
  await cleanup();
});

const namespace = { source: "memmy", profileId: "default", userId: "history-recovery-user" };
const revision = "2026-10-19T12:00:00.000Z";

describe("History recovery across runtime lifecycle", () => {
  it.each(["startup", "config reload"] as const)("recovers five exhausted observation failures on %s without manual retry", async (lifecycle) => {
    let validOutput = false;
    const llm: LlmClient = {
      config: DEFAULT_MEMMY_CONFIG.summary,
      isConfigured: () => true,
      complete: async () => "",
      status: () => ({ provider: "test", configured: true, remote: false }),
      async completeJson<T extends Record<string, unknown>>(messages: LlmMessage[]) {
        const input = JSON.parse(messages[1]!.content) as { sources: Array<{ id: string; content: string }> };
        const source = input.sources.find((item) => item.content.includes("The A17 order review"))!;
        const fact = validOutput
          ? source.content.match(/The A17 order review for source \d must retain locked production orders\./u)![0]
          : "All locked production orders were rescheduled.";
        return { keep: true, title: "A17 production constraint", summary: fact,
          items: [{ category: "constraint", text: fact, source_memory_id: source.id, evidence_quote: fact }] } as unknown as T;
      }
    };
    const skillLlm: LlmClient = { ...llm, async completeJson<T extends Record<string, unknown>>() {
      return { create: true, name: "review_a17_production", summary: "Review A17 production while preserving locked orders.",
        trigger: "When planning the A17 order", selectedActionIds: ["a1", "a2", "a3", "a4"] } as unknown as T;
    } };
    const db = new MemoryDb({ path: ":memory:" });
    let service = createTestMemoryService({ db, mode: "dev", config: DEFAULT_MEMMY_CONFIG,
      configLoader: () => ({ config: DEFAULT_MEMMY_CONFIG }), llm, skillLlm });
    const repos = new Repositories(db.db);
    const sourceRecordIds = Array.from({ length: 5 }, (_value, index) => `recovery-window-${index}`);
    const baseEvidence = { action: "upsert" as const, source: "computer_history", namespace, revision,
      title: "A17 production review", summary: "Preserve locked orders when reviewing A17 production.",
      startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-19T10:10:00.000Z" };
    const rows = sourceRecordIds.map((sourceRecordId, index) => service.syncExternalEvidence({ ...baseEvidence, sourceRecordId,
      content: `**Production constraint**: The A17 order review for source ${index} must retain locked production orders.` }));
    // Lifecycle recovery starts from exhausted failures; make only these retries
    // due explicitly instead of bypassing the production backoff rule.
    await runWorkerRoundsWithDueRetries(service, db, rows.map(row => row.id), 3);
    for (const row of rows) {
      expect(service.memoryProcessingStatus([row.id]).items[0]).toMatchObject({
        state: "failed", stage: "summary", attemptCount: 3, manualRetryCount: 0,
        errorMessage: expect.stringContaining("quote_grounding")
      });
    }

    const aggregate = service.syncExternalEvidence({ ...baseEvidence, sourceRecordId: "recovery-six-hour-summary",
      content: "Six hours of A17 production planning observations.", parentSourceRecordIds: sourceRecordIds });
    const suggestion = { source: "computer_history", namespace, revision, groupId: "a17-production-recovery",
      sourceRecordIds: sourceRecordIds.slice(0, 2), actions: [
        { sourceRecordId: sourceRecordIds[0]!, text: "Open the A17 order" },
        { sourceRecordId: sourceRecordIds[0]!, text: "Review the production requirement" },
        { sourceRecordId: sourceRecordIds[1]!, text: "Identify locked production orders" },
        { sourceRecordId: sourceRecordIds[1]!, text: "Preserve the locked production schedule" }
      ] };
    await expect(service.suggestExternalEvidenceSkill(suggestion)).rejects.toThrow("source meaningful memory requires retry");

    validOutput = true;
    if (lifecycle === "startup") {
      await service.stop();
      service = createTestMemoryService({ db, mode: "dev", config: DEFAULT_MEMMY_CONFIG,
        configLoader: () => ({ config: DEFAULT_MEMMY_CONFIG }), llm, skillLlm });
      // Exercise the actual HTTP startup worker used by a newly activated runtime.
      const server = createMemoryHttpServer({ auth: { allowAnonymous: true }, service, workerStartupFallbackMs: 0 });
      servers.push(server);
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    } else {
      service.reloadConfig();
      for (const row of rows) expect(service.memoryProcessingStatus([row.id]).items[0]).toMatchObject({
        state: "summary_pending", attemptCount: 0, manualRetryCount: 0
      });
    }

    await vi.waitFor(async () => {
      if (lifecycle === "config reload") await service.runWorkerOnce(100);
      for (const row of [...rows, aggregate]) expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("ready");
    }, { timeout: 5_000, interval: 20 });

    for (const row of rows) {
      expect(service.memoryProcessingStatus([row.id]).items[0]).toMatchObject({
        state: "ready", manualRetryCount: 0, errorCode: null, errorMessage: null, failedAt: null
      });
      expect(observationMemoryState(repos.memories.get(row.id)!)).toMatchObject({ status: "processed" });
      expect(db.db.prepare("SELECT status, attempts FROM evolution_jobs WHERE target_memory_id = ? AND job_type = 'observation_extract' ORDER BY created_at, id")
        .all(row.id)).toEqual(expect.arrayContaining([{ status: "dead_letter", attempts: 3 }, { status: "succeeded", attempts: 1 }]));
    }
    expect(observationMemoryState(repos.memories.get(aggregate.id)!)).toMatchObject({ status: "processed" });
    expect(await service.suggestExternalEvidenceSkill(suggestion)).toMatchObject({ status: "active" });
  });
});

const interruption = new ModelExecutionInterruptedError(45_000);

const legacyEvidence = {
  action: "upsert" as const, source: "computer_history", namespace, revision,
  title: "Production review", summary: "Retain locked orders.", content: "Locked orders must be retained.",
  startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-19T10:10:00.000Z"
};

const failingModel: LlmClient = {
  config: DEFAULT_MEMMY_CONFIG.summary,
  isConfigured: () => true,
  complete: async () => "",
  status: () => ({ provider: "test", configured: true, remote: false }),
  async completeJson() { throw new Error("new provider failure"); }
};

function exhaustLegacyJob(repos: Repositories, memoryId: string, lastError = interruption.message, code = interruption.code) {
  const job = repos.runtime.getPendingJob(memoryId, "observation_extract")!;
  for (let attempt = 1; attempt <= job.maxAttempts; attempt++) {
    const [leased] = repos.runtime.leaseQueuedJobs(1, 60, [memoryId]);
    repos.runtime.failJob(job.id, attempt === job.maxAttempts ? lastError : "prior provider failure",
      new Date().toISOString(), false, leased!);
    repos.runtime.requeueFailedJobs(1, new Date().toISOString(), [memoryId]);
  }
  const previous = repos.runtime.getJob(job.id)!;
  expect(previous).toMatchObject({ status: "dead_letter", failureCount: job.maxAttempts, lastError });
  repos.processing.update(memoryId, {
    state: "failed", stage: "summary", activeJobId: null, attemptCount: job.maxAttempts, retryAction: "retry",
    errorCode: code, errorMessage: lastError, failedAt: previous.updatedAt
  });
  return previous;
}

describe("historical execution interruption credit", () => {
  it("rolls back interrupted enqueue, grants a single attempt and retains the exhausted original job", async () => {
    const { service, db } = createTestService({ llm: failingModel });
    const row = service.syncExternalEvidence({ ...legacyEvidence, sourceRecordId: "interruption-credit" });
    const repos = new Repositories(db.db);
    const previous = exhaustLegacyJob(repos, row.id);
    const original = repos.memories.get(row.id)!;
    const originalProcessing = repos.processing.get(row.id);
    const broken = new ObservationMemoryPipeline({
      repos, llm: failingModel, nowIso: () => new Date().toISOString(), namespaceIdFromMemory: () => "test",
      enqueueJob: () => { throw new Error("interrupted enqueue transaction"); },
      scheduleEmbeddingAfterTextUpdate: () => {}
    });
    expect(() => broken.backfill(1)).toThrow("interrupted enqueue transaction");
    expect(repos.memories.get(row.id)).toEqual(original);
    expect(repos.processing.get(row.id)).toEqual(originalProcessing);
    expect(repos.runtime.getJob(previous.id)).toEqual(previous);
    expect(repos.runtime.getPendingJob(row.id, "observation_extract")).toBeUndefined();

    await service.stop();
    const open = () => createTestMemoryService({ db, mode: "dev", config: DEFAULT_MEMMY_CONFIG,
      configLoader: () => ({ config: DEFAULT_MEMMY_CONFIG }), llm: failingModel });
    const restored = open();
    restored.reconcileWorkerStartup();
    const next = repos.runtime.getPendingJob(row.id, "observation_extract")!;
    expect(next).toMatchObject({ maxAttempts: 1, attempts: 0, payload: { previousJobId: previous.id } });
    expect(observationMemoryState(repos.memories.get(row.id)!)).toMatchObject({
      generation: observationMemoryState(original)?.generation,
      execution_interruption_recovery_v1: { previous_job_id: previous.id, credited_attempts: 1 }
    });
    expect(await restored.runWorkerOnce(1, { targetMemoryIds: [row.id] })).toMatchObject({ failed: 1 });
    expect(repos.runtime.getJob(next.id)).toMatchObject({
      status: "dead_letter", failureCount: 1, lastError: "new provider failure"
    });
    await restored.stop();
    const reopened = open();
    reopened.reconcileWorkerStartup();
    reopened.reloadConfig();
    expect(repos.runtime.getPendingJob(row.id, "observation_extract")).toBeUndefined();
    expect(repos.runtime.getJob(previous.id)).toEqual(previous);
  });

  it.each(["This operation was aborted", "The operation was aborted."])(
    "keeps an exhausted legacy abort failed across restarts and reload until manual retry: %s", async (message) => {
      const { service, db } = createTestService({ llm: failingModel });
      const row = service.syncExternalEvidence({ ...legacyEvidence, sourceRecordId: "legacy-abort" });
      const repos = new Repositories(db.db);
      const previous = exhaustLegacyJob(repos, row.id, message, "processing_failed");
      const failed = repos.processing.get(row.id);
      await service.stop();
      const open = () => createTestMemoryService({ db, mode: "dev", config: DEFAULT_MEMMY_CONFIG,
        configLoader: () => ({ config: DEFAULT_MEMMY_CONFIG }), llm: failingModel });
      const restored = open();
      restored.reconcileWorkerStartup();
      expect(repos.processing.get(row.id)).toEqual(failed);
      await restored.stop();
      const reopened = open();
      reopened.reconcileWorkerStartup();
      reopened.reloadConfig();
      expect(repos.processing.get(row.id)).toEqual(failed);
      expect(repos.runtime.latestJobForTarget(row.id, "observation_extract")).toEqual(previous);
      expect(observationMemoryState(repos.memories.get(row.id)!)?.execution_interruption_recovery_v1).toBeUndefined();
      expect(reopened.retryMemoryProcessing(row.id, { namespace })).toMatchObject({ accepted: true,
        job: { jobType: "observation_extract" } });
    });

  it("requires matching sources, generations, processing state and explicit pause evidence", () => {
    const { service, db } = createTestService({ llm: failingModel });
    const repos = new Repositories(db.db);
    const cases = ["eligible", "changed-revision", "changed-generation", "other-source", "different-job",
      "changed-abort-source", "real-timeout", "provider-message"] as const;
    const rows = Object.fromEntries(cases.map(name => [name,
      service.syncExternalEvidence({ ...legacyEvidence, sourceRecordId: name })])) as Record<typeof cases[number], ReturnType<typeof service.syncExternalEvidence>>;
    const oldJobs = cases.map(name => {
      if (name === "changed-abort-source") return exhaustLegacyJob(repos, rows[name].id, "This operation was aborted", "processing_failed");
      if (name === "real-timeout") return exhaustLegacyJob(repos, rows[name].id, "Model request timed out", "transient_provider_error");
      if (name === "provider-message") return exhaustLegacyJob(repos, rows[name].id, interruption.message, "transient_provider_error");
      return exhaustLegacyJob(repos, rows[name].id);
    });

    const revise = (name: typeof cases[number], path: string, value: string) => {
      db.db.prepare("UPDATE memories SET properties_json = json_set(properties_json, ?, ?) WHERE id = ?")
        .run(`$.internal_info.${path}`, value, rows[name].id);
    };
    revise("changed-revision", "external_evidence.revision", "new-source-revision");
    revise("changed-abort-source", "external_evidence.revision", "new-source-revision");
    revise("changed-generation", "observation_memory.generation", "new-generation");
    revise("other-source", "external_evidence.source", "another_source");
    repos.processing.update(rows["different-job"].id, { activeJobId: oldJobs[0]!.id });

    service.reconcileWorkerStartup();
    expect(repos.runtime.getPendingJob(rows.eligible.id, "observation_extract")?.maxAttempts).toBe(1);
    for (const name of ["changed-revision", "changed-generation", "other-source", "different-job"] as const) {
      expect(repos.runtime.getPendingJob(rows[name].id, "observation_extract")).toBeUndefined();
    }
    for (const name of ["changed-abort-source", "real-timeout", "provider-message"] as const) {
      expect(repos.runtime.getPendingJob(rows[name].id, "observation_extract")?.maxAttempts).toBe(3);
    }
    for (const name of cases.filter(name => name !== "eligible")) {
      expect(observationMemoryState(repos.memories.get(rows[name].id)!)?.execution_interruption_recovery_v1).toBeUndefined();
    }
    expect(oldJobs.map(job => repos.runtime.getJob(job.id))).toEqual(oldJobs);
  });
});
