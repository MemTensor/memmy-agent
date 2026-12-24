import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScheduledTaskListSchema, type EnterpriseScheduleJob, type EnterpriseScheduleDefinition } from "@memmy/local-api-contracts";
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
  const target = ({ id, version }: EnterpriseScheduleJob) => ({ id, expectedVersion: version });
  const save = (job: EnterpriseScheduleJob | null, patch: Partial<EnterpriseScheduleDefinition> = {}) => ({
    action: "save", target: job && target(job), language: "en-US", idempotencyKey: crypto.randomUUID(),
    definition: {
      name: "Morning", prompt: "Summarize", projectId: null, engineId: "memmy", instanceId: "memmy",
      modelMode: "auto", modelPresetId: null, model: null, attachments: [],
      activeFrom: null, activeUntil: null, timeZone: "Asia/Shanghai", rule: { kind: "every", everySeconds: 60 },
      delivery: { enabled: false, channel: null, recipientLabel: null }, ...patch,
    },
  });
  const batch = (action: string, ...jobs: EnterpriseScheduleJob[]) => ({
    action: "batch", input: { action, jobs: jobs.map(target), idempotencyKey: crypto.randomUUID() },
  });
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

  async function snapshot(input?: unknown, status = 200) {
    const response = await channel.dispatchHttp({}, {
      path: endpoint, method: input ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(input),
    });
    expect(response?.status, String(response?.body)).toBe(status);
    return status === 200 ? ScheduledTaskListSchema.parse(JSON.parse(String(response?.body))) : { jobs: [], runs: [] };
  }

  async function request(input?: unknown, status = 200) {
    return (await snapshot(input, status)).jobs;
  }

  it("persists the full lifecycle and binds a real delivery session without running the prompt on creation", async () => {
    expect((await channel.dispatchHttp({}, { path: endpoint }))?.status).toBe(401);
    const create = save(null);
    const [job] = await request(create);
    expect(await request(create)).toEqual([job]);
    const saved = cron.getJob(job.id)!;
    expect(saved.payload.sessionKey).toBe(`websocket:${saved.payload.to}`);
    expect(saved.payload.deliver).toBe(true);
    const session = sessions.get(saved.payload.sessionKey!)!;
    expect(fs.existsSync(readWebuiSessionBinding(session).cwd)).toBe(true);
    expect(session.messages).toHaveLength(0);
    const [edited] = await request(save(job, { name: "Edited", prompt: "New" }));
    expect(edited.nextRunAt).toBe(job.nextRunAt);
    const [paused] = await request(batch("pause", edited));
    expect(paused.nextRunAt).toBeNull();
    const [changed] = await request(save(paused, { rule: { kind: "cron", expression: "0 9 * * 1-5" } }));
    expect(changed.status).toBe("paused");
    const [resumed] = await request(batch("resume", changed));
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(Date.now());
    expect(new CronService(cron.storePath).getJob(job.id)?.payload.sessionKey).toBe(session.key);
    expect(await request(batch("delete", resumed))).toEqual([]);
    expect(await request()).toEqual([]);
  });

  it("keeps one-time tasks and their results after the edited deadline and a restart", async () => {
    vi.useFakeTimers();
    cron.onJob = vi.fn(async () => "done");
    const at = (delay: number) => ({ kind: "at" as const, at: new Date(Date.now() + delay).toISOString() });
    const [job] = await request(save(null, { rule: at(2000) }));
    const sessionKey = cron.getJob(job.id)!.payload.sessionKey!;
    await request(save(job, { name: "Later", rule: at(5000) }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(cron.onJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    await cron.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(cron.onJob).toHaveBeenCalledTimes(1);
    const { jobs, runs } = await snapshot();
    expect(jobs[0]).toMatchObject({ name: "Later", status: "ended", nextRunAt: null });
    expect(runs).toMatchObject([{ trigger: "scheduled", status: "completed", summary: "done", ordinal: 1 }]);
    expect(sessions.get(sessionKey)).not.toBeNull();
  });

  it("does not consume the automatic limit on manual runs", async () => {
    vi.useFakeTimers();
    cron.onJob = async () => "result";
    const [job] = await request(save(null, { maxRuns: 1 }));
    await request({ action: "run", target: target(job) });
    await vi.advanceTimersByTimeAsync(1000);
    const trial = await snapshot();
    expect(trial.jobs[0]).toMatchObject({ nextRunAt: job.nextRunAt, scheduledRunCount: 0 });
    expect(trial.runs[0]).toMatchObject({ trigger: "manual", status: "completed" });
    await vi.advanceTimersByTimeAsync(120000);
    const result = await snapshot();
    expect(result.jobs[0]).toMatchObject({ endReason: "limit", status: "ended", scheduledRunCount: 1 });
    expect(result.runs).toHaveLength(2);
  });

  it("rejects a stale batch atomically and cancels a running job only when ended", async () => {
    const [first] = await request(save(null));
    const second = (await request(save(null, { name: "second" }))).find(job => job.id !== first.id)!;
    await request(batch("pause", first, { ...second, version: 1 }), 409);
    expect((await request()).every(job => job.status === "active")).toBe(true);
    cron.onJob = (_, signal) => new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve()));
    await request({ action: "run", target: target(first) });
    const paused = await request(batch("pause", first, second));
    expect(cron.activeRun(first.id)).toBeDefined();
    await request(batch("end", ...paused));
    expect((await snapshot()).runs[0].status).toBe("cancelled");
  });

  it("still lists legacy invalid expressions so they can be corrected without hiding other tasks", async () => {
    cron.addJob({ name: "legacy", message: "old", schedule: new CronSchedule({ kind: "cron", expr: "invalid" }) });
    const jobs = await request(save(null));
    expect(jobs).toHaveLength(2);
    const broken = jobs.find(job => job.name === "legacy")!;
    const fixed = await request(save(broken, { name: "repaired" }));
    expect(fixed.find(job => job.id === broken.id)?.nextRunAt).not.toBeNull();
  });

  it("lists protected jobs but rejects modifications and invalid schedules, keeping legacy routes", async () => {
    cron.registerSystemJob(new CronJob({ id: "dream", system: true, schedule: { kind: "every", everyMs: 60000 } }));
    const [system] = await request();
    expect(system.system).toBe(true);
    await request(batch("pause", system), 403);
    await request(batch("delete", system), 403);
    await request(save(null, { rule: { kind: "at", at: new Date(1).toISOString() } }), 422);
    await request(save(null, { rule: { kind: "cron", expression: "70 25 * * *" } }), 400);
    await request(save(null, { timeZone: "Unknown/Zone" }), 400);
    expect(fs.existsSync(path.join(root, "tasks"))).toBe(false);
    const job = cron.addJob({ name: "IM", message: "test", channel: "telegram", to: "room",
      schedule: new CronSchedule({ kind: "every", everyMs: 60000 }) });
    const legacy = (await request()).find(entry => entry.id === job.id)!;
    await request(save(legacy, { prompt: "edited" }));
    expect(cron.getJob(job.id)?.payload).toMatchObject({ channel: "telegram", to: "room", message: "edited" });
  });
});
