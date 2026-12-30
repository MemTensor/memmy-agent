import { describe, expect, it } from "vitest";
import { ScheduleCatalog, ScheduleCatalogError, type ScheduleCatalogState, type ScheduleExecutionRequest } from "../src/schedules/schedule-catalog.js";
import type { EnterpriseScheduleCreateInput } from "../src/schedules/schedules.js";

const key = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
function definition(overrides: Partial<EnterpriseScheduleCreateInput> = {}): EnterpriseScheduleCreateInput {
  return { name: "Reminder", prompt: "Remind me", projectId: null, attachments: [], instanceId: "sales", engineId: "codex",
    modelMode: "auto", modelPresetId: null, model: null, rule: { kind: "every", everySeconds: 180 }, timeZone: "Asia/Shanghai",
    activeFrom: null, activeUntil: null, delivery: { enabled: false, channel: null, recipientLabel: null }, idempotencyKey: key(1), ...overrides };
}
function harness(options: { initial?: string; definition?: Partial<EnterpriseScheduleCreateInput>; failFirst?: boolean; acceptDelayMs?: number | number[] } = {}) {
  let clock = new Date(options.initial ?? "2026-11-04T12:00:00.000Z"), serial = 0;
  const requests: ScheduleExecutionRequest[] = [];
  const executor = { async start(request: ScheduleExecutionRequest) {
    requests.push(request);
    if (options.failFirst && requests.length === 1) throw new ScheduleCatalogError("engine_unavailable", "Not ready");
    const delays = options.acceptDelayMs;
    const delay = Array.isArray(delays) ? delays[(requests.length - 1) % delays.length]! : delays ?? 0;
    clock = new Date(clock.getTime() + delay);
    return { sessionId: "session", turnId: request.runId, sessionKey: `key:${request.runId}` };
  } };
  const fresh = (state?: ScheduleCatalogState) => new ScheduleCatalog({ now: () => clock, createId: () => `id-${++serial}`, executor, state });
  let book = fresh();
  const job = book.createJob(definition(options.definition)).job;
  return { job, requests, get book() { return book; }, set(time: string) { clock = new Date(time); },
    async due(lateMs = 0) { const next = book.nextWakeAt(); if (!next) throw new Error("No next wake"); clock = new Date(next.getTime() + lateMs); await book.tick(); },
    finish(phase: "stop" | "cancel" | "error" = "stop") { return book.observeTurn({ sessionId: "session", turnId: requests.at(-1)!.runId, phase, summary: phase === "error" ? "Runtime failed" : "Done" }); },
    reload(state = book.getState()) { book = fresh(structuredClone(state)); } };
}

