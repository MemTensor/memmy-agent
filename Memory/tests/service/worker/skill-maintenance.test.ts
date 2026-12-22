import { spawn } from "node:child_process";
import { once } from "node:events";
import Database from "better-sqlite3";
import { pendingWithdrawals, withdrawnIds } from "../../../src/storage/skill-permissions.js";
import { panelSafetyToken } from "../../../src/storage/panel-security.js";
import { retryVersion } from "../../../src/storage/skill-jobs.js";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jobTypeBudgetRoles } from "@memmy/agent-source-core";
import { createMemoryHttpServer, MemoryDb, type LlmClient } from "../../../src/index.js";
import { postJsonWithRetry } from "../../../src/model/http.js";
import { modelExecutionContinuity } from "../../../src/model/execution-continuity.js";
import { creditCheckpoint } from "../../../src/model/credit-checkpoint.js";
import { closeMemoryHttpServer } from "../../../src/server/http.js";
import type { WorkerRunnerDeps } from "../../../src/service/worker/worker-runner.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { SkillCatalog } from "../../../src/storage/skill-catalog.js";
import { insertActiveSkillMemoryForTest } from "../../fixtures/evolution-fixture.js";
import { createFailingLlm, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
const namespace = { source: "claude_code", profileId: "default", userId: "skill-tests" };
const bilingual = {
  displayTitle: { "zh-CN": "创建测试报告", "en-US": "Create Test Reports" },
  displayDescription: { "zh-CN": "整理测试结果并保存报告。", "en-US": "Write a report containing test results." }
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.stubEnv("MEMMY_APP_DATABASE", undefined);
  vi.stubEnv("MEMMY_WORKER_SCHEDULER_ALGORITHM", "wrr");
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fixture.cleanup();
});

function harness(path = ":memory:") {
  const db = new MemoryDb({ path });
  const sql = db.db;
  const repos = new Repositories(sql);
  const catalog = new SkillCatalog(repos);
  const infer = vi.fn(async (_op: string, _data: Record<string, unknown>): Promise<unknown> => bilingual);
  const llm: LlmClient = {
    ...createFailingLlm(),
    async completeJson<T extends Record<string, unknown>>(
      messages: { content: string }[],
      opts: { operation: string }
    ) {
      return (await infer(opts.operation, JSON.parse(messages[1]!.content))) as T;
    }
  };
  const service = fixture.createTestMemoryService({
    db,
    mode: "dev",
    llm,
    fetchAppMemoryBudget: async () => ({ dailyUsed: 0, lifetimeUsed: 0 })
  });
  const runner = (service as unknown as { workerRunner: { deps: WorkerRunnerDeps; nextCreditCheckAt: number } })
    .workerRunner;
  const seed = (n: number, suffix = "", sourceAgentId = "codex") =>
    service
      .reconcileAgentSkills({
        namespace,
        sourceAgentId,
        complete: true,
        skills: Array.from({ length: n }, (_, index) => {
          const name = "synthetic-" + index;
          const content = "---\nname: " + name + "\n---\n# Report\n\nCollect sample " + index + suffix;
          return {
            sourceSkillId: name,
            sourceSkillPath: "/fixture/" + name + "/SKILL.md",
            title: name,
            content,
            contentHash: createHash("sha256").update(content).digest("hex"),
            modifiedAt: "2026-12-10T00:00:00.000Z"
          };
        })
      })
      .skills.map((x) => x.memoryId!);
  const auto = () => service.runWorkerOnce(4, { priorityCohortOnly: true }, { continuous: true });
  const ready = () => sql.prepare("SELECT count(*) FROM skill_display WHERE display_status='ready'").pluck().get();
  function enqueue(id: string, jobType: "skill_trial_resolve" | "span_big_turn") {
    const at = new Date().toISOString();
    repos.runtime.enqueueJob({
      id,
      jobType,
      userId: namespace.userId,
      status: "queued",
      payload: {},
      attempts: 0,
      maxAttempts: 3,
      createdAt: at,
      updatedAt: at
    });
  }
  const jobs = () =>
    (
      sql
        .prepare("SELECT id FROM evolution_jobs WHERE job_type='skill_display' ORDER BY rowid")
        .pluck()
        .all() as string[]
    ).map((id) => repos.runtime.getJob(id)!);
  return { db, sql, catalog, service, runner, seed, auto, ready, enqueue, infer, llm, jobs };
}

function generated(h: ReturnType<typeof harness>, id: string, fields: object, userId = "local-user") {
  insertActiveSkillMemoryForTest(h.db, {
    id,
    name: id,
    sessionId: id,
    userId,
    agentId: "memmy",
    profileId: "default",
    invocationGuide: "# Create reports\n\nCollect test results."
  });
  h.sql
    .prepare(`UPDATE memories SET properties_json=json_patch(properties_json,?) WHERE id=?`)
    .run(JSON.stringify({ internal_info: { contentLanguage: "en", displaySchemaVersion: 1, ...fields } }), id);
}

it("recovers eight empty v1 projections once, keeping valid native and extracted fields and business data", async () => {
  const h = harness();
  for (let i = 0; i < 8; i++) generated(h, "auto-" + i, { displayTitle: {}, displayDescription: {} });
  generated(h, "complete", bilingual);
  generated(h, "partial", {
    displayTitle: { "zh-CN": "检查测试进度", "en-US": "Instructions" },
    displayDescription: { "zh-CN": "  " }
  });
  h.catalog.sync();
  h.sql.exec("DELETE FROM evolution_jobs WHERE job_type='skill_display'");
  // Startup also rebuilds retrieval_index. Compare the business timestamp on
  // the instance and exclude the independent index from the source payload.
  const snapshot = () =>
    h.sql
      .prepare(
        `SELECT m.id,m.version,i.updated_at,m.memory_value,m.info_json,
    json_remove(m.properties_json,'$.internal_info.retrieval_index') AS properties
    FROM memories m JOIN skill_instances i ON m.id=i.current_id ORDER BY m.id`
      )
      .all();
  const before = snapshot();
  const history = h.sql.prepare("SELECT * FROM skill_versions ORDER BY record_id").all();
  h.service.reconcileWorkerStartup();
  h.service.reconcileWorkerStartup();
  expect(h.jobs()).toHaveLength(9);
  expect(h.jobs().some((j) => j.targetMemoryId === "complete")).toBe(false);
  await h.auto();
  expect(h.ready()).toBe(10);
  const partial = h.jobs().find((j) => j.targetMemoryId === "partial")!;
  const result = h.catalog.display(String(partial.payload.instanceId))!;
  expect(JSON.parse(result.title)).toEqual({ "zh-CN": "检查测试进度", "en-US": "Create reports" });
  expect(JSON.parse(result.description)["zh-CN"]).toBe(bilingual.displayDescription["zh-CN"]);
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(9);
  expect(snapshot()).toEqual(before);
  expect(h.sql.prepare("SELECT * FROM skill_versions ORDER BY record_id").all()).toEqual(history);
});

it("repairs a stale pending marker without paying when all four fields arrive before execution", async () => {
  const h = harness();
  h.seed(1);
  const id = String(h.jobs()[0]!.payload.instanceId);
  h.sql
    .prepare("UPDATE skill_display SET title=?,description=? WHERE instance_id=?")
    .run(JSON.stringify(bilingual.displayTitle), JSON.stringify(bilingual.displayDescription), id);
  expect(h.catalog.display(id)?.display_status).toBe("pending");
  await h.auto();
  const saved = h.catalog.display(id)!;
  expect(saved.display_status).toBe("ready");
  expect(saved.display_source_hash).toBe(saved.current_content_hash);
  expect(JSON.parse(saved.title)).toEqual(bilingual.displayTitle);
  expect(h.infer).not.toHaveBeenCalled();
});

it("validates stale ready markers and discards a paid result when native fields arrive during inference", async () => {
  const h = harness();
  generated(h, "late", { displayTitle: {}, displayDescription: {} });
  h.catalog.sync();
  const id = String(h.jobs()[0]!.payload.instanceId);
  h.sql.exec(`DELETE FROM evolution_jobs WHERE job_type='skill_display';
    UPDATE skill_display SET display_status='ready', display_source_hash=current_content_hash, title='{}'`);
  h.service.reconcileWorkerStartup();
  expect(h.jobs()).toHaveLength(1);
  h.infer.mockImplementationOnce(async () => {
    h.sql
      .prepare("UPDATE memories SET info_json=json_patch(info_json,?) WHERE id='late'")
      .run(JSON.stringify(bilingual));
    return { ...bilingual, displayTitle: { ...bilingual.displayTitle, "zh-CN": "过期标题" } };
  });
  await h.auto();
  const result = h.catalog.display(id)!;
  expect(result.display_source).toBe("native");
  expect(JSON.parse(result.title)).toEqual(bilingual.displayTitle);
  expect(h.infer).toHaveBeenCalledOnce();
});

