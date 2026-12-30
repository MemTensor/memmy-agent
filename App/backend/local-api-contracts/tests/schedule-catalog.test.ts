import { describe, expect, it } from "vitest";
import { ScheduleCatalog, ScheduleCatalogError, nextScheduleRunAt, type ScheduleExecutor } from "../src/schedules/schedule-catalog.js";
import type { EnterpriseScheduleCreateInput } from "../src/schedules/schedules.js";

const key = "11111111-1111-4111-8111-111111111111";
const otherKey = "22222222-2222-4222-8222-222222222222";

function definition(overrides: Partial<EnterpriseScheduleCreateInput> = {}): EnterpriseScheduleCreateInput {
  return {
    name: "Daily brief",
    prompt: "Summarize sales.",
    projectId: null,
    attachments: [],
    instanceId: "sales",
    engineId: "openclaw",
    modelMode: "auto",
    modelPresetId: null,
    model: null,
    rule: { kind: "daily", time: "18:30" },
    timeZone: "Asia/Shanghai",
    activeFrom: null,
    activeUntil: null,
    delivery: { enabled: false, channel: null, recipientLabel: null },
    idempotencyKey: key,
    ...overrides
  };
}

function catalog(options: { now?: string; executor?: ScheduleExecutor | null; ids?: string[] } = {}) {
  const ids = [...(options.ids ?? ["job-1", "run-1", "run-2", "run-3"])];
  return new ScheduleCatalog({
    now: () => new Date(options.now ?? "2026-09-09T02:00:00.000Z"),
    createId: () => ids.shift() ?? "extra",
    executor: options.executor
  });
}

describe("schedule clock", () => {
  it("places daily, weekly, monthly, once and interval runs in the job time zone", () => {
    const after = new Date("2026-09-09T02:00:00.000Z");
    expect(nextScheduleRunAt({ rule: { kind: "daily", time: "18:30" }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, after, anchor: after })).toBe("2026-09-09T18:30:00.000+08:00");
    expect(nextScheduleRunAt({ rule: { kind: "daily", time: "18:30" }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, after: new Date("2026-09-09T11:00:00.000Z"), anchor: after })).toBe("2026-09-10T18:30:00.000+08:00");
    expect(nextScheduleRunAt({ rule: { kind: "weekly", time: "09:00", weekdays: [1] }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, after, anchor: after })).toBe("2026-09-14T09:00:00.000+08:00");
    expect(nextScheduleRunAt({ rule: { kind: "monthly", time: "09:30", day: 31 }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, after: new Date("2026-01-31T02:00:00.000Z"), anchor: after })).toBe("2026-03-31T09:30:00.000+08:00");
    expect(nextScheduleRunAt({ rule: { kind: "once", date: "2026-09-10", time: "09:15" }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, after, anchor: after })).toBe("2026-09-10T09:15:00.000+08:00");
    expect(nextScheduleRunAt({ rule: { kind: "interval", everyHours: 2, weekdays: [1, 2, 3, 4, 5, 6, 7] }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, after: new Date("2026-09-09T00:30:00.000Z"), anchor: new Date("2026-09-09T00:00:00.000Z") })).toBe("2026-09-09T10:00:00.000+08:00");
    expect(nextScheduleRunAt({ rule: { kind: "daily", time: "18:30" }, timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: "2026-09-09", after: new Date("2026-09-09T11:00:00.000Z"), anchor: after })).toBeNull();
  });
});

