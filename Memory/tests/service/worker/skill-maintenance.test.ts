import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jobTypeBudgetRoles } from "@memmy/agent-source-core";
import { createMemoryHttpServer, MemoryDb, type LlmClient } from "../../../src/index.js";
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
    UPDATE skill_display SET due=NULL,display_status='ready',display_source='model',generated_at=123,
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

it.each([true, false])(
  "unblocks display after mixed guide repair (success=%s) without losing the original",
  async (success) => {
    const h = harness();
    h.seed(1);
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
      return await response.json() as { viewId: string; page: number };
    };
    const { viewId } = await read("aaaaaaaaaaaaaaaa", { op: "create" });
    for (const id of ["bbbbbbbbbbbbbbbb", "cccccccccccccccc"])
      expect((await read(id, { op: "page", viewId, page: 2 })).page).toBe(2);
    const logs = out.mock.calls.map(x => String(x[0])).filter(line => line.includes("skill.page.memory"));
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