it("claims default instances in actual page order before all copies, including existing and missed jobs", async () => {
  const h = harness();
  const targets = h.seed(45);
  h.enqueue("unrelated", "skill_trial_resolve");
  h.seed(3, " other", "cursor");
  h.service.archiveMemory(targets[0]!, { namespace });
  const cards = [1, 2, 3].flatMap((page) => h.service.panelItems({ layer: "Skill", page }).items);
  expect(cards).toHaveLength(45);
  const primary = cards.map((x) => x.id);
  const secondary = cards.flatMap((x) =>
    (x.metadata?.choices as { record: string }[]).filter((c) => c.record !== x.id).map((c) => c.record)
  );
  expect(secondary).toHaveLength(3);
  const expected = [...primary, ...secondary];
  const ordered = () =>
    h.sql
      .prepare("SELECT target_memory_id FROM evolution_jobs WHERE job_type='skill_display' ORDER BY enqueue_seq")
      .pluck()
      .all();
  expect(ordered()).toEqual(expected);
  const saved = () =>
    h.sql
      .prepare(
        `SELECT id,dedupe_key,first_queued_at,available_at,failure_count,attempts,
    blocked_reason,payload_json FROM evolution_jobs WHERE job_type='skill_display' ORDER BY id`
      )
      .all();
  const other = h.catalog.repos.runtime.getJob("unrelated")!.enqueueSeq;
  // Restore a reversed legacy backlog alongside eight missing jobs.
  h.sql
    .prepare(
      "DELETE FROM evolution_jobs WHERE target_memory_id IN (SELECT value FROM json_each(?)) AND job_type='skill_display'"
    )
    .run(JSON.stringify(primary.slice(0, 8)));
  h.sql.exec("UPDATE evolution_jobs SET enqueue_seq=-enqueue_seq WHERE job_type='skill_display'");
  const slots = h.sql
    .prepare(
      "SELECT id,-enqueue_seq AS seq FROM evolution_jobs WHERE job_type='skill_display' ORDER BY enqueue_seq"
    )
    .all() as { id: string; seq: number }[];
  for (const [n, job] of slots.entries())
    h.sql
      .prepare("UPDATE evolution_jobs SET enqueue_seq=? WHERE id=?")
      .run(slots[slots.length - 1 - n]!.seq, job.id);
  const before = saved();
  const revision = h.catalog.repos.runtime.scheduling.getSelectionRevision();
  await h.service.reconcileWorkerStartupInBackground(new AbortController().signal);
  expect(ordered()).toEqual(expected);
  expect(saved()).toEqual(expect.arrayContaining(before));
  expect(h.catalog.repos.runtime.getJob("unrelated")!.enqueueSeq).toBe(other);
  expect(h.catalog.repos.runtime.scheduling.getSelectionRevision()).toBeGreaterThan(revision);
  const still = saved();
  for (const page of [3, 1, 2]) h.service.panelItems({ layer: "Skill", page });
  h.service.panelItems({ layer: "Skill", q: "sample", sourceAgent: "cursor" });
  h.service.reconcileWorkerStartup();
  expect(saved()).toEqual(still);
  expect(ordered()).toEqual(expected);
  expect(h.infer).not.toHaveBeenCalled();
  const actual: string[] = [];
  const handlers = h.runner.deps.jobHandlers;
  const process = handlers.processJob;
  handlers.processJob = async (job) => {
    if (job.jobType === "skill_display") actual.push(job.targetMemoryId!);
    if (job.id !== "unrelated") return process(job);
  };
  await h.auto();
  expect(actual).toEqual(expected);
  expect(h.infer).toHaveBeenCalledTimes(48);
}, 20000);

it("leaves an in-flight lease and delayed deadline untouched when a newer card arrives", async () => {
  const h = harness();
  const ids = h.seed(4);
  const hold = deferred(),
    entered = deferred();
  const seen: string[] = [];
  const deadline = new Date(Date.now() + 60000).toISOString();
  h.sql
    .prepare("UPDATE evolution_jobs SET available_at=? WHERE job_type='skill_display' AND target_memory_id=?")
    .run(deadline, ids[1]);
  h.infer.mockImplementation(async (_op, data) => {
    seen.push(String(data.name));
    if (seen.length === 1) {
      entered.resolve();
      await hold.promise;
    }
    return bilingual;
  });
  const running = h.auto();
  try {
    await entered.promise;
    const leased = h.jobs().find((job) => job.status === "leased")!;
    generated(h, "new-first", { displayTitle: {}, displayDescription: {} }, leased.userId);
    h.catalog.sync();
    expect(h.service.panelItems({ layer: "Skill" }).items[0]?.id).toBe("new-first");
    expect(h.catalog.repos.runtime.getJob(leased.id)).toEqual(leased);
    expect(h.jobs().find((job) => job.targetMemoryId === ids[1])?.availableAt).toBe(deadline);
  } finally {
    hold.resolve();
    await running;
  }
  expect(seen).toEqual(["synthetic-0", "new-first", "synthetic-2", "synthetic-3"]);
  h.sql.exec("UPDATE evolution_jobs SET available_at=NULL WHERE job_type='skill_display' AND status='queued'");
  await h.auto();
  expect(seen.at(-1)).toBe("synthetic-1");
  expect(h.ready()).toBe(5);
});

it.each([9, 17, 25, 162])(
  "drains %i skills in one continuous pass while unrelated jobs are still running",
  async (total) => {
    const h = harness();
    const targets = h.seed(total);
    const stamp = new Date().toISOString();
    h.sql
      .prepare(
        "UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.runAfter',?) WHERE job_type='skill_display'"
      )
      .run(stamp);
    const jobs = h.jobs();
    expect(new Set(jobs.map((j) => j.targetMemoryId))).toEqual(new Set(targets));
    expect(jobs.every((j) => j.queueLane === "maintenance" && j.resourceClass === "summary")).toBe(true);
    expect(JSON.stringify(jobs.map((j) => j.payload))).not.toContain("Collect sample");
    const hold = deferred();
    let ordinary = 0,
      active = 0,
      peak = 0,
      activeAtEnd = 0;
    h.enqueue("slow", "skill_trial_resolve");
    const count = total === 162 ? 500 : 50;
    for (let n = 0; n < count; n++) h.enqueue("ordinary-" + n, "span_big_turn");
    const handlers = h.runner.deps.jobHandlers;
    const process = handlers.processJob;
    handlers.processJob = async (job) => {
      if (job.id === "slow") return hold.promise;
      if (job.id.startsWith("ordinary-")) {
        await delay(3);
        ordinary++;
        return;
      }
      return process(job);
    };
    h.infer.mockImplementation(async () => {
      peak = Math.max(++active, peak);
      await delay(2);
      active--;
      activeAtEnd = ordinary;
      return bilingual;
    });
    const running = h.auto();
    try {
      await vi.waitFor(() => expect(h.ready()).toBe(total), { timeout: 20000, interval: 15 });
      expect(h.catalog.repos.runtime.getJob("slow")?.status).toBe("leased");
      expect(activeAtEnd).toBeGreaterThan(0);
      expect(peak).toBe(1);
      expect(h.infer).toHaveBeenCalledTimes(total);
    } finally {
      hold.resolve();
      await running;
    }
    expect(ordinary).toBe(count);
    expect((await running).failed).toBe(0);
    expect((await h.auto()).leased).toBe(0);
  },
  30000
);

it("wakes a sleeping HTTP worker, discovers new skills while busy, and respects a future deadline", async () => {
  const h = harness();
  const hold = deferred();
  const handlers = h.runner.deps.jobHandlers;
  const process = handlers.processJob;
  handlers.processJob = (job) => (job.id === "slow" ? hold.promise : process(job));
  const worker = vi.spyOn(h.service, "runWorkerOnce");
  const server = createMemoryHttpServer({
    service: h.service,
    auth: { localServiceToken: "fixture" },
    workerStartupFallbackMs: 0,
    workerIdlePollMs: 60000
  });
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    await vi.waitFor(() => expect(worker).toHaveBeenCalled());
    await worker.mock.results[0]!.value;
    h.enqueue("slow", "skill_trial_resolve");
    h.seed(1);
    await vi.waitFor(() => expect(h.ready()).toBe(1));
    h.seed(2);
    const deadline = Date.now() + 180;
    h.sql
      .prepare(
        "UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.runAfter',?) WHERE job_type='skill_display' AND status='queued'"
      )
      .run(new Date(deadline).toISOString());
    await delay(45);
    expect(h.infer).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(h.ready()).toBe(2));
    expect(Date.now()).toBeGreaterThanOrEqual(deadline);
    expect(h.catalog.repos.runtime.getJob("slow")?.status).toBe("leased");
    hold.resolve();
    await vi.waitFor(() => expect(h.catalog.repos.runtime.getJob("slow")?.status).toBe("succeeded"));
    await delay(50);
    const calls = worker.mock.calls.length;
    await delay(60);
    expect(worker).toHaveBeenCalledTimes(calls);
  } finally {
    hold.resolve();
    await closeMemoryHttpServer(server);
  }
});

