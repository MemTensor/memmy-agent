import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LocalScheduleController } from "../../src/cron/local-schedules.js";

it("reconciles a persisted turn when ready and delivers only a newly observed result", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "schedule-restore-"));
  const owner = "alice";
  const link = { sessionId: "chat", sessionKey: "websocket:chat", turnId: "turn" };
  const deliver = vi.fn(async () => {});
  const onCompleted = vi.fn(() => true);
  let ready = true;
  const create = () => new LocalScheduleController(root, {
    executor: { start: async () => link }, isReady: () => ready, deliver, onCompleted,
    refresh: async () => [{ channel: "telegram", recipientLabel: "Telegram" }],
    recover: () => ({ ...link, phase: "stop", summary: "restored" }),
  });
  let controller = create();
  try {
    await controller.bind(owner);
    const { job } = await controller.createJob(owner, {
      name: "Morning", prompt: "Summarize", projectId: null, engineId: "memmy", instanceId: "memmy",
      modelMode: "auto", modelPresetId: null, model: null, attachments: [], idempotencyKey: crypto.randomUUID(),
      activeFrom: null, activeUntil: null, timeZone: "Asia/Shanghai", rule: { kind: "every", everySeconds: 60 },
      delivery: { enabled: true, channel: "telegram", recipientLabel: "Telegram" },
    });
    await controller.runNow(owner, job.id, { expectedVersion: job.version, idempotencyKey: crypto.randomUUID() });
    controller.dispose();
    ready = false;
    controller = create();
    await controller.bind(owner);
    expect(deliver).not.toHaveBeenCalled();
    ready = true;
    await controller.wake();
    expect(onCompleted).toHaveBeenCalledWith(owner, expect.objectContaining({ replayed: true, summary: "restored" }));
    expect(deliver).toHaveBeenCalledTimes(1);
    controller.dispose();
    controller = create();
    await controller.bind(owner);
    expect((await controller.listRuns(owner)).runs[0]).toMatchObject({ status: "completed", deliveryStatus: "delivered" });
    expect(deliver).toHaveBeenCalledTimes(1);
  } finally {
    controller.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
