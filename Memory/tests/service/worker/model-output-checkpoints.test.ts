import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemmyConfig } from "../../../src/config/index.js";
import { traceMetaFromMemory } from "../../../src/algorithm/plugin-algorithms.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { rejectModelOutput, withCreditCheckpoints } from "../../../src/model/credit-checkpoint.js";
import { createLlmClient } from "../../../src/model/llm.js";
import { upsertL2Candidate } from "../../../src/service/evolution/l2-candidate-service.js";
import { Repositories, RuntimeRepository, type EvolutionJobRecord } from "../../../src/storage/repositories.js";
import {
  accountRuntimeConfig, addAgentSourceImport, createMemoryServiceFixture,
  LEGACY_TEST_CONFIG, settleCaptureAssignments
} from "../../fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
const namespace = { source: "codex", profileId: "default", userId: "test", sessionKey: "checkpoint" };
const query = "Check unrounded totals before export";
const answer = "Found an export mismatch.";
const invalid = { unexpected: true };

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await fixture.cleanup();
});

// Mock the transport, not the LLM: the real HTTP client must write and read each checkpoint.
function responses(...outputs: unknown[]) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const body = String(init.body);
    calls.push(body);
    const output = outputs.shift();
    if (output instanceof Response) return output;
    if (output === undefined) throw new Error("unexpected model call");
    const content = typeof output === "string" ? output : JSON.stringify(output);
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  return calls;
}

type Fixture = ReturnType<typeof fixture.createTestService>;

function isolate({ db, service }: Fixture, type: EvolutionJobRecord["jobType"]) {
  const repos = new Repositories(db.db);
  const job = repos.runtime.listJobs(undefined, 100).find(item => item.jobType === type);
  if (!job) throw new Error(`expected ${type} job`);
  // Keep unrelated capture work from consuming a scripted response. Only advance retry time.
  db.db.prepare("UPDATE evolution_jobs SET status='succeeded' WHERE id<>?").run(job.id);
  const run = async () => {
    const due = repos.runtime.getJob(job.id)?.availableAt;
    if (due) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(due));
    }
    await service.runWorkerOnce(1);
    return repos.runtime.getJob(job.id)!;
  };
  return { run, repos, job };
}

async function capture(context: Fixture) {
  const session = context.service.openSession({
    namespace, l3WorldModelProtocolVersion: 2, l3WorldModelTransition: "resume_only",
    workspaceUri: pathToFileURL(context.root).href, workspaceHostId: "b".repeat(64)
  });
  const turn = await context.service.completeTurn("one", {
    sessionId: session.sessionId, query, answer, status: "succeeded",
    toolCalls: [{ id: "c", name: "exec_command", input: { cmd: "npm test", workdir: context.root }, success: false }],
    toolResults: [{ id: "c", name: "exec_command", output: "vitest: command not found", exitCode: 127 }]
  });
  return { session, turn };
}

const extraction = { work_memories: [{ requirement: query, reason: "Avoid rounding errors",
  evidence: [{ qa_ref: "qa_1", role: "user", quote: query }] }] };
const decision = { decisions: [{ candidate_ref: "new_1", action: "create", matched_memory_ref: null, work_topic: "Exports" }] };

async function workJob(options: Parameters<typeof fixture.createTestService>[0] = {}) {
  const config = structuredClone(accountRuntimeConfig());
  const context = fixture.createTestService({ config, ...options });
  const { session, turn } = await capture(context);
  context.service.l3WorldModelBoundary(session.sessionId, {
    requestId: "boundary", adapterId: "codex-memory", source: "codex",
    namespace: { ...namespace, projectId: session.projectId ?? undefined }, trigger: "token_compaction",
    throughL1MemoryId: turn.l1MemoryId
  });
  return isolate(context, "work_memory_extract");
}

