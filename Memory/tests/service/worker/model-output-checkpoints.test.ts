import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemmyConfig } from "../../../src/config/index.js";
import { traceMetaFromMemory } from "../../../src/algorithm/plugin-algorithms.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { rejectModelOutput, withCreditCheckpoints } from "../../../src/model/credit-checkpoint.js";
import { postJsonWithRetry } from "../../../src/model/http.js";
import { createLlmClient } from "../../../src/model/llm.js";
import { traceActionEmbeddingText } from "../../../src/service/embedding/embedding-pipeline.js";
import { recoverModelStepDeadLetters } from "../../../src/service/worker/model-step-recovery.js";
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
    const parsed = JSON.parse(body);
    if (parsed.billingOperation === "RECOVER_MODEL_STEP") {
      expect(String(_url)).toMatch(/\/model-step-recovery$/);
      expect(parsed.callId).toMatch(/^call_[0-9a-f]{32}$/);
      calls.push(JSON.stringify(parsed.request));
    } else {
      calls.push(body);
    }
    const output = outputs.shift();
    if (output instanceof Response) return output;
    if (output === undefined) throw new Error("unexpected model call");
    const content = typeof output === "string" ? output : JSON.stringify(output);
    return Response.json({ callId: "call_" + String(calls.length).padStart(32, "0"), choices: [{ message: { content }, finish_reason: "stop" }] });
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
  return { run, repos, job, service };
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
  // Treat the unrelated capture as complete so startup does not repair its summary.
  context.db.db.prepare("UPDATE memory_processing_state SET state='ready',stage=NULL,active_job_id=NULL").run();
  return isolate(context, "work_memory_extract");
}

// Simulate the pre-fix worker: it kept the response even when the final validator rejected it.
async function legacyFailure({ repos, job, run }: ReturnType<typeof isolate>) {
  repos.db.prepare("UPDATE evolution_jobs SET attempts=2, failure_count=2 WHERE id=?").run(job.id);
  const keep = vi.spyOn(RuntimeRepository.prototype, "removeModelStep").mockImplementationOnce(() => {});
  const failed = await run();
  keep.mockRestore();
  expect(failed.status).toBe("dead_letter");
  expect(failed.payload.modelSteps).toBeDefined();
  return failed;
}

// Captured with upstream/release/v1.2.901 (4ec19680), including its JSON prefix,
// serialization order and occurrence. This result predates mandatory evidence.
const oldKey = "0e8dbd6bc2077ecb7792ae34cd5dbbd30cd05231cd9c76849048773cd3a09c5b_0";
const oldCall = "call_" + "a".repeat(32);

async function upgrade901(callId: string | null = oldCall) {
  const worker = await workJob({ embedder: createEmbedder(accountRuntimeConfig().embedding) });
  const { job, repos, service } = worker;
  const modelSteps = {
    [oldKey]: {
      callId, userId: "42", settlementStatus: "SETTLED", chargedCredits: "1.23", resumeToken: "old-secret",
      choices: [{ message: { content: JSON.stringify({ work_memories: [{ requirement: query, reason: "Avoid rounding errors" }] }) } }]
    },
    ["b".repeat(64) + "_0"]: {
      callId: callId && "call_" + "b".repeat(32), choices: [{ message: { content: '{"decisions":[]}' } }]
    }
  };
  repos.db.prepare(`UPDATE evolution_jobs SET status='dead_letter', attempts=3, failure_count=3,
    last_error=?,payload_json=? WHERE id=?`).run(`invalid work memory job payload: ${job.id}`,
    JSON.stringify({ ...job.payload, modelSteps }), job.id);
  service.reconcileWorkerStartup();
  return worker;
}