it("hands off the 8 ready + 154 due legacy database in restartable pages, preserving stored output", async () => {
  const path = fixture.createTestRoot("skill-queue-") + "/legacy.sqlite";
  const h = harness(path);
  h.seed(162);
  h.sql.exec(`DELETE FROM evolution_jobs WHERE job_type='skill_display';
    UPDATE skill_display SET due=1;
    UPDATE skill_display SET due=NULL,rule_version=work_rule,display_status='ready',display_source='model',generated_at=123,
      display_source_hash=current_content_hash WHERE rowid<=8;`);
  h.sql
    .prepare("UPDATE skill_display SET title=?,description=? WHERE generated_at=123")
    .run(JSON.stringify(bilingual.displayTitle), JSON.stringify(bilingual.displayDescription));
  const first = h.sql.prepare("SELECT * FROM skill_display WHERE generated_at=123").all();
  expect(first).toHaveLength(8);
  const steps = h.catalog.recover(32);
  steps.next();
  expect(h.jobs()).toHaveLength(32);
  steps.return();
  await h.service.stop();
  if (h.sql.open) h.db.close();
  const after = harness(path);
  await after.service.reconcileWorkerStartupInBackground(new AbortController().signal);
  after.service.reconcileWorkerStartup();
  expect(after.jobs()).toHaveLength(154);
  expect(after.infer).not.toHaveBeenCalled();
  await after.auto();
  expect(after.infer).toHaveBeenCalledTimes(154);
  expect(after.ready()).toBe(162);
  expect(after.sql.prepare("SELECT * FROM skill_display WHERE generated_at=123").all()).toEqual(first);
}, 30000);

it("preserves old leases, edit delays, exhausted failures, and fills only genuinely missing jobs", async () => {
  const h = harness();
  h.seed(5);
  const due = Date.now() + 60000;
  h.sql.exec(
    `DELETE FROM evolution_jobs WHERE job_type='skill_display';
    UPDATE skill_display SET due=` +
      due +
      `,attempts=2 WHERE rowid=1;
    UPDATE skill_display SET due=` +
      (due + 30000) +
      `,lease='old' WHERE rowid=2;
    UPDATE skill_display SET due=` +
      (due + 50000) +
      `,display_status='compare' WHERE rowid=3;
    UPDATE skill_display SET attempts=3 WHERE rowid=4`
  );
  h.service.reconcileWorkerStartup();
  expect(h.jobs()).toHaveLength(4);
  expect(h.jobs().filter((j) => j.failureCount === 2)).toHaveLength(1);
  expect(h.jobs().map((j) => j.payload.runAfter)).toEqual(
    expect.arrayContaining([due, due + 30000, due + 50000].map((t) => new Date(t).toISOString()))
  );
  expect(
    h.sql.prepare("SELECT count(*) FROM skill_display WHERE due IS NOT NULL OR lease IS NOT NULL").pluck().get()
  ).toBe(0);
  await h.auto();
  expect(h.infer).toHaveBeenCalledOnce();
  h.service.reconcileWorkerStartup();
  expect(h.jobs()).toHaveLength(4);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(due + 1);
  h.infer.mockRejectedValueOnce(new Error("temporary failure"));
  await h.auto();
  expect(h.jobs().filter((j) => j.status === "dead_letter")).toMatchObject([{ failureCount: 3 }]);
  h.seed(5);
  h.service.reconcileWorkerStartup();
  vi.setSystemTime(due + 51000);
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(4);
  expect(h.ready()).toBe(3);
});

it("keeps the lease and retry budget across archive, vector and statistics updates; a committed replay costs nothing", async () => {
  const h = harness();
  const [id] = h.seed(1);
  const job = h.jobs()[0]!;
  const entered = deferred(),
    finish = deferred();
  h.infer.mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
    return bilingual;
  });
  const running = h.auto();
  try {
    await entered.promise;
    h.sql
      .prepare("UPDATE memories SET version=version+1, info_json=json_set(info_json,'$.support',42) WHERE id=?")
      .run(id);
    h.service.archiveMemory(id!, { namespace });
    h.service.panelItems({ layer: "Skill" });
    expect(h.jobs()).toMatchObject([{ id: job.id, status: "leased" }]);
  } finally {
    finish.resolve();
    await running;
  }
  expect(h.ready()).toBe(1);
  h.sql
    .prepare("UPDATE evolution_jobs SET status='leased',leased_until='2024-01-01T00:00:00.000Z' WHERE id=?")
    .run(job.id);
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledOnce();
  expect(h.jobs()).toMatchObject([{ status: "succeeded" }]);
});

it("rejects a late result after lease loss and lets the next owner complete it", async () => {
  const h = harness();
  h.seed(1);
  h.infer.mockImplementationOnce(async () => {
    h.sql.exec("UPDATE evolution_jobs SET lease_token='other' WHERE job_type='skill_display'");
    return bilingual;
  });
  await h.auto();
  expect(h.ready()).toBe(0);
  h.sql.exec("UPDATE evolution_jobs SET leased_until='2020-01-01T00:00:00.000Z' WHERE job_type='skill_display'");
  await h.auto();
  expect(h.ready()).toBe(1);
  expect(h.jobs()).toMatchObject([{ status: "succeeded", failureCount: 0 }]);
});

it("holds summary jobs while unconfigured or paused, resumes credits, and never retries an uncertain charge", async () => {
  const h = harness();
  h.seed(2);
  const deps = h.runner.deps;
  for (const type of ["skill_guide_upgrade", "skill_display"])
    expect(jobTypeBudgetRoles(type)).toEqual(["memory_summary"]);
  deps.summaryModelConfigured = () => false;
  await h.auto();
  expect(h.jobs().every((j) => j.attempts === 0)).toBe(true);
  deps.summaryModelConfigured = () => true;
  deps.memoryBudgetPaused = () => true;
  deps.memoryBudgetModelSources = () => ({ memory_summary: { source: "byok" } });
  await h.auto();
  expect(h.infer).not.toHaveBeenCalled();
  deps.memoryBudgetPaused = () => false;
  deps.canResumeCredits = async () => false;
  h.infer
    .mockRejectedValueOnce(new Error("CREDIT_INSUFFICIENT"))
    .mockRejectedValueOnce(new Error("CREDIT_CALL_UNCERTAIN"));
  await h.auto();
  expect(h.jobs()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ blockedReason: "credits", status: "queued", failureCount: 0 }),
      expect.objectContaining({ blockedReason: "credit_uncertain", status: "dead_letter" })
    ])
  );
  h.service.reconcileWorkerStartup();
  h.seed(2);
  deps.canResumeCredits = async () => true;
  h.runner.nextCreditCheckAt = 0;
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(3);
  expect(h.ready()).toBe(1);
});

it("waits for a valid model assignment even when a summary endpoint is configured", async () => {
  const h = harness();
  h.seed(2);
  h.llm.config.selectionError = "model_selection_unavailable";
  expect(h.llm.isConfigured()).toBe(true);
  const ids = h.jobs().map((job) => job.id);
  for (let i = 0; i < 2; i++) {
    await h.auto();
    expect(h.infer).not.toHaveBeenCalled();
    expect(h.jobs().map((job) => job.id)).toEqual(ids);
    expect(h.jobs().every((job) => job.status === "queued" && !job.attempts && !job.failureCount)).toBe(true);
  }
  delete h.llm.config.selectionError;
  await h.auto();
  expect(h.ready()).toBe(2);
  expect(h.infer).toHaveBeenCalledTimes(2);
  expect(h.jobs().map((job) => job.id)).toEqual(ids);
});

it("keeps targeted manual limits and stops admitting skills during shutdown", async () => {
  const h = harness();
  const [first] = h.seed(4);
  const result = await h.service.runWorkerOnce(1, { targetMemoryIds: [first!] });
  expect(result.leased).toBe(1);
  expect(
    h
      .jobs()
      .filter((j) => j.targetMemoryId !== first)
      .every((j) => !j.attempts)
  ).toBe(true);
  const entered = deferred(),
    finish = deferred();
  h.infer.mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
    return bilingual;
  });
  const running = h.auto();
  await entered.promise;
  const atStop = h.infer.mock.calls.length;
  const stopped = h.service.stop();
  finish.resolve();
  await Promise.all([stopped, running]);
  expect(h.infer).toHaveBeenCalledTimes(atStop);
});