describe("persistent automatic execution limits", () => {
  it("keeps an unlimited task running through 25 automatic rounds and reload", async () => {
    const h = harness();
    for (let i = 1; i <= 25; i += 1) { await h.due(); h.finish(); if (i === 10) h.reload(); }
    expect(h.requests.map(request => request.ordinal)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(h.requests.every(request => request.maxRuns === null)).toBe(true);
    expect(h.book.listJobs().jobs[0]).toMatchObject({ maxRuns: null, scheduledRunCount: 25, status: "active", nextRunAt: "2026-11-04T21:18:00.000+08:00" });
  });

  it("stops exactly at the configured limit, including across restart, and retains run history", async () => {
    const h = harness({ definition: { maxRuns: 4 } });
    await h.due(); h.finish(); await h.due(); h.finish(); h.reload();
    await h.due(); h.finish(); await h.due();
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "running", scheduledRunCount: 4, runningCount: 1, nextRunAt: null });
    h.finish(); h.reload(); h.set("2026-11-05T12:00:00.000Z"); await h.book.tick();
    expect(h.requests).toHaveLength(4);
    expect(h.book.nextWakeAt()).toBeNull();
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "ended", endReason: "limit", scheduledRunCount: 4, runningCount: 0, nextRunAt: null });
    expect(h.book.listRuns().total).toBe(4);
    expect(h.book.listRuns().runs.map(run => run.ordinal)).toEqual([4, 3, 2, 1]);
  });

  it("counts only accepted automatic starts, excludes manual trials, and retains accepted failures/cancels", async () => {
    const h = harness({ definition: { maxRuns: 2 }, failFirst: true });
    await h.due();
    expect(h.book.listJobs().jobs[0]?.scheduledRunCount).toBe(0);
    expect(h.book.listRuns().runs[0]).toMatchObject({ status: "failed", ordinal: null, startedAt: null });
    await h.book.runNow(h.job.id, { expectedVersion: 1, idempotencyKey: key(2) }); h.finish();
    expect(h.requests.at(-1)).toMatchObject({ ordinal: null, scheduledAt: null, maxRuns: 2 });
    expect(h.book.listJobs().jobs[0]?.scheduledRunCount).toBe(0);
    await h.due(); h.finish("error");
    expect(h.book.listJobs().jobs[0]?.scheduledRunCount).toBe(1);
    await h.due(); h.finish("cancel");
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "ended", endReason: "limit", scheduledRunCount: 2 });
  });

  it("does not reset counts on edit and only restores a limit-ended job through an explicit larger or removed limit", async () => {
    const h = harness({ definition: { maxRuns: 1 } }); await h.due(); h.finish();
    expect(() => h.book.batch({ action: "resume", jobs: [{ id: h.job.id, expectedVersion: 1 }], idempotencyKey: key(2) })).toThrow("已结束");
    await expect(h.book.runNow(h.job.id, { expectedVersion: 1, idempotencyKey: key(3) })).rejects.toThrow("已结束");
    const nameOnly = h.book.updateJob(h.job.id, { ...definition(), name: "Renamed", expectedVersion: 1, idempotencyKey: key(4) });
    expect(nameOnly.job).toMatchObject({ status: "ended", endReason: "limit", maxRuns: 1, scheduledRunCount: 1 });
    const raised = h.book.updateJob(h.job.id, { ...definition({ maxRuns: 2 }), expectedVersion: 2, idempotencyKey: key(5) });
    expect(raised.job).toMatchObject({ status: "active", endReason: null, maxRuns: 2, scheduledRunCount: 1 });
    await h.due(); h.finish();
    const unlimited = h.book.updateJob(h.job.id, { ...definition({ maxRuns: null }), expectedVersion: 3, idempotencyKey: key(6) });
    expect(unlimited.job).toMatchObject({ status: "active", maxRuns: null, scheduledRunCount: 2 });
  });

  it("keeps explicit manual end permanent even when an edit proposes removing the limit", () => {
    const h = harness({ definition: { maxRuns: 4 } });
    h.book.batch({ action: "end", jobs: [{ id: h.job.id, expectedVersion: 1 }], idempotencyKey: key(2) });
    expect(h.book.listJobs().jobs[0]?.endReason).toBe("manual");
    expect(() => h.book.updateJob(h.job.id, { ...definition({ maxRuns: null }), expectedVersion: 2, idempotencyKey: key(3) })).toThrow("已结束");
    const old = h.book.getState(); delete old.jobs[0]!.endReason; h.reload(old);
    expect(h.book.listJobs().jobs[0]?.endReason).toBe("manual");
    expect(() => h.book.batch({ action: "resume", jobs: [{ id: h.job.id, expectedVersion: 2 }], idempotencyKey: key(4) })).toThrow("已结束");
  });

  it("migrates totals from legacy accepted scheduled runs, excluding manual and rejected starts", async () => {
    const h = harness({ failFirst: true }); await h.due(); await h.due(); h.finish();
    await h.book.runNow(h.job.id, { expectedVersion: 1, idempotencyKey: key(2) }); h.finish();
    await h.due(); h.finish();
    const old = h.book.getState(); delete old.jobs[0]!.scheduledRunCount; delete old.jobs[0]!.lastScheduledStartAt; delete old.jobs[0]!.maxRuns;
    h.reload(old);
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "active", maxRuns: null, scheduledRunCount: 2, lastScheduledStartAt: h.book.listRuns().runs[0]!.startedAt });
    expect(h.book.consumeDirty()).toBe(true);
    await h.due(); h.finish(); expect(h.requests.at(-1)?.ordinal).toBe(3);
  });

  it("does not revive an exhausted job when it is paused during the final execution", async () => {
    const h = harness({ definition: { maxRuns: 1 } }); await h.due();
    h.book.batch({ action: "pause", jobs: [{ id: h.job.id, expectedVersion: 1 }], idempotencyKey: key(2) }); h.finish();
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "ended", endReason: "limit", scheduledRunCount: 1, nextRunAt: null });
  });
});

