import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScheduledTaskListSchema, type ScheduledTask } from "@memmy/local-api-contracts";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { readWebuiSessionBinding, SessionManager } from "../../../src/core/session/manager.js";
import { CronService } from "../../../src/cron/service.js";
import { CronJob, CronSchedule } from "../../../src/cron/types.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";

describe("scheduled task management", () => {
  let root: string;
  let cron: CronService;
  let channel: WebSocketChannel;
  let sessions: SessionManager;
  let token: string;
  const endpoint = "/api/webui/scheduled-tasks";
  const create = { action: "create", name: "Morning", message: "Summarize", language: "en-US",
    schedule: { kind: "every", everyMs: 60_000 } };
  const target = ({ id, updatedAtMs }: ScheduledTask) => ({ id, updatedAtMs });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-tasks-"));
    vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
    sessions = new SessionManager(path.join(root, "sessions"));
    cron = new CronService(path.join(root, "cron"));
    await cron.start();
    channel = new WebSocketChannel({}, new MessageBus(), {
      sessionManager: sessions, standaloneTaskRoot: path.join(root, "tasks"), workspacePath: root,
    });
    channel.setSessionDeletionServices({ cronService: cron, sessionDagQueue: null });
    token = JSON.parse(String(channel.handleBootstrap({ remoteAddress: ["127.0.0.1"] }, {}).body)).token;
  });

  afterEach(() => {
    cron.stop();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function request(input?: unknown, status = 200) {
    const response = await channel.dispatchHttp({}, {
      path: endpoint, method: input ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(input),
    });
    expect(response?.status, String(response?.body)).toBe(status);
    return status === 200 ? ScheduledTaskListSchema.parse(JSON.parse(String(response?.body))).jobs : [];
  }

  it("persists the full lifecycle and binds a real delivery session without running the prompt on creation", async () => {
    expect((await channel.dispatchHttp({}, { path: endpoint }))?.status).toBe(401);
    const [job] = await request(create);
    const saved = cron.getJob(job.id)!;
    expect(saved.payload.sessionKey).toBe(`websocket:${saved.payload.to}`);
    expect(saved.payload.deliver).toBe(true);
    const session = sessions.get(saved.payload.sessionKey!)!;
    expect(fs.existsSync(readWebuiSessionBinding(session).cwd)).toBe(true);
    expect(session.messages).toHaveLength(0);
    const [edited] = await request({ ...target(job), action: "update", name: "Edited", message: "New" });
    expect(edited.nextRunAtMs).toBe(job.nextRunAtMs);
    const [paused] = await request({ ...target(edited), action: "setEnabled", enabled: false });
    expect(paused.nextRunAtMs).toBeNull();
    const [changed] = await request({ ...target(paused), action: "update", name: "Edited", message: "New",
      schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Shanghai" } });
    expect(changed.enabled).toBe(false);
    const [resumed] = await request({ ...target(changed), action: "setEnabled", enabled: true });
    expect(resumed.nextRunAtMs).toBeGreaterThan(Date.now());
    expect(new CronService(cron.storePath).getJob(job.id)?.payload.sessionKey).toBe(session.key);
    expect(await request({ ...target(resumed), action: "delete" })).toEqual([]);
    expect(await request()).toEqual([]);
  });

  it("runs a one-time task once at its edited deadline and keeps the delivery session", async () => {
    vi.useFakeTimers();
    const onJob = vi.fn();
    cron.onJob = onJob;
    const [job] = await request({ ...create, schedule: { kind: "at", atMs: Date.now() + 2000 } });
    const sessionKey = cron.getJob(job.id)!.payload.sessionKey!;
    await request({ ...target(job), action: "update", name: "Later", message: "edited",
      schedule: { kind: "at", atMs: Date.now() + 5000 } });
    await vi.advanceTimersByTimeAsync(3000);
    expect(onJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(onJob).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Later" }));
    expect(await request()).toEqual([]);
    expect(sessions.get(sessionKey)).not.toBeNull();
  });

  it("lists protected jobs but rejects modifications, invalid schedules and stale writes", async () => {
    cron.registerSystemJob(new CronJob({ id: "dream", system: true, schedule: { kind: "every", everyMs: 60000 } }));
    const [system] = await request();
    expect(system.system).toBe(true);
    await request({ ...target(system), action: "setEnabled", enabled: false }, 403);
    await request({ ...target(system), action: "delete" }, 403);
    for (const schedule of [{ kind: "at", atMs: 1 }, { kind: "cron", expr: "70 25 * * *", tz: null },
      { kind: "cron", expr: "0 9 * * *", tz: "Unknown/Zone" }]) {
      await request({ ...create, schedule }, 422);
    }
    expect(fs.existsSync(path.join(root, "tasks"))).toBe(false);
    const job = cron.addJob({ name: "IM", message: "test", channel: "telegram", to: "room",
      schedule: new CronSchedule({ kind: "every", everyMs: 60000 }) });
    await request({ id: job.id, updatedAtMs: 0, action: "delete" }, 409);
    await request({ id: job.id, updatedAtMs: job.updatedAtMs, action: "update", name: "IM", message: "edited" });
    expect(cron.getJob(job.id)?.payload).toMatchObject({ channel: "telegram", to: "room", message: "edited" });
  });
});