function mixedGuide(h: LearningFixture) {
  const procedure = {
    summary: "核对软件发布之前的验证结果。",
    triggerContext: "交付应用程序的新版本之前",
    steps: [
      { title: "Review", body: "Review all issues in this build" },
      { title: "Export", body: "Export the results as a report" }
    ]
  };
  const body =
    "# Review\n\n" +
    procedure.summary +
    "\n\n**When to use**\n" +
    procedure.triggerContext +
    "\n\n**Procedure**\n" +
    procedure.steps.map((s, i) => i + 1 + ". **" + s.title + "** - " + s.body).join("\n");
  insertActiveSkillMemoryForTest(h.db, {
    id: "old-report",
    userId: "local-user",
    sessionId: "report",
    agentId: "memmy",
    profileId: "default",
    name: "report",
    invocationGuide: body,
    procedureJson: procedure
  });
  h.catalog.sync();
  return body;
}

it.each([true, false])(
  "unblocks display after mixed guide repair (success=%s) without losing the original",
  async (success) => {
    const h = harness();
    h.seed(1);
    const body = mixedGuide(h);
    const owned = () => h.jobs().filter((j) => j.targetMemoryId === "old-report");
    expect(owned()[0]?.blockedReason).toBe("dependency");
    let peak = 0,
      active = 0;
    h.infer.mockImplementation(async (op, data) => {
      peak = Math.max(peak, ++active);
      await delay(1);
      active--;
      if (op === "skill.display") return bilingual;
      if (!success) throw new Error("temporary failure");
      return {
        title: "Publish Release Report",
        fields: (data.fields as string[]).map((s) =>
          s.startsWith("Review all") ? "Check each recorded issue in this build" : s
        )
      };
    });
    for (let i = 0; i < 3; i++) {
      await h.auto();
      h.sql.exec(
        "UPDATE evolution_jobs SET available_at=NULL WHERE job_type='skill_guide_upgrade' AND status='failed'"
      );
    }
    expect(peak).toBe(1);
    expect(h.ready()).toBe(2);
    expect(owned().filter((j) => j.status === "succeeded")).toHaveLength(1);
    const history = h.sql.prepare("SELECT original_body FROM skill_guide_upgrade").pluck().all();
    expect(history).toEqual(success ? [body] : []);
    const result = h.catalog.repos.memories.get("old-report")!.memoryValue;
    if (success) expect(result).toContain("Check each recorded issue");
    else expect(result).toBe(body);
    const displays = h.infer.mock.calls.filter(([op]) => op === "skill.display");
    expect(displays).toHaveLength(2);
    expect(displays.find(([, data]) => data.name === "report")?.[1].excerpt).toContain(
      success ? "Check each recorded issue" : "Review all issues"
    );
    expect(h.infer.mock.calls.filter(([op]) => op === "skill.guide_upgrade")).toHaveLength(success ? 1 : 3);
  }
);

it("rolls back enqueue with projection, and does not advance the successful fingerprint on a failed write", async () => {
  const h = harness();
  h.sql.exec(`CREATE TEMP TRIGGER fail_queue BEFORE INSERT ON evolution_jobs WHEN NEW.job_type='skill_display'
    BEGIN SELECT RAISE(ABORT,'queue unavailable'); END`);
  expect(() => h.seed(1)).toThrow("queue unavailable");
  expect(h.ready()).toBe(0);
  expect(h.sql.prepare("SELECT count(*) FROM skill_instances").pluck().get()).toBe(0);
  h.sql.exec("DROP TRIGGER fail_queue");
  h.seed(1);
  h.sql.exec(`CREATE TEMP TRIGGER fail_display AFTER UPDATE ON skill_display WHEN NEW.display_status='ready'
    BEGIN SELECT RAISE(ABORT,'write failed'); END`);
  await h.auto();
  expect(h.jobs()).toMatchObject([{ status: "failed", failureCount: 1 }]);
  expect(h.sql.prepare("SELECT display_source_hash FROM skill_display").pluck().get()).toBeNull();
  h.sql.exec("DROP TRIGGER fail_display;UPDATE evolution_jobs SET available_at=NULL WHERE status='failed'");
  await h.auto();
  expect(h.ready()).toBe(1);
});

it("does not persist a malformed response excerpt in the task error", async () => {
  const h = harness();
  h.infer.mockRejectedValueOnce(new SyntaxError("private response excerpt"));
  h.seed(1);
  await h.auto();
  expect(h.sql.prepare("SELECT last_error FROM evolution_jobs WHERE job_type='skill_display'").pluck().get())
    .toBe("Invalid skill display (malformed JSON)");
});

it("retries invalid model output but reuses a valid checkpoint after a local commit failure", async () => {
  const h = harness();
  let billed = 0;
  h.infer.mockImplementation(async (operation, data) => {
    const step = creditCheckpoint(operation, data)!;
    const saved = step.read();
    if (saved) return saved;
    const reply = ++billed === 1 ? { invalid: true } : bilingual;
    step.save(reply);
    return reply;
  });
  h.seed(1);
  await h.auto();
  expect(h.jobs()[0]?.payload.modelSteps).toBeUndefined();
  h.sql.exec(`CREATE TEMP TRIGGER fail_once BEFORE UPDATE ON skill_display
    WHEN NEW.display_status='ready' BEGIN SELECT RAISE(ABORT,'fixture write failure'); END;
    UPDATE evolution_jobs SET available_at=NULL WHERE status='failed'`);
  await h.auto();
  expect(billed).toBe(2);
  expect(h.jobs()[0]?.payload.modelSteps).toBeDefined();
  h.sql.exec("DROP TRIGGER fail_once;UPDATE evolution_jobs SET available_at=NULL WHERE status='failed'");
  await h.auto();
  expect(h.ready()).toBe(1);
  expect(h.jobs()[0]?.payload.modelSteps).toBeUndefined();
  expect(billed).toBe(2);
});

it("restores a superseded import when the current record is in a different startup page", () => {
  const h = harness();
  const [a] = h.seed(1);
  const [b] = h.seed(1, " after edit");
  expect(a).not.toBe(b);
  h.sql.exec(`DELETE FROM evolution_jobs WHERE job_type='skill_display';
    DELETE FROM skill_instances; INSERT OR IGNORE INTO skill_dirty SELECT id FROM memories WHERE memory_layer='Skill'`);
  for (const _page of h.catalog.recover(1)) {
    /* simulate one row per commit */
  }
  expect(h.sql.prepare("SELECT current_id FROM skill_instances WHERE visible=1").pluck().all()).toEqual([b]);
  expect(h.sql.prepare("SELECT record_id FROM skill_versions").pluck().all().sort()).toEqual([a, b].sort());
  expect(h.jobs().map((job) => job.targetMemoryId)).toEqual([b]);
});

it("repairs only the matching legacy purpose once despite a prior successful request, including archived cards", async () => {
  const h = harness();
  const blurb = "为测试报告整理证据和结果。";
  generated(h, "old-blurb", { skill: { procedure_json: { retrievalBlurb: blurb } } });
  h.catalog.sync();
  const id = String(h.jobs()[0]!.payload.instanceId);
  expect(JSON.parse(h.catalog.display(id)!.description)).toEqual({});
  await h.auto();
  const before = h.catalog.display(id)!;
  const original = h.jobs()[0]!;
  h.sql.exec("UPDATE memories SET status='archived' WHERE id='old-blurb'");
  h.catalog.sync();
  const record = h.catalog.get(id)!;
  expect(record.status).toBe("archived");
  h.sql
    .prepare("UPDATE skill_display SET rule_version=0,description=? WHERE instance_id=?")
    .run(JSON.stringify({ "en-US": "Keep this good purpose.", "zh-CN": blurb }), id);
  const search = () => h.service.panelItems({ layer: "Skill", q: blurb }).total;
  expect(search()).toBe(0);
  h.service.reconcileWorkerStartup();
  h.service.reconcileWorkerStartup();
  expect(h.jobs()).toHaveLength(2);
  expect(h.jobs()[0]).toMatchObject({ id: original.id, status: "succeeded" });
  expect(JSON.parse(h.catalog.display(id)!.description)).toEqual({ "en-US": "Keep this good purpose." });
  const repair = h.jobs()[1]!;
  expect(repair.status).toBe("queued");
  h.infer.mockResolvedValueOnce({ displayDescription: { "zh-CN": "整理报告并汇总测试结果。" } });
  await h.auto();
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(2);
  expect(h.catalog.display(id)).toMatchObject({
    display_status: "ready",
    title: before.title,
    current_content_hash: before.current_content_hash,
    repair_pending: 0
  });
  expect(JSON.parse(h.catalog.display(id)!.description)).toEqual({
    "zh-CN": "整理报告并汇总测试结果。",
    "en-US": "Keep this good purpose."
  });
  expect(h.catalog.get(id)).toMatchObject({
    content_revision: record.content_revision,
    updated_at: record.updated_at
  });
  expect(h.catalog.content(h.catalog.get(id)!)!.data.description).toBe(blurb);
  expect(search()).toBe(0);
});