describe("model checkpoint recovery", () => {
  it("evicts the rejected output even if a parallel call finished later", async () => {
    const calls = responses(invalid, decision, extraction);
    const llm = createLlmClient(accountRuntimeConfig().summary);
    const steps = new Map<string, unknown>();
    const run = () => withCreditCheckpoints({
      read: key => steps.get(key),
      save: (key, value) => steps.set(key, value),
      remove: key => steps.delete(key)
    }, async () => {
      const [first, second] = await Promise.all(["extract", "review"].map(operation =>
        llm.completeJson([{ role: "user", content: operation }], { operation })));
      if (first!.unexpected) rejectModelOutput(first!, new Error("invalid extraction"));
      return [first, second];
    });
    await expect(run()).rejects.toThrow("invalid extraction");
    expect(await run()).toEqual([extraction, decision]);
    expect(calls).toEqual([calls[0], calls[1], calls[0]]);
  });

  it("reuses paid extraction and regenerates only the rejected work memory decision", async () => {
    const calls = responses(extraction, { decisions: [] }, decision);
    const { run, repos } = await workJob();
    const first = await run();
    expect(first.lastError).toContain("decision count mismatch");
    expect(Object.keys(first.payload.modelSteps as object)).toHaveLength(1);
    expect(calls).toHaveLength(2);
    const second = await run();
    expect(second.status).toBe("succeeded");
    expect(second.payload.modelSteps).toBeUndefined();
    expect(calls).toEqual([calls[0], calls[1], calls[1]]);
    expect(repos.memories.list({ memoryKind: "work_memory" })).toHaveLength(1);
    const changes = repos.runtime.listChanges().filter(change => change.entityId === first.id);
    expect(changes.length).toBeGreaterThan(0);
    expect(JSON.stringify(changes)).not.toContain("modelSteps");
  });

  it("resumes after reserved balance without replaying extraction or rejecting scheduler fields", async () => {
    const calls = responses(extraction, Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 }), decision);
    const { run } = await workJob();
    expect((await run()).payload.runAfter).toBeDefined();
    expect((await run()).status).toBe("succeeded");
    expect(calls).toEqual([calls[0], calls[1], calls[1]]);
  });

  it("retains both work steps across a database failure and records usage only once", async () => {
    const calls = responses(extraction, decision);
    const record = vi.fn(() => "recorded" as const);
    const llm = createLlmClient(accountRuntimeConfig().summary, { modelRole: "memory_summary", usageRecorder: { record } });
    const { run, repos } = await workJob({ llm });
    repos.db.exec(`CREATE TEMP TRIGGER fail_work_write BEFORE INSERT ON memories
      BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`);
    const first = await run();
    expect(first.lastError).toContain("fixture write failed");
    expect(Object.keys(first.payload.modelSteps as object)).toHaveLength(2);
    repos.db.exec("DROP TRIGGER fail_work_write");
    expect((await run()).status).toBe("succeeded");
    expect(calls).toHaveLength(2);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("keeps a valid completion when the local usage recorder throws", async () => {
    const calls = responses(extraction, decision);
    const record = vi.fn(() => "recorded" as const).mockImplementationOnce(() => {
      throw new Error("fixture usage write failed");
    });
    const llm = createLlmClient(accountRuntimeConfig().summary, { modelRole: "memory_summary", usageRecorder: { record } });
    const { run } = await workJob({ llm });
    expect((await run()).lastError).toContain("fixture usage write failed");
    expect((await run()).status).toBe("succeeded");
    expect(calls).toHaveLength(2);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("stops before the review call if query embedding has an uncertain charge", async () => {
    const calls = responses(extraction, Response.json({ code: "CREDIT_CALL_UNCERTAIN" }, { status: 502 }), decision);
    const { run } = await workJob({ embedder: createEmbedder(accountRuntimeConfig().embedding) });
    expect(await run()).toMatchObject({ status: "dead_letter", blockedReason: "credit_uncertain" });
    await run();
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!)).toHaveProperty("input");
  });

  it("drops a legacy rejected response without consuming the last paid attempt", async () => {
    const calls = responses(extraction, { decisions: [] }, decision);
    const { run, repos, job } = await workJob();
    // Simulate the old writer which persisted the invalid decision, then exhausted two attempts.
    const saved = vi.spyOn(RuntimeRepository.prototype, "removeModelStep").mockImplementationOnce(() => {});
    const first = await run();
    saved.mockRestore();
    expect(Object.keys(first.payload.modelSteps as object)).toHaveLength(2);
    repos.db.prepare("UPDATE evolution_jobs SET failure_count=2, attempts=2 WHERE id=?").run(job.id);
    expect(await run()).toMatchObject({ status: "queued", failureCount: 2, attempts: 2 });
    expect(calls).toHaveLength(2);
    expect((await run()).status).toBe("succeeded");
    expect(calls).toHaveLength(3);
  });

  it("keeps failed primary calls on a manual successor so only the failed fallback runs again", async () => {
    const context = fixture.createTestService({ config: accountRuntimeConfig() });
    const calls = responses(invalid, invalid, invalid, invalid, { title: "Export", summary: "Checked totals." });
    addAgentSourceImport(context.service, namespace, query, "manual-import");
    const { run, job, repos } = isolate(context, "import_summary");
    await run();
    await run();
    expect((await run()).status).toBe("dead_letter");
    expect(calls).toHaveLength(4);
    const retry = context.service.retryMemoryProcessing(job.targetMemoryId!);
    expect(retry.accepted).toBe(true);
    const id = retry.processing.activeJobId!;
    expect(id).not.toBe(job.id);
    expect(Object.keys(repos.runtime.getJob(id)!.payload.modelSteps as object)).toHaveLength(1);
    await context.service.runWorkerOnce(1);
    expect(repos.runtime.getJob(id)?.status).toBe("succeeded");
    expect(calls).toHaveLength(5);
    expect(calls[4]).toBe(calls[1]);
  });

  it("replaces malformed JSON and stops on an uncertain bill without resending", async () => {
    const config = structuredClone(accountRuntimeConfig());
    const llm = createLlmClient({ ...config.summary, malformedRetries: 0 });
    const calls = responses("not JSON", extraction, Response.json({ code: "CREDIT_CALL_UNCERTAIN" }, { status: 502 }));
    const { run } = await workJob({ llm });
    expect((await run()).status).toBe("failed");
    expect(calls).toHaveLength(1);
    expect(await run()).toMatchObject({ status: "dead_letter", blockedReason: "credit_uncertain" });
    await run();
    expect(calls).toHaveLength(3);
  });

  it.each(["trace_summary", "import_summary", "observation_extract"] as const)(
    "retries an invalid %s response and preserves the preceding fallback inputs", async type => {
      const config = structuredClone(accountRuntimeConfig());
      config.algorithm.session.turnJudge = type === "trace_summary";
      const context = fixture.createTestService({ config });
      const { service } = context;
      const outputs = {
        trace_summary: [invalid, { relation: null, feedback: null, reason: "ok", l1: null, user: null }],
        import_summary: [invalid, invalid, { title: "Check export", summary: "Verify unrounded totals." }],
        observation_extract: [invalid, invalid, { keep: false, reason: "Incidental activity." }]
      }[type];
      const calls = responses(...outputs);
      if (type === "trace_summary") {
        await capture(context);
      } else if (type === "import_summary") {
        addAgentSourceImport(service, namespace, query, "test-import");
      } else {
        service.syncExternalEvidence({
          action: "upsert", source: "computer_history", namespace: { ...namespace, source: "memmy" },
          sourceRecordId: "2026-10-13T10-00-00-10min-summary", revision: "2026-10-13T10:10:00.000Z",
          title: "Review", summary: "Reviewed a pending approval.", content: "A purchase is awaiting approval.",
          startedAt: "2026-10-13T10:00:00.000Z", endedAt: "2026-10-13T10:10:00.000Z"
        });
      }
      const { run } = isolate(context, type);
      expect((await run()).status).toBe("failed");
      expect(calls).toHaveLength(outputs.length - 1);
      expect((await run()).status).toBe("succeeded");
      expect(calls).toHaveLength(outputs.length);
      expect(calls.at(-1)).toBe(calls.at(-2));
    }
  );

  it("retries only the final occurrence of three identical L2 requests", async () => {
    const config: MemmyConfig = structuredClone(LEGACY_TEST_CONFIG);
    config.algorithm.l2Induction.mode = "unified";
    config.algorithm.capture.embedAfterCapture = false;
    const context = fixture.createTestService({ config,
      llm: createLlmClient({ ...config.summary, provider: "local_only" }),
      skillLlm: createLlmClient(accountRuntimeConfig().evolution) });
    const repos = new Repositories(context.db.db);
    const session = context.service.openSession({ namespace });
    const turn = await context.service.completeTurn("export", { sessionId: session.sessionId, query, answer });
    const source = repos.memories.get(turn.l1MemoryId!)!;
    upsertL2Candidate(repos, { userId: source.userId, sourceMemoryId: source.id, route: "negative" });
    const at = new Date().toISOString();
    repos.runtime.enqueueJob({ id: "l2-test", jobType: "l2_induction", userId: source.userId,
      sessionId: session.sessionId, episodeId: traceMetaFromMemory(source)?.episodeId, targetMemoryId: source.id,
      status: "queued", attempts: 0, maxAttempts: 3, payload: {}, createdAt: at, updatedAt: at });
    const calls = responses(invalid, invalid, invalid, { operations: [{ operation: "ignore", l1_ids: [source.id] }] });
    const { run } = isolate(context, "l2_induction");
    expect((await run()).status).toBe("failed");
    expect(calls).toHaveLength(3);
    expect((await run()).status).toBe("succeeded");
    expect(calls).toHaveLength(4);
    expect(new Set(calls).size).toBe(1);
  });

  it.each(["l3_unit_update", "l3_world_model_update"] as const)("retries just the failed %s repair", async type => {
    const config: MemmyConfig = structuredClone(LEGACY_TEST_CONFIG);
    config.algorithm.l3FieldCognition.enabled = type === "l3_unit_update";
    const context = fixture.createTestService({ config, skillLlm: createLlmClient(accountRuntimeConfig().evolution) });
    const { session } = await capture(context);
    context.service.closeSession(session.sessionId);
    await settleCaptureAssignments(context.service);
    context.db.db.prepare("UPDATE memory_processing_state SET state='ready'").run();
    const { job, run } = isolate(context, type);
    const field = String(job.payload.targetField);
    const valid = type === "l3_unit_update" ? { reason: "ok", ops: [] }
      : { op: "noop", [field]: "", ...(field === "project_contract" ? { reason: "ok" } : {}) };
    const calls = responses(invalid, invalid, valid);
    expect((await run()).status).toBe("queued");
    expect(calls).toHaveLength(2);
    expect((await run()).status).toBe("succeeded");
    expect(calls).toEqual([calls[0], calls[1], calls[1]]);
  });
});