describe("1.2.901 paid work memory upgrade", () => {
  it("binds the changed extraction, query and merge to one old call and never posts to the paid gateway", async () => {
    const worker = await upgrade901();
    const requests: Array<{ url: string; body: {
      stage: string;
      request: { messages: Array<{ content: string }>; input?: string[] };
    } }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push({ url, body });
      if (body.stage === "query") return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
      const content = JSON.stringify(body.stage === "extract" ? extraction : decision);
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    });
    expect((await worker.run()).status).toBe("succeeded");
    worker.service.reconcileWorkerStartup();
    expect(worker.repos.memories.list({ memoryKind: "work_memory" })).toHaveLength(1);
    expect(worker.repos.runtime.getJob(worker.job.id)?.payload.modelStepsRecovery).toBeUndefined();
    expect(JSON.stringify(worker.repos.runtime.listChanges())).not.toContain(oldCall);
    expect(requests.map(r => r.body.stage)).toEqual(["extract", "query", "merge"]);
    for (const { url, body } of requests) {
      expect(url).toBe(accountRuntimeConfig().summary.endpoint + "/model-step-recovery");
      expect(body).toMatchObject({ billingOperation: "RECOVER_MODEL_STEP", callId: oldCall });
      expect(JSON.stringify(body)).not.toContain("old-secret");
    }
    const systemHash = (i: number) => createHash("sha256")
      .update(requests[i]!.body.request.messages[0]!.content.split("\n\n").slice(0, -1).join("\n\n")).digest("hex");
    expect(systemHash(0)).toBe("33bc44656ddd9d1e3ea01e56031e1ebacdd0fd75b885a2b9679983d135ca397a");
    expect(systemHash(2)).toBe("bdac4c06bb942ead69426461c1abdbc95962c0699fa0f57cdf0ecc3fa1fde7de");
    expect(requests[1]!.body.request.input).toEqual([query + "\nAvoid rounding errors"]);
  });

  it("revisits the old cutoff rejection once after a completed v1 scan, retaining the original call", async () => {
    const { run, job, service, repos } = await upgrade901();
    const rejected = { code: "MODEL_STEP_NOT_ELIGIBLE", message: "未能核验历史调用，已停止恢复" };
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      urls.push(url);
      expect(JSON.parse(String(init.body)).callId).toBe(oldCall);
      if (urls.length === 1) return Response.json({ ...rejected, error: rejected }, { status: 403 });
      return Response.json({ choices: [{ message: { content: '{"work_memories":[]}' } }] });
    });
    expect(await run()).toMatchObject({ status: "failed", blockedReason: "configuration" });
    // The first desktop persisted its scan and the backend denied an otherwise eligible request.
    repos.db.prepare("UPDATE runtime_kv SET key=replace(key,'model_steps.v2','model_steps.v1') WHERE key LIKE 'upgrade.model_steps.v2:%'").run();
    service.reconcileWorkerStartup();
    expect(repos.runtime.getJob(job.id)).toMatchObject({ status: "queued", payload: { modelStepsRecovery: { extraction: oldCall } } });
    expect((await run()).status).toBe("succeeded");
    service.reconcileWorkerStartup();
    expect(urls).toEqual(Array(2).fill(accountRuntimeConfig().summary.endpoint + "/model-step-recovery"));
  });

  it("does not reopen an unrelated 403 even with a saved recovery marker", async () => {
    const { run, job, service, repos } = await upgrade901();
    responses(Response.json({ error: { code: "40101", message: "Access forbidden" } }, { status: 403 }));
    expect((await run()).blockedReason).toBe("configuration");
    repos.db.prepare("DELETE FROM runtime_kv WHERE key LIKE 'upgrade.model_steps.v2:%'").run();
    service.reconcileWorkerStartup();
    expect(repos.runtime.getJob(job.id)?.blockedReason).toBe("configuration");
  });

  it("waits out the account limit without using attempts or switching to the paid endpoint", async () => {
    const { run } = await upgrade901();
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      if (urls.length < 4) return Response.json({ error: { code: "MODEL_STEP_RATE_LIMITED" } }, { status: 429 });
      return Response.json({ choices: [{ message: { content: '{"work_memories":[]}' } }] });
    });
    for (let i = 0; i < 3; i++) {
      expect(await run()).toMatchObject({ status: "queued", attempts: 0, failureCount: 0 });
    }
    expect((await run()).status).toBe("succeeded");
    expect(urls).toEqual(Array(4).fill(accountRuntimeConfig().summary.endpoint + "/model-step-recovery"));
  });

  it("marks normal account calls without altering the provider body or adding recovery data", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const body = { model: "memory_summary", messages: [] };
    await postJsonWithRetry({ url: accountRuntimeConfig().summary.endpoint + "/chat/completions",
      body, provider: "openai_compatible", businessEnvelope: "memmy_account", timeoutMs: 1000, maxRetries: 0 });
    expect(fetch.mock.calls[0]![1]).toMatchObject({
      headers: { "X-Memmy-Model-Steps": "2" }, body: JSON.stringify(body)
    });
  });

  it("keeps recovery scoped after a lost merge response and startup reconciliation", async () => {
    const worker = await upgrade901();
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      const { stage } = JSON.parse(String(init.body));
      if (stage === "query") return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
      if (stage === "merge" && requests.length === 3) throw new TypeError("lost response");
      const content = JSON.stringify(stage === "extract" ? extraction : decision);
      return Response.json({ choices: [{ message: { content } }] });
    });
    expect((await worker.run()).status).toBe("failed");
    worker.service.reconcileWorkerStartup();
    expect((await worker.run()).status).toBe("succeeded");
    expect(requests).toEqual(Array(4).fill(accountRuntimeConfig().summary.endpoint + "/model-step-recovery"));
  });

  it("does not expose a paid recovery to a changed provider or an unsupported gateway path", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const url of ["https://other.invalid/chat/completions", "https://example.invalid/agentExternal/other"]) {
      await expect(withCreditCheckpoints({
        recovery: { extraction: oldCall }, read: () => undefined, save: vi.fn(), remove: vi.fn()
      }, () => postJsonWithRetry({
        url, provider: "openai_compatible", operation: "capture.work_memory_extract",
        body: {}, timeoutMs: 1000, maxRetries: 0
      }))).rejects.toThrow("MODEL_STEP_NOT_ELIGIBLE");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([403, 404, 409, 502, null])("never falls back to paid calls on rejection %s or missing proof", async status => {
    const worker = await upgrade901(status ? oldCall : null);
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return Response.json({ error: { code: "MODEL_STEP_NOT_ELIGIBLE" } }, { status: status ?? 400 });
    });
    for (let i = 0; i < 3; i++) await worker.run();
    worker.service.reconcileWorkerStartup();
    expect(urls.length).toBe(status === 502 ? 3 : status ? 1 : 0);
    expect(urls.every(url => url.endsWith("/model-step-recovery"))).toBe(true);
    expect(worker.repos.memories.list({ memoryKind: "work_memory" })).toHaveLength(0);
  });
});