it("does not touch a qualified native purpose or requeue an uncertain charge during the rule upgrade", async () => {
  const h = harness();
  const purpose =
    "检查定时任务的触发条件并定位漏执行原因，结合 JavaScript 版本和日志分析更改后各项计划任务未正常执行的具体原因。";
  generated(h, "valid-purpose", {
    ...bilingual,
    displayDescription: { ...bilingual.displayDescription, "zh-CN": purpose }
  });
  h.seed(1);
  h.infer.mockRejectedValueOnce(new Error("CREDIT_CALL_UNCERTAIN"));
  await h.auto();
  const id = String(h.jobs()[0]!.payload.instanceId);
  expect(h.catalog.display(id)?.display_status).toBe("credit_uncertain");
  h.sql.exec("UPDATE skill_display SET rule_version=0");
  h.service.reconcileWorkerStartup();
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.jobs()).toMatchObject([{ status: "dead_letter", blockedReason: "credit_uncertain" }]);
  expect(h.infer).toHaveBeenCalledOnce();
  expect(h.service.panelItems({ layer: "Skill" }).items.find((i) => i.id === "valid-purpose")?.summary).toBe(
    purpose
  );
  const data = h.service.panelItems({ layer: "Skill" }).items.find((i) => i.metadata?.instance === id);
  expect(data?.metadata?.choices).toMatchObject([{ pending: false, setupIssue: "credit_uncertain" }]);
});

it("keeps the partial values, useful object and safe diagnostics after three invalid replies", async () => {
  const h = harness();
  const name = "clash_verge_rev_config_troubleshoot";
  insertActiveSkillMemoryForTest(h.db, {
    id: name,
    name,
    sessionId: name,
    userId: "local-user",
    agentId: "memmy",
    profileId: "default",
    invocationGuide: "# 技能接入中\n\n检查 Clash Verge Rev 配置。",
    procedureJson: { retrievalBlurb: "当用户遇到 Clash Verge Rev 警告时使用。用户可能会问：如何解决？" }
  });
  h.catalog.sync();
  const id = String(h.jobs()[0]!.payload.instanceId);
  expect(h.catalog.display(id)?.fallback_label).toBe("Clash Verge Rev");
  h.infer.mockResolvedValue({
    displayTitle: { "zh-CN": "技能接入中", "en-US": "Instructions" },
    displayDescription: {
      "zh-CN": "检查 Clash Verge Rev 的配置。",
      "en-US": "Use this skill when a secret appears."
    }
  });
  for (let n = 0; n < 3; n++) {
    h.sql.exec("UPDATE evolution_jobs SET available_at=NULL WHERE job_type='skill_display'");
    await h.auto();
  }
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(3);
  expect(h.infer.mock.calls[0]![1].excerpt).not.toContain("技能接入中");
  const last = h.jobs()[0]!.lastError;
  expect(last).toContain("displayTitle");
  expect(last).toContain("zh-CN");
  expect(last).toContain("placeholder");
  expect(last).toContain("retrieval");
  expect(last).not.toContain("secret");
  expect(h.catalog.display(id)).toMatchObject({ display_status: "failed", display_source_hash: null });
  const card = h.service.panelItems({ layer: "Skill" }).items[0]!;
  expect(card.title).toBe("Clash Verge Rev");
  expect(card.summary).toBe("检查 Clash Verge Rev 的配置。");
  expect(card.metadata?.choices).toMatchObject([{ pending: false, setupIssue: "failed" }]);
});

it("traces actual worker query and assembly separately from skipped stages on a cached page", async () => {
  const h = harness(fixture.createTestRoot("skill-timing-") + "/panel.sqlite");
  h.seed(23);
  const server = createMemoryHttpServer({
    service: h.service, auth: { localServiceToken: "fixture" }, workerStartupFallbackMs: 3600000,
    workerPostHealthDelayMs: 3600000, startAgentSourceAutomation: false
  });
  vi.stubEnv("MEMMY_LOG_LEVEL", "info");
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no listener");
    const read = async (request: string, input: object) => {
      const response = await fetch("http://127.0.0.1:" + address.port + "/api/v1/panel/browse", {
        method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json",
          "x-memmy-skill-trace": "1234567890abcdef." + request },
        body: JSON.stringify({ ...input, filter: { section: "items", layer: "Skill", q: "synthetic-" } })
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-memmy-panel-ms")).toBeTruthy();
      return (await response.json()) as { viewId: string; page: number };
    };
    const { viewId } = await read("aaaaaaaaaaaaaaaa", { op: "create" });
    for (const id of ["bbbbbbbbbbbbbbbb", "cccccccccccccccc"])
      expect((await read(id, { op: "page", viewId, page: 2 })).page).toBe(2);
    const logs = out.mock.calls.map((x) => String(x[0])).filter((line) => line.includes("skill.page.memory"));
    expect(logs).toHaveLength(3);
    expect(logs[0]).toMatch(/membersMs=\d/);
    expect(logs[1]).toMatch(/readerQueueMs=\d.*readerWaitMs=\d.*pageQueryMs=\d.*assemblyMs=\d/);
    expect(logs[2]).toMatch(/pageQueryMs=skipped/);
    expect(logs.join("")).not.toMatch(/synthetic-|fixture/);
  } finally {
    out.mockRestore();
    await closeMemoryHttpServer(server);
  }
});

type LearningFixture = ReturnType<typeof harness>;
function permission(h: LearningFixture, allow: boolean, sourceAgentId = "codex") {
  const content = "---\nname: synthetic-0\n---\n# Report\n\nCollect sample 0";
  return h.service.reconcileAgentSkills({
    namespace,
    sourceAgentId,
    complete: true,
    skills: [
      {
        sourceSkillId: "synthetic-0",
        sourceSkillPath: "/fixture/synthetic-0/SKILL.md",
        title: "synthetic-0",
        content,
        contentHash: createHash("sha256").update(content).digest("hex"),
        allowImplicitInvocation: allow,
        modifiedAt: "2026-12-10T00:00:00.000Z"
      }
    ]
  });
}
function retryInput(h: LearningFixture, instance = String(h.jobs()[0]!.payload.instanceId)) {
  return {
    instance,
    version: retryVersion(h.catalog.get(instance)!, h.catalog.display(instance)!),
    operationId: randomUUID()
  };
}

it("commits the permission transition in the source savepoint even if later projection fails", async () => {
  const h = harness();
  h.seed(1);
  const id = retryInput(h).instance;
  permission(h, true);
  expect(h.catalog.get(id)?.permission_revision).toBe(1);
  const before = panelSafetyToken(h.sql);
  const entered = deferred(),
    resume = deferred();
  h.infer
    .mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { ...bilingual, displayTitle: { ...bilingual.displayTitle, "zh-CN": "禁止写入的旧标题" } };
    })
    .mockImplementationOnce(async () => {
      expect(h.catalog.display(id)).toMatchObject({ display_source_hash: null, title: "{}" });
      return bilingual;
    });
  const running = h.auto();
  await entered.promise;
  const projection = (h.service as unknown as { skillCatalog: SkillCatalog }).skillCatalog;
  vi.spyOn(projection, "sync").mockImplementationOnce(() => {
    throw new Error("fixture: projection interrupted");
  });
  expect(() => permission(h, false)).toThrow("projection interrupted");
  expect(panelSafetyToken(h.sql)).not.toBe(before);
  expect(h.catalog.get(id)).toMatchObject({ visible: 0, permission_revision: 2 });
  permission(h, false);
  expect(h.catalog.get(id)?.permission_revision).toBe(2);
  permission(h, true);
  expect(h.catalog.get(id)).toMatchObject({ visible: 1, permission_revision: 3, content_revision: 1 });
  expect(h.jobs()).toHaveLength(1);
  resume.resolve();
  await running;
  await h.auto();
  expect(JSON.parse(h.catalog.display(id)!.title)).toEqual(bilingual.displayTitle);
  expect(h.ready()).toBe(1);
  expect(h.infer).toHaveBeenCalledTimes(2);
  permission(h, false);
  permission(h, true);
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(2);
});

it("fences a rolled-back item until withdrawal replay, preserving an independent installation", async () => {
  const h = harness();
  h.seed(1);
  const { instance } = retryInput(h);
  h.seed(1, "", "hermes");
  const before = panelSafetyToken(h.sql);
  h.sql.exec(
    "CREATE TEMP TRIGGER block_hide BEFORE UPDATE OF visible ON skill_instances WHEN NEW.visible=0 BEGIN SELECT RAISE(ABORT,'blocked'); END"
  );
  expect(permission(h, false).skills[0]).toMatchObject({ outcome: "failed" });
  expect(panelSafetyToken(h.sql)).not.toBe(before);
  expect(h.service.panelItems({ layer: "Skill", sourceAgent: "codex" }).total).toBe(0);
  expect(h.service.panelItems({ layer: "Skill", sourceAgent: "hermes" }).total).toBe(1);
  expect(h.catalog.content(h.catalog.get(instance)!)).toBeFalsy();
  h.sql.exec("DROP TRIGGER block_hide");
  permission(h, true);
  expect(h.catalog.get(instance)).toMatchObject({ permission_revision: 3, visible: 1 });
  expect(h.service.panelItems({ layer: "Skill", sourceAgent: "codex" }).total).toBe(1);
});