describe("ScheduleCatalog", () => {
  it("creates, edits, pauses and deletes without a cloud schedule service", () => {
    const book = catalog();
    const created = book.createJob(definition());
    expect(created.job).toMatchObject({ id: "job-1", status: "active", source: { kind: "desktop" }, nextRunAt: "2026-09-09T18:30:00.000+08:00" });
    expect(created.job).not.toHaveProperty("permissionTier");
    expect(book.createJob(definition()).job.id).toBe("job-1");

    const updated = book.updateJob("job-1", { ...definition({ idempotencyKey: otherKey, name: "Evening brief" }), expectedVersion: 1 });
    expect(updated.job).toMatchObject({ name: "Evening brief", version: 2 });
    expect(() => book.updateJob("job-1", { ...definition({ idempotencyKey: "33333333-3333-4333-8333-333333333333" }), expectedVersion: 1 })).toThrow(ScheduleCatalogError);

    book.batch({ action: "pause", jobs: [{ id: "job-1", expectedVersion: 2 }], idempotencyKey: "44444444-4444-4444-8444-444444444444" });
    expect(book.listJobs().jobs[0]?.status).toBe("paused");
    book.batch({ action: "resume", jobs: [{ id: "job-1", expectedVersion: 3 }], idempotencyKey: "55555555-5555-4555-8555-555555555555" });
    const removed = book.batch({ action: "delete", jobs: [{ id: "job-1", expectedVersion: 4 }], idempotencyKey: "66666666-6666-4666-8666-666666666666" });
    expect(removed.affectedIds).toEqual(["job-1"]);
    expect(book.listJobs().jobs).toEqual([]);
  });

  it("runs through the engine executor and keeps a disconnected channel from failing the task", async () => {
    const starts: Array<{ permissionTier: string; prompt: string }> = [];
    const executor: ScheduleExecutor = {
      async start(request) {
        starts.push({ permissionTier: request.permissionTier, prompt: request.prompt });
        return { sessionId: "sess-1", turnId: "turn-1", sessionKey: "websocket:host:local:local-1" };
      }
    };
    const book = catalog({ executor, ids: ["job-1", "run-1", "run-2"] });
    book.reportContext({ permissionTier: "full_access", imTargets: [] });
    book.createJob(definition({ delivery: { enabled: true, channel: "feishu", recipientLabel: "Feishu" } }));
    const started = await book.runNow("job-1", { expectedVersion: 1, idempotencyKey: otherKey });
    expect(starts).toEqual([{ permissionTier: "full_access", prompt: "Summarize sales." }]);
    expect(started.run).toMatchObject({ status: "running", deliveryStatus: "channel_unavailable", sessionKey: "websocket:host:local:local-1", engineRunId: "turn-1" });
    expect(started.job.status).toBe("running");

    expect(book.observeTurn({
      sessionId: "sess-1", turnId: "turn-1", phase: "stop", summary: "Done",
      artifacts: [
        { id: "/workspace/brief.md", name: "brief.md", kind: "file", url: "/workspace/brief.md" },
        { id: "/workspace/brief.md", name: "copy.md", kind: "file", url: "/workspace/brief.md" },
        { id: "", name: "bad.md", kind: "file", url: "/workspace/bad.md" }
      ]
    })).toBe(true);
    expect(book.listRuns().runs[0]).toMatchObject({
      status: "completed", summary: "Done", deliveryStatus: "channel_unavailable",
      artifacts: [{ id: "/workspace/brief.md", name: "brief.md", kind: "file", url: "/workspace/brief.md" }]
    });
    expect(book.listJobs().jobs[0]?.status).toBe("active");
  });

  it("records engine failure without a 501 and catches up one missed slot", async () => {
    const book = catalog({ executor: null, now: "2026-09-09T11:00:00.000Z", ids: ["job-1", "run-1"] });
    book.createJob(definition());
    expect(book.listJobs().jobs[0]?.nextRunAt).toBe("2026-09-10T18:30:00.000+08:00");
    const failed = await book.runNow("job-1", { expectedVersion: 1, idempotencyKey: otherKey });
    expect(failed.run).toMatchObject({ status: "failed", errorCode: "engine_unavailable" });
    expect(failed.job.status).toBe("active");

    let clock = "2026-09-09T00:00:00.000Z";
    const due = new ScheduleCatalog({
      now: () => new Date(clock),
      createId: () => "due-1",
      executor: { async start() { return { sessionId: "sess", turnId: "turn", sessionKey: "websocket:host:local:s" }; } }
    });
    due.createJob(definition({ rule: { kind: "daily", time: "09:00" } }));
    expect(due.listJobs().jobs[0]?.nextRunAt).toBe("2026-09-09T09:00:00.000+08:00");
    clock = "2026-09-09T02:00:00.000Z";
    await due.tick();
    expect(due.listRuns().runs).toHaveLength(1);
    expect(due.listJobs().jobs[0]).toMatchObject({ status: "running", nextRunAt: "2026-09-10T09:00:00.000+08:00" });
    await due.tick();
    expect(due.listRuns().runs.filter((run) => run.status === "skipped")).toHaveLength(0);
  });

  it("marks delivery pending only when the selected channel is connected", async () => {
    const book = catalog({
      executor: { async start() { return { sessionId: "sess", turnId: "turn", sessionKey: "websocket:host:local:s" }; } },
      ids: ["job-1", "run-1"]
    });
    book.reportContext({ permissionTier: "default", imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }] });
    expect(book.listJobs().capabilities).toMatchObject({ imBound: true, imChannel: "feishu" });
    book.createJob(definition({ delivery: { enabled: true, channel: "feishu", recipientLabel: "Feishu" } }));
    const started = await book.runNow("job-1", { expectedVersion: 1, idempotencyKey: otherKey });
    expect(started.run.deliveryStatus).toBe("pending");
    book.observeTurn({ sessionId: "sess", turnId: "turn", phase: "stop", summary: "Brief" });
    expect(book.listRuns().runs[0]).toMatchObject({ status: "completed", deliveryStatus: "pending", summary: "Brief" });
    expect(book.takeDeliveries()).toEqual([{ runId: "run-1", scheduleId: "job-1", scheduleName: expect.any(String), channel: "feishu", summary: "Brief" }]);
    expect(book.takeDeliveries()).toEqual([]);
    book.settleDelivery("run-1", null);
    expect(book.listRuns().runs[0]).toMatchObject({ status: "completed", deliveryStatus: "delivered", deliveryError: null });
    book.settleDelivery("run-1", "late failure");
    expect(book.listRuns().runs[0]?.deliveryStatus).toBe("delivered");
  });

  it("queues no push for failed runs or channels that were disconnected at start", async () => {
    const book = catalog({
      executor: { async start() { return { sessionId: "sess", turnId: "turn", sessionKey: "websocket:host:local:s" }; } },
      ids: ["job-1", "run-1"]
    });
    book.reportContext({ permissionTier: "default", imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }] });
    book.createJob(definition({ delivery: { enabled: true, channel: "feishu", recipientLabel: "Feishu" } }));
    await book.runNow("job-1", { expectedVersion: 1, idempotencyKey: otherKey });
    book.observeTurn({
      sessionId: "sess", turnId: "turn", phase: "error", summary: "boom",
      artifacts: [{ id: "/workspace/brief.md", name: "brief.md", kind: "file", url: "/workspace/brief.md" }]
    });
    expect(book.takeDeliveries()).toEqual([]);
    expect(book.listRuns().runs[0]).toMatchObject({ status: "failed", deliveryStatus: "not_requested", artifacts: [] });
  });
});