describe("model checkpoint upgrade", () => {
  it("restores a strict-payload dead letter in place and recovers just the rejected decision", async () => {
    const calls = responses(extraction, { decisions: [] }, decision);
    const worker = await workJob();
    const { repos, job, service, run } = worker;
    const failed = await legacyFailure(worker);
    repos.db.prepare("UPDATE evolution_jobs SET last_error=? WHERE id=?")
      .run(`invalid work memory job payload: ${job.id}`, job.id);
    service.reconcileWorkerStartup();
    expect(repos.runtime.getJob(job.id)).toMatchObject({
      status: "queued", attempts: 0, failureCount: 0, scopeSeq: job.scopeSeq, dedupeKey: job.dedupeKey,
      payload: { modelSteps: failed.payload.modelSteps }
    });
    service.reconcileWorkerStartup();
    expect(calls).toHaveLength(2);
    expect(await run()).toMatchObject({ status: "queued", failureCount: 0 });
    expect(calls).toHaveLength(2);
    expect((await run()).status).toBe("succeeded");
    expect(calls).toEqual([calls[0], calls[1], calls[1]]);
    expect(repos.memories.list({ memoryKind: "work_memory" })).toHaveLength(1);
  });

  it("excludes unrelated failures, uncertain charges, paused jobs, missing steps and stale evidence", async () => {
    const calls = responses(extraction, { decisions: [] });
    const worker = await workJob();
    const { repos, job, service } = worker;
    const failed = await legacyFailure(worker);
    const cases = [
      { lastError: "database is locked" }, { lastError: "work memory decision count mismatch CREDIT_CALL_UNCERTAIN" },
      { blockedReason: "credit_uncertain" }, { blockedReason: "superseded" }, { payload: { creditState: "PAUSED_CREDIT" } },
      { payload: { modelSteps: {} } }, { payload: { trajectoryHash: "changed" } }, { payload: { extra: "not a runtime field" } }
    ];
    for (const patch of cases) {
      repos.db.prepare("UPDATE evolution_jobs SET last_error=?, blocked_reason=?, payload_json=? WHERE id=?")
        .run(patch.lastError ?? failed.lastError, patch.blockedReason ?? null, JSON.stringify({ ...failed.payload, ...patch.payload }), job.id);
      service.reconcileWorkerStartup();
      expect(repos.runtime.getJob(job.id)?.status).toBe("dead_letter");
      repos.db.prepare("DELETE FROM runtime_kv WHERE key LIKE 'upgrade.model_steps.v2:%'").run();
    }
    expect(calls).toHaveLength(2);
  });

  it("resumes a cancelled upgrade past a full page without reopening later failures", async () => {
    const context = fixture.createTestService({ config: accountRuntimeConfig() });
    const { service } = context;
    const repos = new Repositories(context.db.db);
    const at = new Date().toISOString();
    const insert = repos.db.prepare(`INSERT INTO evolution_jobs
      (id, job_type, user_id, payload_json, status, attempts, max_attempts, last_error, created_at, updated_at)
      VALUES (?, 'episode_title', 'test', '{}', 'dead_letter', 3, 3, 'database is locked', ?, ?)`);
    for (let i = 0; i < 32; i++) insert.run('excluded-' + i, at, at);
    const { session, turn } = await capture(context);
    service.l3WorldModelBoundary(session.sessionId, {
      requestId: "boundary", adapterId: "codex-memory", source: "codex",
      namespace: { ...namespace, projectId: session.projectId ?? undefined }, trigger: "token_compaction",
      throughL1MemoryId: turn.l1MemoryId
    });
    const worker = isolate(context, "work_memory_extract");
    repos.db.prepare("UPDATE evolution_jobs SET status='dead_letter' WHERE id LIKE 'excluded-%'").run();
    responses(extraction, { decisions: [] });
    await legacyFailure(worker);
    const pass = recoverModelStepDeadLetters(repos, at, () => true);
    expect(pass.next().done).toBe(false);
    expect(repos.runtime.getJob(worker.job.id)?.status).toBe("dead_letter");
    service.reconcileWorkerStartup();
    expect(repos.runtime.getJob(worker.job.id)?.status).toBe("queued");
    expect(repos.runtime.getJob("excluded-0")?.status).toBe("dead_letter");
    expect(pass.next().done).toBe(true);
  });

  it("restores terminal vector retries only for unchanged input and only once", async () => {
    const context = fixture.createTestService({ config: accountRuntimeConfig() });
    const { turn } = await capture(context);
    const repos = new Repositories(context.db.db);
    const memory = repos.memories.get(turn.l1MemoryId!)!;
    repos.runtime.enqueueEmbeddingRetry({ id: "vector", targetKind: "trace", targetId: memory.id,
      vectorField: "vec_action", sourceText: traceActionEmbeddingText(memory) });
    repos.runtime.enqueueEmbeddingRetry({ id: "stale", targetKind: "trace", targetId: memory.id,
      vectorField: "vec_summary", sourceText: "obsolete" });
    const steps = { ["a".repeat(64) + "_0"]: { data: [] } };
    const fail = repos.db.prepare(`UPDATE embedding_retry_queue SET status='failed', attempts=max_attempts,
      last_error='openai_compatible returned 0 embeddings for 1 inputs', model_steps_json=?`);
    fail.run(JSON.stringify(steps));
    expect(context.service.reconcileWorkerStartup().requeuedEmbeddingRetries).toBe(1);
    expect(repos.runtime.getEmbeddingRetry("vector")).toMatchObject({ status: "pending", attempts: 0 });
    expect(repos.runtime.getEmbeddingRetryModelSteps("vector")).toEqual({ ...steps, modelStepsRecovery: { calls: {} } });
    expect(repos.runtime.getEmbeddingRetry("stale")?.status).toBe("failed");
    fail.run(JSON.stringify(steps));
    expect(context.service.reconcileWorkerStartup().requeuedEmbeddingRetries).toBe(0);
    expect(repos.runtime.getEmbeddingRetry("vector")?.status).toBe("failed");
  });

  it("retains the original vector call when v1 already evicted the bad response before the cutoff rejection", async () => {
    const context = fixture.createTestService({ config: accountRuntimeConfig() });
    const { turn } = await capture(context);
    const repos = new Repositories(context.db.db);
    const memory = repos.memories.get(turn.l1MemoryId!)!;
    repos.runtime.enqueueEmbeddingRetry({ id: "blocked-vector", targetKind: "trace", targetId: memory.id,
      vectorField: "vec_action", sourceText: traceActionEmbeddingText(memory) });
    context.service.reconcileWorkerStartup();
    repos.db.prepare("UPDATE runtime_kv SET key=replace(key,'model_steps.v2','model_steps.v1') WHERE key LIKE 'upgrade.model_steps.v2:%'").run();
    const steps = { modelStepsRecovery: { calls: { ["c".repeat(64) + "_0"]: oldCall } } };
    const reject = repos.db.prepare(`UPDATE embedding_retry_queue SET status='failed', blocked_reason='configuration',
      last_error='未能核验历史调用，已停止恢复', model_steps_json=? WHERE id='blocked-vector'`);
    reject.run(JSON.stringify(steps));
    expect(context.service.reconcileWorkerStartup().requeuedEmbeddingRetries).toBe(1);
    expect(repos.runtime.getEmbeddingRetry("blocked-vector")?.status).toBe("pending");
    expect(repos.runtime.getEmbeddingRetryModelSteps("blocked-vector")).toEqual(steps);
    reject.run(JSON.stringify(steps));
    expect(context.service.reconcileWorkerStartup().requeuedEmbeddingRetries).toBe(0);
  });

  it("does not let lifecycle recovery bypass a stale source hash", async () => {
    const context = fixture.createTestService({ config: accountRuntimeConfig() });
    const calls = responses(invalid, invalid);
    addAgentSourceImport(context.service, namespace, query, "stale-import");
    const worker = isolate(context, "import_summary");
    const { repos, job, service } = worker;
    await legacyFailure(worker);
    repos.db.prepare("UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.contentHash','obsolete') WHERE id=?").run(job.id);
    service.reconcileWorkerStartup();
    expect(repos.runtime.latestJobForTarget(job.targetMemoryId!, "import_summary")).toMatchObject({ id: job.id, status: "dead_letter" });
    expect(calls).toHaveLength(2);
  });

  it("replays both valid responses without a new request when a payload error masked a failed write", async () => {
    const calls = responses(extraction, decision);
    const worker = await workJob();
    const { repos, job, service, run } = worker;
    repos.db.exec("CREATE TEMP TRIGGER reject_insert BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    await legacyFailure(worker);
    repos.db.exec("DROP TRIGGER reject_insert");
    repos.db.prepare("UPDATE evolution_jobs SET last_error=? WHERE id=?")
      .run(`invalid work memory job payload: ${job.id}`, job.id);
    service.reconcileWorkerStartup();
    expect((await run()).status).toBe("succeeded");
    expect(calls).toHaveLength(2);
    expect(repos.memories.list({ memoryKind: "work_memory" })).toHaveLength(1);
  });

  it("does not grant another retry budget after recovery fails and the service restarts", async () => {
    const calls = responses(invalid, invalid, invalid, invalid, invalid);
    const context = fixture.createTestService({ config: accountRuntimeConfig() });
    addAgentSourceImport(context.service, namespace, query, "upgrade-import");
    const worker = isolate(context, "import_summary");
    const { repos, job, service, run } = worker;
    await legacyFailure(worker);
    service.reconcileWorkerStartup();
    expect(repos.processing.get(job.targetMemoryId!)).toMatchObject({ activeJobId: job.id, state: "summary_pending" });
    expect((await run()).status).toBe("queued");
    await run();
    await run();
    expect((await run()).status).toBe("dead_letter");
    service.reconcileWorkerStartup();
    expect(repos.runtime.latestJobForTarget(job.targetMemoryId!, "import_summary")).toMatchObject({ id: job.id, status: "dead_letter" });
    expect(calls).toHaveLength(5);
  });
});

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

  it.each([
    ["trace_summary", false], ["import_summary", false], ["observation_extract", false],
    ["trace_summary", true], ["import_summary", true], ["observation_extract", true]
  ] as const)(
    "retries an invalid %s response and preserves the preceding fallback inputs (upgrade=%s)", async (type, upgrade) => {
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
      const worker = isolate(context, type);
      const { run, job, repos } = worker;
      if (upgrade) {
        await legacyFailure(worker);
        service.reconcileWorkerStartup();
        expect(repos.processing.get(job.targetMemoryId!)).toMatchObject({ activeJobId: job.id, state: "summary_pending" });
        expect((await run()).status).toBe("queued");
      } else {
        expect((await run()).status).toBe("failed");
      }
      expect(calls).toHaveLength(outputs.length - 1);
      expect((await run()).status).toBe("succeeded");
      expect(calls).toHaveLength(outputs.length);
      expect(calls.at(-1)).toBe(calls.at(-2));
    }
  );

  it.each([false, true])("retries only the final occurrence of three identical L2 requests (upgrade=%s)", async upgrade => {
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
    const worker = isolate(context, "l2_induction");
    const { run } = worker;
    if (upgrade) {
      await legacyFailure(worker);
      context.service.reconcileWorkerStartup();
      expect((await run()).status).toBe("queued");
    } else {
      expect((await run()).status).toBe("failed");
    }
    expect(calls).toHaveLength(3);
    expect((await run()).status).toBe("succeeded");
    expect(calls).toHaveLength(4);
    expect(new Set(calls).size).toBe(1);
  });

  it.each([
    ["l3_unit_update", false], ["l3_world_model_update", false],
    ["l3_unit_update", true], ["l3_world_model_update", true]
  ] as const)("retries just the failed %s repair (upgrade=%s)", async (type, upgrade) => {
    const config: MemmyConfig = structuredClone(LEGACY_TEST_CONFIG);
    config.algorithm.l3FieldCognition.enabled = type === "l3_unit_update";
    const context = fixture.createTestService({ config, skillLlm: createLlmClient(accountRuntimeConfig().evolution) });
    const { session } = await capture(context);
    context.service.closeSession(session.sessionId);
    await settleCaptureAssignments(context.service);
    context.db.db.prepare("UPDATE memory_processing_state SET state='ready'").run();
    const worker = isolate(context, type);
    const { job, run, repos } = worker;
    const field = String(job.payload.targetField);
    const valid = type === "l3_unit_update" ? { reason: "ok", ops: [] }
      : { op: "noop", [field]: "", ...(field === "project_contract" ? { reason: "ok" } : {}) };
    const calls = responses(invalid, invalid, valid);
    if (upgrade) {
      await legacyFailure(worker);
      if (type === "l3_world_model_update") {
        repos.db.prepare("UPDATE evolution_jobs SET last_error='invalid L3 World Model job payload keys' WHERE id=?").run(job.id);
      } else {
        repos.db.prepare("UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.autoRequeued',1) WHERE id=?").run(job.id);
      }
      context.service.reconcileWorkerStartup();
      expect(repos.runtime.getJob(job.id)?.status).toBe("queued");
      if (type === "l3_world_model_update") {
        expect(repos.l3WorldModels.getBatch(String(job.payload.batchId))?.terminalOutcome).toBeFalsy();
      } else {
        expect(repos.l3Field.getBatch(String(job.payload.batchId))?.status).toBe("queued");
      }
    }
    expect((await run()).status).toBe("queued");
    expect(calls).toHaveLength(2);
    expect((await run()).status).toBe("succeeded");
    expect(calls).toEqual([calls[0], calls[1], calls[1]]);
  });
});