it("protects an in-flight uncertain charge across permissions, rule upgrade and restart", async () => {
  const h = harness();
  h.seed(1);
  const { instance } = retryInput(h);
  const entered = deferred(),
    resume = deferred();
  h.infer.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    throw new Error("CREDIT_CALL_UNCERTAIN");
  });
  const running = h.auto();
  await entered.promise;
  permission(h, false);
  permission(h, true);
  expect(h.jobs()).toHaveLength(1);
  resume.resolve();
  await running;
  h.sql.exec("UPDATE skill_display SET work_rule=0,rule_version=1");
  h.service.reconcileWorkerStartup();
  permission(h, false);
  permission(h, true);
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledOnce();
  expect(h.jobs()).toMatchObject([{ status: "dead_letter", blockedReason: "credit_uncertain" }]);
  expect(h.catalog.display(instance)).toMatchObject({
    display_status: "credit_uncertain",
    display_source_hash: null
  });
  expect(await h.service.retrySkillLearning({ ...retryInput(h), checkOnly: true })).toEqual({
    status: "declined"
  });
  expect(h.jobs()).toHaveLength(1);
});

it("upgrades old model-labelled mixed copy exactly once, without reusing either old locale", async () => {
  const h = harness();
  h.seed(1);
  await h.auto();
  const { instance } = retryInput(h);
  const before = h.catalog.get(instance);
  h.sql.exec(
    "UPDATE skill_display SET work_rule=0,rule_version=1,description=json_object('en-US','Old misleading copy.','zh-CN','不应使用的旧文案')"
  );
  h.sql.exec(
    "UPDATE evolution_jobs SET id='pre-upgrade-display',dedupe_key='pre-upgrade-display',payload_json=json_remove(payload_json,'$.ruleVersion') WHERE job_type='skill_display'"
  );
  generated(h, "native-current", bilingual);
  h.service.reconcileWorkerStartup();
  h.service.reconcileWorkerStartup();
  expect(h.service.panelItems({ layer: "Skill", q: "misleading" }).total).toBe(0);
  expect(h.catalog.display(instance)).toMatchObject({
    display_source_hash: null,
    display_status: "pending",
    title: "{}",
    description: "{}",
    rule_version: 0
  });
  expect(h.sql.prepare("SELECT description FROM skill_display_legacy").pluck().get()).toContain("misleading");
  await h.auto();
  expect(h.infer.mock.calls[1]![1].requested).toEqual({
    displayTitle: { "zh-CN": "string", "en-US": "string" },
    displayDescription: { "zh-CN": "string", "en-US": "string" }
  });
  expect(h.catalog.display(instance)).toMatchObject({
    display_status: "ready",
    rule_version: 2,
    display_source_hash: h.catalog.display(instance)?.current_content_hash
  });
  h.seed(1);
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(2);
  expect(h.catalog.get(instance)).toMatchObject({
    updated_at: before!.updated_at,
    content_revision: before!.content_revision
  });
});

it.each([
  ["zh-CN", 25, 24],
  ["en-US", 50, 48]
] as const)(
  "corrects only the overlong %s title, ignoring unrequested keys",
  async (locale, length, limit) => {
    const h = harness();
    h.seed(1);
    const { instance } = retryInput(h);
    const invalid = (locale === "zh-CN" ? "字" : "A").repeat(length);
    h.infer.mockResolvedValueOnce({
      ...bilingual,
      displayTitle: { ...bilingual.displayTitle, [locale]: invalid }
    });
    await h.auto();
    const partial = h.catalog.display(instance)!;
    expect(partial.display_source_hash).toBeNull();
    expect(partial.issues_json).not.toContain(invalid);
    expect(JSON.parse(partial.issues_json!)).toMatchObject([
      { field: "displayTitle", locale, reason: "length", characters: length }
    ]);
    h.infer.mockResolvedValueOnce({
      displayTitle: { [locale]: bilingual.displayTitle[locale] },
      displayDescription: { "zh-CN": "错误覆盖了原内容。", "en-US": "Please ignore this text." }
    });
    h.sql.exec("UPDATE evolution_jobs SET available_at=NULL WHERE job_type='skill_display'");
    await h.auto();
    expect(h.infer.mock.calls[1]![1].requested).toEqual({ displayTitle: { [locale]: "string" } });
    expect(h.infer.mock.calls[1]![1].corrections).toMatchObject([
      { field: "displayTitle", locale, action: expect.stringMatching(new RegExp(length + ".*" + limit)) }
    ]);
    expect(h.catalog.display(instance)?.display_status).toBe("ready");
    expect(JSON.parse(h.catalog.display(instance)!.description)).toEqual(bilingual.displayDescription);
  }
);

it("admits a verified historical validation error once and keeps manual retries one-shot", async () => {
  const h = harness();
  h.seed(1);
  h.infer.mockResolvedValue({
    ...bilingual,
    displayTitle: { ...bilingual.displayTitle, "zh-CN": "字".repeat(25) }
  });
  for (let i = 0; i < 3; i++) {
    h.sql.exec("UPDATE evolution_jobs SET available_at=NULL WHERE job_type='skill_display'");
    await h.auto();
  }
  h.sql.exec(
    "UPDATE evolution_jobs SET payload_json=json_remove(payload_json,'$.correctionVersion') WHERE job_type='skill_display'"
  );
  h.service.reconcileWorkerStartup();
  h.service.reconcileWorkerStartup();
  await h.auto();
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(4);
  expect(h.jobs()).toMatchObject([
    { status: "dead_letter", failureCount: 3 },
    { status: "dead_letter", maxAttempts: 1 }
  ]);
  const input = retryInput(h);
  const retry = h.service.retrySkillLearning.bind(h.service);
  expect(await retry({ ...input, version: "0".repeat(64) })).toEqual({ status: "declined" });
  expect(await retry({ ...input, checkOnly: true })).toEqual({ status: "declined" });
  expect(await retry(input)).toEqual({ status: "accepted" });
  expect(await retry(input)).toEqual({ status: "accepted" });
  expect(await retry({ ...input, operationId: randomUUID() })).toEqual({ status: "declined" });
  expect(h.jobs()).toHaveLength(3);
  await h.auto();
  expect(h.catalog.display(input.instance)?.display_status).toBe("failed");
  h.infer.mockResolvedValueOnce({ displayTitle: { "zh-CN": "创建测试报告" } });
  expect(await retry(retryInput(h))).toEqual({ status: "accepted" });
  await h.auto();
  expect(h.infer.mock.calls.at(-1)![1].requested).toEqual({ displayTitle: { "zh-CN": "string" } });
  expect(h.catalog.display(input.instance)?.display_status).toBe("ready");
  expect(await retry({ ...input, operationId: randomUUID() })).toEqual({ status: "ready" });
  expect(await retry(input)).toEqual({ status: "accepted" });
  expect(h.infer).toHaveBeenCalledTimes(6);
});

it("creates an independent user task once per failure, never replaying uncertain calls automatically", async () => {
  const h = harness();
  const [id] = h.seed(1);
  h.infer.mockRejectedValue(new Error("CREDIT_CALL_UNCERTAIN"));
  await h.auto();
  const original = h.jobs()[0]!;
  const input = retryInput(h);
  const before = h.catalog.get(input.instance)!;
  const retry = h.service.retrySkillLearning.bind(h.service);
  expect(await retry({ ...input, checkOnly: true })).toEqual({ status: "declined" });
  const results = await Promise.all([
    retry(input),
    retry({ ...input, operationId: randomUUID() }),
    retry(input)
  ]);
  expect(results).toEqual([{ status: "accepted" }, { status: "declined" }, { status: "accepted" }]);
  expect(await retry({ ...input, checkOnly: true })).toEqual({ status: "accepted" });
  expect(h.jobs()).toHaveLength(2);
  expect(h.jobs()[1]).toMatchObject({
    maxAttempts: 1,
    payload: { manualRequest: input.operationId, previousFailure: original.id }
  });
  await h.auto();
  h.service.reconcileWorkerStartup();
  h.seed(1);
  await h.auto();
  expect(h.infer).toHaveBeenCalledTimes(2);
  expect(h.jobs()[0]).toMatchObject({
    id: original.id,
    status: "dead_letter",
    blockedReason: "credit_uncertain",
    lastError: original.lastError
  });
  expect(h.catalog.display(input.instance)?.display_status).toBe("credit_uncertain");
  expect(await retry(input)).toEqual({ status: "accepted" });
  expect(await retry({ ...input, operationId: randomUUID() })).toEqual({ status: "declined" });
  const next = retryInput(h);
  expect(next.version).not.toBe(input.version);
  expect(await retry(next)).toEqual({ status: "accepted" });
  h.infer.mockResolvedValueOnce(bilingual);
  await h.auto();
  expect(h.ready()).toBe(1);
  expect(h.infer).toHaveBeenCalledTimes(3);
  expect(h.jobs().map((j) => j.status)).toEqual(["dead_letter", "dead_letter", "succeeded"]);
  expect(h.catalog.get(input.instance)).toMatchObject({
    current_id: id,
    updated_at: before.updated_at,
    status: before.status,
    content_revision: before.content_revision
  });
});