describe("elapsed intervals and calendar schedules without catch-up bursts", () => {
  it("eliminates the observed 6.929-second second catch-up by timing the next interval from the actual start", async () => {
    const h = harness({ initial: "2026-11-03T12:18:45.953Z" });
    h.set("2026-11-03T12:39:45.769Z"); await h.book.tick();
    expect(h.requests[0]).toMatchObject({ scheduledAt: "2026-11-03T20:21:45.953+08:00", ordinal: 1 });
    expect(h.book.listJobs().jobs[0]?.nextRunAt).toBe("2026-11-03T20:42:45.769+08:00");
    h.set("2026-11-03T12:39:52.694Z"); h.finish();
    h.set("2026-11-03T12:39:52.698Z"); await h.book.tick(); expect(h.requests).toHaveLength(1);
    await h.due(); expect(h.requests).toHaveLength(2);
    expect(h.requests[1]?.scheduledAt).toBe("2026-11-03T20:42:45.769+08:00");
    expect(h.book.getState().jobs[0]?.anchorAt).toBe("2026-11-03T20:18:45.953+08:00");
  });


  it("keeps unlimited three-minute rounds reliable with real IPC latency and timer jitter", async () => {
    const h = harness({ acceptDelayMs: [70, 100] });
    const accepted: number[] = [];
    for (let round = 0; round < 26; round += 1) {
      const due = h.book.nextWakeAt()!.getTime();
      await h.due(5);
      const run = h.book.listRuns().runs[0]!;
      expect(Date.parse(run.triggeredAt)).toBe(due + 5);
      expect(Date.parse(run.startedAt!)).toBe(due + 5 + (round % 2 === 0 ? 70 : 100));
      accepted.push(Date.parse(run.startedAt!));
      h.finish();
      expect(h.book.nextWakeAt()!.getTime() - accepted.at(-1)!).toBe(180_000);
      if (round === 12) h.reload();
    }
    expect(h.requests).toHaveLength(26);
    expect(accepted.slice(1).map((at, index) => at - accepted[index]!)).toEqual(Array.from({ length: 25 }, (_, index) => 180_005 + (index % 2 === 0 ? 100 : 70)));
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "active", scheduledRunCount: 26, maxRuns: null });
  });

  it("continues one interval after a delayed actual start instead of skipping toward an old grid", async () => {
    const h = harness({ acceptDelayMs: 70 });
    await h.due(65_000);
    expect(h.book.listRuns().runs[0]?.startedAt).toBe("2026-11-04T20:04:05.070+08:00");
    h.finish();
    expect(h.book.nextWakeAt()?.toISOString()).toBe("2026-11-04T12:07:05.070Z");
    await h.due(); h.finish();
    expect(h.requests).toHaveLength(2);
    expect(h.book.nextWakeAt()?.toISOString()).toBe("2026-11-04T12:10:05.140Z");
  });

  it("uses an edited interval baseline while preserving automatic totals and the last actual-start record", async () => {
    const h = harness({ acceptDelayMs: 70 }); await h.due(); h.finish();
    const last = h.book.listJobs().jobs[0]!.lastScheduledStartAt;
    h.set("2026-11-04T12:04:00.000Z");
    const edited = h.book.updateJob(h.job.id, { ...definition({ rule: { kind: "every", everySeconds: 90 } }), expectedVersion: 1, idempotencyKey: key(2) }).job;
    expect(edited).toMatchObject({ scheduledRunCount: 1, lastScheduledStartAt: last, anchorAt: "2026-11-04T20:04:00.000+08:00", nextRunAt: "2026-11-04T20:05:30.000+08:00" });
  });

  it("coalesces slots missed by a long execution rather than immediately starting another on completion", async () => {
    const h = harness(); await h.due(); h.set("2026-11-04T12:07:00.000Z"); h.finish();
    expect(h.book.listJobs().jobs[0]?.nextRunAt).toBe("2026-11-04T20:09:00.000+08:00");
    await h.book.tick(); expect(h.requests).toHaveLength(1);
    await h.due(); expect(h.requests).toHaveLength(2);
  });

  it("does not rebase daily or Cron calendar clock times after an overdue run", async () => {
    for (const rule of [{ kind: "daily" as const, time: "11:00" }, { kind: "cron" as const, expression: "0 11 * * *" }]) {
      const h = harness({ initial: "2026-11-03T02:00:00.000Z", definition: { rule } });
      h.set("2026-11-04T02:59:59.900Z"); await h.book.tick();
      h.set("2026-11-04T03:00:06.000Z"); h.finish();
      expect(h.book.listJobs().jobs[0]?.nextRunAt).toBe("2026-11-05T11:00:00.000+08:00");
    }
  });

  it("protects the minimum interval even when loading an old too-near next slot", async () => {
    const h = harness(); await h.due(); h.finish(); const old = h.book.getState();
    old.jobs[0]!.nextRunAt = "2026-11-04T12:03:01.000Z"; h.reload(old);
    h.set("2026-11-04T12:03:01.000Z"); await h.book.tick(); expect(h.requests).toHaveLength(1);
    expect(h.book.listJobs().jobs[0]?.nextRunAt).toBe("2026-11-04T20:06:00.000+08:00");
  });

  it("does not consume a future one-time automatic run by testing it manually, and ends after the actual automatic run", async () => {
    const h = harness({ definition: { rule: { kind: "at", at: "2026-11-04T12:03:00.000Z" }, maxRuns: 4 } });
    await h.book.runNow(h.job.id, { expectedVersion: 1, idempotencyKey: key(2) }); h.finish();
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "active", scheduledRunCount: 0, nextRunAt: "2026-11-04T20:03:00.000+08:00" });
    await h.due(); h.finish(); expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "ended", endReason: "schedule", scheduledRunCount: 1 });
  });
});

