import { describe, expect, it } from "vitest";
import { ScheduleCatalog, ScheduleCatalogStateSchema, type ScheduleExecutor } from "../src/schedules/schedule-catalog.js";
import { EnterpriseScheduleBatchResultSchema, type EnterpriseScheduleCreateInput } from "../src/schedules/schedules.js";

const keys = Array.from({ length: 12 }, (_, index) => `${(index + 1).toString().padStart(8, "0")}-1111-4111-8111-111111111111`);
function definition(): EnterpriseScheduleCreateInput {
  return { name: "Reminder", prompt: "Remind me", projectId: null, attachments: [], instanceId: "sales", engineId: "codex",
    modelMode: "auto", modelPresetId: null, model: null, rule: { kind: "every", everySeconds: 180 }, timeZone: "Asia/Shanghai",
    activeFrom: null, activeUntil: null, delivery: { enabled: false, channel: null, recipientLabel: null }, idempotencyKey: keys[0]! };
}
function harness() {
  let clock = new Date("2026-11-04T12:00:00.000Z");
  let serial = 0;
  const starts: string[] = [];
  const executor: ScheduleExecutor = { async start(request) {
    starts.push(request.runId);
    return { sessionId: "session", turnId: request.runId, sessionKey: "session-key" };
  } };
  const book = new ScheduleCatalog({ now: () => clock, createId: () => `id-${++serial}`, executor });
  const job = book.createJob(definition()).job;
  return { book, job, starts, executor, advance: () => { clock = new Date(clock.getTime() + 600_000); } };
}

describe("schedule lifecycle", () => {
  it("pauses an executing schedule without cancelling its result, and resumes from the current clock", async () => {
    const { book, job, starts, advance } = harness();
    const run = await book.runNow(job.id, { expectedVersion: 1, idempotencyKey: keys[1]! });
    const paused = book.batch({ action: "pause", jobs: [{ id: job.id, expectedVersion: 1 }], idempotencyKey: keys[2]! });
    expect(paused.jobs[0]).toMatchObject({ status: "paused", runningCount: 1, nextRunAt: null, version: 2 });
    advance();
    await book.tick();
    expect(starts).toHaveLength(1);
    expect(book.nextWakeAt()).toBeNull();
    expect(book.observeTurn({ sessionId: "session", turnId: run.run.id, phase: "stop", summary: "Done" })).toBe(true);
    expect(book.listJobs().jobs[0]).toMatchObject({ status: "paused", runningCount: 0, nextRunAt: null });
    expect(book.listRuns().runs[0]).toMatchObject({ status: "completed", summary: "Done" });
    const resumed = book.batch({ action: "resume", jobs: [{ id: job.id, expectedVersion: 2 }], idempotencyKey: keys[3]! });
    expect(resumed.jobs[0]).toMatchObject({ status: "active", version: 3, nextRunAt: "2026-11-04T20:12:00.000+08:00" });
  });

  it("keeps a manually executed paused schedule paused after completion and after editing", async () => {
    const { book, job } = harness();
    book.batch({ action: "pause", jobs: [{ id: job.id, expectedVersion: 1 }], idempotencyKey: keys[1]! });
    const run = await book.runNow(job.id, { expectedVersion: 2, idempotencyKey: keys[2]! });
    expect(run.job).toMatchObject({ status: "paused", runningCount: 1, nextRunAt: null });
    book.observeTurn({ sessionId: "session", turnId: run.run.id, phase: "error", summary: "Failed" });
    expect(book.listJobs().jobs[0]).toMatchObject({ status: "paused", runningCount: 0, nextRunAt: null });
    const updated = book.updateJob(job.id, { ...definition(), name: "Edited", expectedVersion: 2, idempotencyKey: keys[3]! });
    expect(updated.job).toMatchObject({ status: "paused", nextRunAt: null });
  });

  it("ends permanently, keeps history, survives state reload, and never revives on a late event", async () => {
    const { book, job, starts, advance, executor } = harness();
    const run = await book.runNow(job.id, { expectedVersion: 1, idempotencyKey: keys[1]! });
    const end = { action: "end" as const, jobs: [{ id: job.id, expectedVersion: 1 }], idempotencyKey: keys[2]! };
    const ended = book.batch(end);
    expect(ended.jobs[0]).toMatchObject({ status: "ended", version: 2, runningCount: 1, nextRunAt: null });
    expect(ended.retainedRunIds).toEqual([run.run.id]);
    expect(book.batch(end)).toEqual(ended);
    book.observeTurn({ sessionId: "session", turnId: run.run.id, phase: "cancel", summary: null });
    expect(book.observeTurn({ sessionId: "session", turnId: run.run.id, phase: "stop", summary: "Late result" })).toBe(false);
    expect(book.listJobs().jobs[0]).toMatchObject({ status: "ended", runningCount: 0, nextRunAt: null });
    expect(book.listRuns().runs[0]).toMatchObject({ status: "cancelled", summary: null });
    const restored = new ScheduleCatalog({ state: ScheduleCatalogStateSchema.parse(book.getState()), executor });
    advance();
    await restored.tick();
    expect(starts).toHaveLength(1);
    expect(restored.nextWakeAt()).toBeNull();
    await expect(restored.runNow(job.id, { expectedVersion: 2, idempotencyKey: keys[3]! })).rejects.toThrow("定时任务已结束");
    expect(() => restored.batch({ action: "resume", jobs: [{ id: job.id, expectedVersion: 2 }], idempotencyKey: keys[4]! })).toThrow("定时任务已结束");
    expect(() => restored.updateJob(job.id, { ...definition(), expectedVersion: 2, idempotencyKey: keys[5]! })).toThrow("定时任务已结束");
    expect(restored.listRuns().runs).toHaveLength(1);
  });

  it("does not partially change a mixed batch with an outdated version", () => {
    const { book, job } = harness();
    const second = book.createJob({ ...definition(), idempotencyKey: keys[1]! }).job;
    expect(() => book.batch({ action: "end", jobs: [{ id: job.id, expectedVersion: 1 }, { id: second.id, expectedVersion: 2 }], idempotencyKey: keys[2]! })).toThrow("定时任务已被更新");
    expect(book.listJobs().jobs.map(item => item.status)).toEqual(["active", "active"]);
  });

  it("accepts older batch responses without cancellation details", () => {
    expect(EnterpriseScheduleBatchResultSchema.parse({ revision: 1, affectedIds: ["job"], jobs: [], retainedRunIds: [] }).cancellationFailures).toEqual([]);
  });
});