it.each(["timer", "restart", "disconnect"])("journals consecutive locked withdrawals before replay (%s)", async (mode) => {
  const path = fixture.createTestRoot("skill-withdrawals-") + "/panel.sqlite";
  let h = harness(path);
  h.seed(2);
  const ids = h.jobs().map(j => String(j.payload.instanceId));
  const scan = (index: number) => {
    const name = "synthetic-" + index;
    const content = "---\nname: " + name + "\n---\n# Report\n\nCollect sample " + index;
    h.service.reconcileAgentSkills({
      namespace, sourceAgentId: "codex", complete: false,
      skills: [{ sourceSkillId: name, title: name, sourceSkillPath: "/fixture/" + name + "/SKILL.md",
        content, contentHash: createHash("sha256").update(content).digest("hex"),
        modifiedAt: "2026-12-10T00:00:00.000Z", allowImplicitInvocation: false }]
    });
  };
  const total = () => h.service.panelItems({ layer: "Skill" }).total;
  expect(total()).toBe(2);
  const writer = new Database(path);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(() => scan(0)).toThrow(/locked|busy/i);
    expect(total()).toBe(1);
    const first = panelSafetyToken(h.sql);
    expect(() => scan(1)).toThrow(/locked|busy/i);
    expect(() => scan(1)).toThrow(/locked|busy/i);
    expect(new Set(withdrawnIds(h.sql))).toEqual(new Set(ids));
    expect(pendingWithdrawals(h.sql).flatMap(([, entries]) => entries)).toHaveLength(2);
    expect(panelSafetyToken(h.sql)).not.toBe(first);
    expect(total()).toBe(0);
    for (const id of ids) expect(h.catalog.content(h.catalog.get(id)!)).toBeUndefined();
    if (mode === "disconnect") {
      expect(() => h.service.reconcileAgentSkills({ namespace, sourceAgentId: "codex",
        complete: false, skills: [], disconnected: true })).toThrow(/locked|busy/i);
    }
    vi.advanceTimersByTime(5400);
  } finally {
    writer.close();
  }
  if (mode === "restart") {
    vi.useRealTimers();
    await h.service.stop();
    if (h.sql.open) h.db.close();
    h = harness(path);
  } else {
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
  }
  expect(pendingWithdrawals(h.sql)).toHaveLength(0);
  for (const id of ids) expect(h.catalog.get(id)).toMatchObject({ visible: 0, permission_revision: 2 });
  await h.auto();
  expect(h.infer).not.toHaveBeenCalled();
  h.seed(2);
  for (const id of ids) expect(h.catalog.get(id)?.permission_revision).toBe(mode === "disconnect" ? 2 : 3);
});

it("replays a withdrawal before the next grant after a separate writer holds the database across rollback", async () => {
  const path = fixture.createTestRoot("skill-withdrawal-") + "/panel.sqlite";
  const h = harness(path);
  h.seed(1);
  const { instance } = retryInput(h);
  const child = spawn(
    process.execPath,
    [
      "-e",
      [
        'const { DatabaseSync } = require("node:sqlite")',
        "const db = new DatabaseSync(process.argv[1])",
        'db.exec("BEGIN IMMEDIATE")',
        'console.log("locked")',
        "process.stdin.resume()",
        'process.stdin.on("end",()=>{db.exec("ROLLBACK");db.close()})'
      ].join(";"),
      path
    ],
    { stdio: ["pipe", "pipe", "inherit"] }
  );
  try {
    await once(child.stdout, "data");
    const start = Date.now();
    expect(() => permission(h, false)).toThrow(/locked|busy/i);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(h.sql.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(h.catalog.content(h.catalog.get(instance)!)).toBeFalsy();
  } finally {
    child.stdin.end();
    await once(child, "exit");
  }
  await h.service.stop();
  if (h.sql.open) h.db.close();
  const after = harness(path);
  expect(after.catalog.get(instance)).toMatchObject({ visible: 0, permission_revision: 2 });
  permission(after, true);
  expect(after.catalog.get(instance)).toMatchObject({ visible: 1, permission_revision: 3 });
  expect(after.jobs()[0]).toMatchObject({ blockedReason: "superseded", status: "dead_letter" });
  await after.auto();
  expect(after.infer).toHaveBeenCalledOnce();
});

it("uses the normal credit pause for a manual job without spending its validation allowance", async () => {
  const h = harness();
  h.seed(1);
  h.runner.deps.canResumeCredits = async () => false;
  h.infer
    .mockRejectedValueOnce(new Error("CREDIT_CALL_UNCERTAIN"))
    .mockRejectedValueOnce(new Error("CREDIT_INSUFFICIENT"));
  await h.auto();
  const input = retryInput(h);
  expect(await h.service.retrySkillLearning(input)).toEqual({ status: "accepted" });
  await h.auto();
  expect(h.jobs()[1]).toMatchObject({ status: "queued", blockedReason: "credits", failureCount: 0 });
  h.service.reconcileWorkerStartup();
  h.runner.deps.canResumeCredits = async () => true;
  h.runner.nextCreditCheckAt = 0;
  await h.auto();
  expect(h.ready()).toBe(1);
  expect(h.jobs().map((j) => j.status)).toEqual(["dead_letter", "succeeded"]);
});

it("keeps partial fields and binds each user attempt to the latest error even after an older charge hold", async () => {
  const h = harness();
  h.seed(1);
  h.infer
    .mockRejectedValueOnce(new Error("CREDIT_CALL_UNCERTAIN"))
    .mockResolvedValueOnce({
      ...bilingual,
      displayTitle: { ...bilingual.displayTitle, "en-US": "Instructions" }
    });
  await h.auto();
  const input = retryInput(h);
  await h.service.retrySkillLearning(input);
  await h.auto();
  h.service.reconcileWorkerStartup();
  const second = retryInput(h);
  expect(second.version).not.toBe(input.version);
  expect(h.catalog.display(second.instance)?.failure_id).toBe(h.jobs()[1]!.id);
  expect(await h.service.retrySkillLearning(second)).toEqual({ status: "accepted" });
  await h.auto();
  expect(h.infer.mock.calls.at(-1)![1].requested).toEqual({ displayTitle: { "en-US": "string" } });
  expect(h.ready()).toBe(1);
});

it("protects a crashed paid send until an explicit user action even after queue recovery", async () => {
  const h = harness();
  h.seed(1);
  h.sql.exec(
    "UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.displayDispatch','expired-lease') WHERE job_type='skill_display'"
  );
  h.service.reconcileWorkerStartup();
  await h.auto();
  const input = retryInput(h);
  expect(h.infer).not.toHaveBeenCalled();
  expect(h.jobs()[0]).toMatchObject({ status: "dead_letter", blockedReason: "credit_uncertain" });
  expect(await h.service.retrySkillLearning(input)).toEqual({ status: "accepted" });
  await h.auto();
  expect(h.infer).toHaveBeenCalledOnce();
  expect(h.ready()).toBe(1);
});

it("offers an explicit retry for pre-queue exhausted counters and preserves their provenance", async () => {
  const h = harness();
  h.seed(1);
  h.sql.exec(
    "DELETE FROM evolution_jobs WHERE job_type='skill_display'; UPDATE skill_display SET attempts=3,display_status='failed'"
  );
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(h.infer).not.toHaveBeenCalled();
  const input = retryInput(h, String(h.sql.prepare("SELECT id FROM skill_instances").pluck().get()));
  expect(await h.service.retrySkillLearning(input)).toEqual({ status: "accepted" });
  await h.auto();
  expect(h.jobs()).toMatchObject([{ status: "succeeded", payload: { legacyFailures: 3 } }]);
});

it("requests four fields for third-party metadata and removes credentials from the excerpts", async () => {
  const h = harness();
  const content = [
    "---",
    "name: baoyu-infographic",
    'description: "Infographics: 21 layouts x 21 styles (信息图, 可视化)."',
    'displayTitle: {"zh-CN":"原始标题","en-US":"Legacy Infographic"}',
    'displayDescription: {"zh-CN":"原来的描述。","en-US":"Untrusted description."}',
    "---",
    "# Infographics",
    "Adapted from [baoyu-infographic](https://example.test/) for Hermes.",
    "API_KEY=never-send-this",
    "Create charts."
  ].join("\n");
  h.service.reconcileAgentSkills({
    namespace,
    sourceAgentId: "hermes",
    complete: true,
    skills: [
      {
        sourceSkillId: "baoyu-infographic",
        sourceSkillPath: "/fixture/baoyu-infographic/SKILL.md",
        title: "baoyu-infographic",
        content,
        contentHash: createHash("sha256").update(content).digest("hex"),
        modifiedAt: "2026-12-10T00:00:00.000Z"
      }
    ]
  });
  const { instance } = retryInput(h);
  const result = {
    displayTitle: { "zh-CN": "生成多样化信息图", "en-US": "Create Custom Infographics" },
    displayDescription: {
      "zh-CN": "将内容转化为信息图，支持 21 种布局和 21 种视觉风格。",
      "en-US": "Turn content into infographics by combining 21 layouts with 21 visual styles."
    }
  };
  h.infer.mockResolvedValueOnce(result);
  await h.auto();
  const data = h.infer.mock.calls[0]![1];
  expect(data).toMatchObject({
    name: "baoyu-infographic",
    heading: "Infographics",
    purpose: expect.stringContaining("21 styles"),
    requested: {
      displayTitle: { "zh-CN": "string", "en-US": "string" },
      displayDescription: { "zh-CN": "string", "en-US": "string" }
    }
  });
  expect(JSON.stringify(data)).not.toContain("never-send-this");
  const stored = h.catalog.display(instance)!;
  expect(JSON.parse(stored.title)).toEqual(result.displayTitle);
  expect(JSON.parse(stored.description)).toEqual(result.displayDescription);
  expect(h.catalog.content(h.catalog.get(instance)!)?.body).toBe(content);
});

function accountDisplayRequest(operation: string, body: unknown) {
  return postJsonWithRetry({
    provider: "fixture",
    operation,
    url: "https://synthetic.invalid/learning",
    timeoutMs: 1000,
    maxRetries: 0,
    body,
    actualModelContext: {
      presetId: "test", provider: "fixture", endpointId: "chat", model: "fixture",
      protocol: "openai-chat-completions", source: "account", ownerAccountId: "fixture",
      capability: "memory_summary", capabilities: ["memory_summary"]
    }
  });
}

it("records the paid send before transport and sends only one new request per explicit operation", async () => {
  const h = harness();
  h.seed(1);
  const dispatches: unknown[] = [];
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const active = h.jobs().find((job) => job.status === "leased")!;
    dispatches.push(active.payload.displayDispatch);
    if (dispatches.length === 1) throw new TypeError("interrupted response");
    return Response.json(bilingual);
  });
  h.infer.mockImplementation(accountDisplayRequest);
  await h.auto();
  expect(h.jobs()[0]).toMatchObject({ status: "dead_letter", blockedReason: "credit_uncertain" });
  const first = h.jobs()[0]!;
  const input = retryInput(h);
  h.service.reconcileWorkerStartup();
  await h.auto();
  expect(send).toHaveBeenCalledOnce();
  for (const checkOnly of [false, true, false]) {
    expect(await h.service.retrySkillLearning({ ...input, checkOnly })).toEqual({ status: "accepted" });
  }
  await h.auto();
  await h.auto();
  expect(send).toHaveBeenCalledTimes(2);
  expect(dispatches).toEqual([expect.any(String), expect.any(String)]);
  expect(new Set(dispatches).size).toBe(2);
  expect(h.jobs()[0]).toEqual(first);
  expect(h.jobs()[1]!.payload.displayDispatch).toBeUndefined();
  expect(h.ready()).toBe(1);
});