describe("offset timestamps and existing desktop schedules", () => {
  it("restarts with a legacy UTC job and writes one local run without moving its deadline", async () => {
    const at = "2026-11-04T12:03:00.123Z";
    const h = harness({ definition: { rule: { kind: "at", at } } });
    const old = h.book.getState();
    Object.assign(old.jobs[0]!, {
      rule: { kind: "at", at }, nextRunAt: at, createdAt: "2026-11-04T12:00:00.000Z",
      updatedAt: "2026-11-04T12:00:00.000Z", anchorAt: "2026-11-04T12:00:00.000Z"
    });
    h.reload(old);
    expect(h.book.nextWakeAt()?.toISOString()).toBe(at);
    h.set("2026-11-04T12:03:00.122Z");
    await h.book.tick();
    expect(h.requests).toHaveLength(0);
    await h.due(3);
    h.set("2026-11-04T12:03:01.234Z");
    h.finish();
    h.reload();
    await h.book.tick();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({ timeZone: "Asia/Shanghai", scheduledAt: "2026-11-04T20:03:00.123+08:00" });
    expect(h.book.listJobs().jobs[0]).toMatchObject({ status: "ended", nextRunAt: null, rule: { kind: "at", at } });
    expect(h.book.listRuns().runs[0]).toMatchObject({
      scheduledAt: "2026-11-04T20:03:00.123+08:00", triggeredAt: "2026-11-04T20:03:00.126+08:00",
      startedAt: "2026-11-04T20:03:00.126+08:00", finishedAt: "2026-11-04T20:03:01.234+08:00"
    });
  });

  it("uses the offset on the scheduled date and recalculates a daily rule after an explicit zone change", () => {
    const h = harness({ initial: "2026-10-31T14:00:00.000Z", definition: {
      timeZone: "America/New_York", rule: { kind: "daily", time: "09:00" }
    } });
    expect(h.job).toMatchObject({
      createdAt: "2026-10-31T10:00:00.000-04:00", nextRunAt: "2026-11-01T09:00:00.000-05:00"
    });
    h.set("2026-10-31T14:10:00.000Z");
    const updated = h.book.updateJob(h.job.id, {
      ...definition({ timeZone: "Asia/Shanghai", rule: { kind: "daily", time: "09:00" } }),
      expectedVersion: 1, idempotencyKey: key(2)
    });
    expect(updated.job).toMatchObject({ timeZone: "Asia/Shanghai", anchorAt: "2026-10-31T22:10:00.000+08:00",
      nextRunAt: "2026-11-01T09:00:00.000+08:00" });
    h.reload();
    expect(h.book.listJobs().jobs[0]).toMatchObject({ timeZone: "Asia/Shanghai", nextRunAt: updated.job.nextRunAt });
  });

  it("orders mixed UTC and offset run history by instant when rebuilding missing counters", async () => {
    const h = harness();
    await h.due(); h.finish(); await h.due(); h.finish();
    const state = h.book.getState();
    delete state.jobs[0]!.lastScheduledStartAt;
    state.runs[0]!.startedAt = "2026-11-04T12:06:00.000Z";
    h.reload(state);
    expect(h.book.listJobs().jobs[0]!.lastScheduledStartAt).toBe("2026-11-04T12:06:00.000Z");
  });
});