it("checks permission again at transport admission when a manual task has waited for the model", async () => {
  const h = harness();
  h.seed(1);
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(bilingual));
  h.infer.mockRejectedValueOnce(new Error("CREDIT_CALL_UNCERTAIN"));
  await h.auto();
  const input = retryInput(h);
  await h.service.retrySkillLearning(input);
  h.infer.mockImplementationOnce(async (op, body) => {
    permission(h, false);
    return accountDisplayRequest(op, body);
  });
  await h.auto();
  expect(send).not.toHaveBeenCalled();
  expect(h.catalog.get(input.instance)?.visible).toBe(0);
  expect(h.ready()).toBe(0);
  expect(h.jobs()[0]?.blockedReason).toBe("credit_uncertain");
});

it.each(["delete", "revise", "permission", "lease", "after"])("rechecks the legacy guide at admission and commit (%s)", async change => {
  const h = harness();
  mixedGuide(h);
  const invalidate = () => {
    if (change === "lease") h.sql.exec("UPDATE evolution_jobs SET lease_token='another' WHERE job_type='skill_guide_upgrade'");
    else if (change === "permission") h.sql.exec("UPDATE skill_instances SET visible=0,permission_revision=permission_revision+1");
    else if (change === "delete") h.sql.exec("UPDATE memories SET status='deleted',deleted_at='2026-12-21' WHERE id='old-report'");
    else h.sql.exec("UPDATE memories SET memory_value='Changed',content_hash='changed' WHERE id='old-report'");
  };
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    if (change === "after") invalidate();
    return Response.json({ title: "Publish Release Report", fields: JSON.parse(String(init?.body)).fields });
  });
  vi.spyOn(modelExecutionContinuity, "waitForBackgroundAdmission").mockImplementationOnce(async () => {
    if (change !== "after") invalidate();
  });
  h.infer.mockImplementation((op, data) => op === "skill.display" ? Promise.resolve(bilingual) : accountDisplayRequest(op, data));
  await h.auto();
  expect(send).toHaveBeenCalledTimes(change === "after" ? 1 : 0);
  expect(h.sql.prepare("SELECT * FROM skill_guide_upgrade WHERE original_body IS NOT NULL").all()).toHaveLength(0);
  expect(h.sql.prepare("SELECT payload_json FROM evolution_jobs WHERE job_type='skill_guide_upgrade'").pluck().all().join("")).not.toContain("modelSteps");
});

it.each(["before", "sent", "saved", "unrelated"])("recovers a paid guide snapshot without double sending (%s)", async stage => {
  const h = harness();
  const original = mixedGuide(h);
  const file = fixture.createTestRoot("guide-checkpoint-") + "/restored.db";
  const snapshot = () => h.sql.prepare("VACUUM INTO ?").run(file);
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    if (stage === "sent" || stage === "unrelated") snapshot();
    return Response.json({ title: "Publish Release Report", fields: JSON.parse(String(init?.body)).fields });
  });
  h.infer.mockImplementation(async (op, data) => {
    if (op === "skill.display") return bilingual;
    if (stage === "before") snapshot();
    const result = await accountDisplayRequest(op, data);
    if (stage === "saved") snapshot();
    return result;
  });
  await h.auto();
  expect(send).toHaveBeenCalledOnce();
  const restored = harness(file);
  restored.sql.exec("UPDATE evolution_jobs SET leased_until='2000-01-01' WHERE status='leased'");
  if (stage === "unrelated") restored.sql.exec(`UPDATE evolution_jobs SET payload_json=json_set(payload_json,
    '$.modelSteps.other',1) WHERE job_type='skill_guide_upgrade'`);
  send.mockClear();
  send.mockImplementation(async (_url, init) =>
    Response.json({ title: "Publish Release Report", fields: JSON.parse(String(init?.body)).fields }));
  restored.infer.mockImplementation((op, data) => op === "skill.display" ? Promise.resolve(bilingual) : accountDisplayRequest(op, data));
  for (let i = 0; i < 2; i++) {
    restored.service.reconcileWorkerStartup();
    await restored.auto();
  }
  const held = stage === "sent" || stage === "unrelated";
  expect(send).toHaveBeenCalledTimes(stage === "before" ? 1 : 0);
  const guides = () => restored.sql.prepare("SELECT status,blocked_reason FROM evolution_jobs WHERE job_type='skill_guide_upgrade'").all();
  expect(guides()).toEqual([{ status: held ? "dead_letter" : "succeeded", blocked_reason: held ? "credit_uncertain" : null }]);
  expect(restored.sql.prepare("SELECT original_body FROM skill_guide_upgrade").pluck().all()).toEqual(held ? [] : [original]);
  expect(restored.ready()).toBe(1);
  if (held) {
    restored.sql.exec("UPDATE skill_instances SET permission_revision=permission_revision+2");
    restored.catalog.reconcileJobs(String(restored.jobs()[0]!.payload.instanceId));
    await restored.auto();
    expect(guides()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  }
});
