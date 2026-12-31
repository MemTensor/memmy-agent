import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLocalTimestamp, formatMessageTimestamp, getSystemTimeZone, ScheduledTaskListSchema, type EnterpriseScheduleJob, type EnterpriseScheduleDefinition } from "@memmy/local-api-contracts";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { AgentRunResult } from "../../../src/core/agent-runtime/runner.js";
import { Config } from "../../../src/config/schema.js";
import { CronTool } from "../../../src/core/agent-runtime/tools/cron.js";
import { RequestContext } from "../../../src/core/agent-runtime/tools/context.js";
import { MessageBus, OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { readWebuiSessionBinding, SessionManager } from "../../../src/core/session/manager.js";
import { CronService } from "../../../src/cron/service.js";
import { CronJob, CronRunRecord, CronSchedule } from "../../../src/cron/types.js";
import { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { BaseChannel } from "../../../src/integrations/channels/runtime/base-channel.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";

describe("scheduled task management", () => {
  let bus: MessageBus;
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
    bus = new MessageBus();
    channel = new WebSocketChannel({}, bus, {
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
    return status === 200 ? ScheduledTaskListSchema.parse(JSON.parse(String(response?.body))) : { jobs: [], runs: [], cancellationFailures: undefined };
  }

  async function request(input?: unknown, status = 200) {
    return (await snapshot(input, status)).jobs;
  }

  async function complete(content = "done") {
    const msg = await bus.consumeInbound();
    const turnId = msg.metadata.turn_id;
    const chatId = msg.chatId;
    await channel.send(new OutboundMessage({ channel: "websocket", chatId, content: "",
      metadata: { webuiMessageAccepted: true, clientRequestId: msg.metadata.client_request_id } }));
    await channel.sendRunStatus(chatId, "running", { startedAt: Date.now(), turnId });
    await channel.send(new OutboundMessage({ channel: "websocket", chatId, content, metadata: { turnId } }));
    await channel.sendTurnEnd(chatId, { turnId });
    return msg;
  }

  it("persists the full lifecycle without creating a chat before execution", async () => {
    expect((await channel.dispatchHttp({}, { path: endpoint }))?.status).toBe(401);
    const create = save(null);
    const [job] = await request(create);
    expect(await request(create)).toEqual([job]);
    expect(fs.existsSync(path.join(root, "tasks"))).toBe(false);
    expect(cron.getJob(job.id)).toBeNull();
    const [edited] = await request(save(job, { name: "Edited", prompt: "New" }));
    expect(edited.nextRunAt).toBe(job.nextRunAt);
    const [paused] = await request(batch("pause", edited));
    expect(paused.nextRunAt).toBeNull();
    const [changed] = await request(save(paused, { rule: { kind: "cron", expression: "0 9 * * 1-5" } }));
    expect(changed.status).toBe("paused");
    const [resumed] = await request(batch("resume", changed));
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(Date.now());
    cron.stop();
    await cron.start();
    expect(await request()).toEqual([resumed]);
    expect(await request(batch("delete", resumed))).toEqual([]);
    expect(await request()).toEqual([]);
  });

  it("keeps one-time tasks and their results after the edited deadline and a restart", async () => {
    vi.useFakeTimers();
    cron.onJob = vi.fn(async () => "done");
    const at = (delay: number) => ({ kind: "at" as const, at: new Date(Date.now() + delay).toISOString() });
    const [job] = await request(save(null, { rule: at(2000) }));

    await request(save(job, { name: "Later", rule: at(5000) }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(cron.onJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    const msg = await complete();
    expect(msg.content).toContain("本次为自动执行第 1 次");
    expect(fs.existsSync(readWebuiSessionBinding(sessions.get(msg.sessionKey)!).cwd)).toBe(true);
    await snapshot();
    cron.stop();
    await cron.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(cron.onJob).not.toHaveBeenCalled();
    const { jobs, runs } = await snapshot();
    expect(jobs[0]).toMatchObject({ name: "Later", status: "ended", nextRunAt: null });
    expect(runs).toMatchObject([{ trigger: "scheduled", status: "completed", summary: "done", ordinal: 1 }]);
    expect(sessions.get(msg.sessionKey)).not.toBeNull();
  });

  it.each([getSystemTimeZone(), "Pacific/Honolulu"])("uses the form zone %s for the job, automatic prompt and run", async (timeZone) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T03:57:58.000Z"));
    const config = path.join(root, "config.yaml");
    fs.writeFileSync(config, JSON.stringify({ agents: { defaults: { timezone: "Europe/Berlin" } } }));
    vi.stubEnv("MEMMY_CONFIG", config);
    const at = "2026-12-29T03:58:00.000Z";
    const expected = formatMessageTimestamp(new Date(at), timeZone);
    const localAt = formatLocalTimestamp(new Date(at), timeZone);
    const [saved] = await request(save(null, { rule: { kind: "at", at }, timeZone }));
    expect(saved).toMatchObject({ timeZone, rule: { kind: "at", at: localAt }, nextRunAt: localAt });
    await vi.advanceTimersByTimeAsync(3000);
    const msg = await complete();
    expect(msg.content).toContain(`原计划时间：${expected}\n`);
    expect((await snapshot()).runs[0].scheduledAt).toBe(localAt);
  });

  it("accepts a manual zone change and keeps it on a subsequent chat edit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T00:00:00Z"));
    await channel.startSchedules();
    const rule = { kind: "daily", time: "09:00" } as const;
    const [first] = await request(save(null, { rule, timeZone: "Asia/Shanghai" }));
    expect(first.nextRunAt).toBe("2026-12-29T09:00:00.000+08:00");
    await request(save(first, { rule, timeZone: "America/New_York" }));
    const [edited] = await request();
    expect(edited).toMatchObject({ timeZone: "America/New_York", nextRunAt: "2026-12-29T09:00:00.000-05:00" });

    const tool = new CronTool(cron, "Asia/Shanghai");
    const chatId = crypto.randomUUID(), turnId = crypto.randomUUID();
    const sessionKey = `websocket:${chatId}`;
    sessions.save(sessions.getOrCreate(sessionKey));
    tool.setContext(new RequestContext({ sessionKey, chatId, channel: "websocket", metadata: { turn_id: turnId } }));
    await channel.sendRunStatus(chatId, "running", { startedAt: Date.now(), turnId });
    await tool.execute({ action: "update", job_id: edited.id, name: "Renamed", tz: "Asia/Tokyo",
      schedule_expression: JSON.stringify({ rule, timeZone: "Europe/Berlin" }) });
    expect((await request())[0]).toMatchObject({ name: "Renamed", timeZone: "America/New_York", nextRunAt: edited.nextRunAt });
    await channel.sendRunStatus(chatId, "idle", { turnId });
  });

  it("does not consume the automatic limit on manual runs", async () => {
    vi.useFakeTimers();
    cron.onJob = async () => "result";
    const [job] = await request(save(null, { maxRuns: 1 }));
    await request({ action: "run", target: target(job) });
    expect((await complete()).content).toBe("Summarize");
    await vi.advanceTimersByTimeAsync(1000);
    const trial = await snapshot();
    expect(trial.jobs[0]).toMatchObject({ nextRunAt: job.nextRunAt, scheduledRunCount: 0 });
    expect(trial.runs[0]).toMatchObject({ trigger: "manual", status: "completed" });
    await vi.advanceTimersByTimeAsync(120000);
    await complete();
    const result = await snapshot();
    expect(result.jobs[0]).toMatchObject({ endReason: "limit", status: "ended", scheduledRunCount: 1 });
    expect(result.runs).toHaveLength(2);
  });

  it("rejects a stale batch atomically and cancels a running job only when ended", async () => {
    const [first] = await request(save(null));
    const second = (await request(save(null, { name: "second" }))).find(job => job.id !== first.id)!;
    await request(batch("pause", first, { ...second, version: 99 }), 409);
    expect((await request()).every(job => job.status === "active")).toBe(true);
    channel.stopCurrentTurn = vi.fn(async () => 0);
    await request({ action: "run", target: target(first) });
    const paused = await request(batch("pause", first, second));
    expect(paused.find(item => item.id === first.id)?.runningCount).toBe(1);
    const result = await snapshot(batch("end", ...paused));
    expect(result).toMatchObject({ affectedIds: paused.map(job => job.id), retainedRunIds: [result.runs[0].id], cancellationFailures: [{ scheduleId: first.id }] });
    expect(result.runs[0].status).toBe("running");
    await complete();
    expect((await snapshot()).runs[0].status).toBe("completed");
  });

  it("binds the receipt to the final answer and persists only the owning GUI acknowledgement", async () => {
    let owner = "alice";
    channel.setSessionDeletionServices({ cronService: cron, sessionDagQueue: null, scheduleOwner: () => owner });
    const [job] = await request(save(null));
    await request({ action: "run", target: target(job) });
    const msg = await complete("result");
    const deliveryId = msg.metadata.scheduleRunId;
    const receipt = () => sessions.get(msg.sessionKey)!.metadata.cronDelivery;
    await vi.waitFor(() => expect(receipt()).toMatchObject({ deliveryId, turnId: msg.metadata.turn_id, cronJobId: job.id }));
    const thread = channel.handleWebuiThreadGet({ headers: { authorization: `Bearer ${token}` } }, encodeURIComponent(msg.sessionKey));
    expect(JSON.parse(String(thread.body)).messages.at(-1)).toMatchObject({
      content: "result", metadata: { deliveryId, proactiveDelivery: "cron", replayed: true },
    });
    const gui = { send: vi.fn(), remoteAddress: ["127.0.0.1"] };
    channel.attachConnection(gui, "other");
    const ack = () => channel.dispatchEnvelope(gui, "other", { type: "cron_delivery_ack", delivery_id: deliveryId });
    owner = "bob";
    await ack();
    expect(receipt().acknowledgedAtMs).toBeUndefined();
    owner = "alice";
    await ack();
    expect(receipt().acknowledgedAtMs).toEqual(expect.any(Number));
  });

  it("keeps the real result when a run completes while end is waiting for cancellation", async () => {
    const [job] = await request(save(null));
    const [running] = await request({ action: "run", target: target(job) });
    channel.stopCurrentTurn = async () => { await complete("finished first"); return 0; };
    const result = await snapshot(batch("end", running));
    expect(result.cancellationFailures ?? []).toEqual([]);
    expect(result.runs[0]).toMatchObject({ status: "completed", summary: "finished first" });
  });

  it("still lists legacy invalid expressions so they can be corrected without hiding other tasks", async () => {
    const old = cron.addJob({ name: "legacy", message: "old", schedule: new CronSchedule({ kind: "cron", expr: "invalid" }) });
    old.state.runHistory.push(new CronRunRecord({ status: "error", error: "previous failure" }));
    cron.saveStore();
    const jobs = await request(save(null));
    expect(jobs).toHaveLength(2);
    const broken = jobs.find(job => job.name === "legacy")!;
    await request(save({ ...broken, version: 1 }), 409);
    expect(cron.getJob(old.id)).not.toBeNull();
    const repair = save(broken, { name: "repaired" });
    const fixed = await request(repair);
    expect(fixed.find(job => job.id === old.id)).toMatchObject({ name: "repaired", nextRunAt: expect.any(String) });
    const retried = await snapshot(repair);
    expect(retried.jobs).toHaveLength(2);
    expect(retried.runs).toMatchObject([{ scheduleId: old.id, errorMessage: "previous failure" }]);
    expect(cron.getJob(old.id)).toBeNull();
  });

  it("lists protected jobs but rejects modifications and invalid schedules, keeping legacy routes", async () => {
    cron.registerSystemJob(new CronJob({ id: "dream", system: true, schedule: { kind: "every", everyMs: 60000 } }));
    const [system] = await request();
    expect(system.system).toBe(true);
    await request(batch("pause", system), 403);
    await request(batch("delete", system), 403);
    expect((await request(save(null, { rule: { kind: "at", at: new Date(1).toISOString() } })))[0].endReason).toBe("schedule");
    await request(save(null, { rule: { kind: "cron", expression: "70 25 * * *" } }), 400);
    await request(save(null, { timeZone: "Unknown/Zone" }), 400);
    expect(fs.existsSync(path.join(root, "tasks"))).toBe(false);
    const job = cron.addJob({ name: "IM", message: "test", channel: "telegram", to: "room",
      schedule: new CronSchedule({ kind: "every", everyMs: 60000 }) });
    const legacy = (await request()).find(entry => entry.id === job.id)!;
    await request(save(legacy, { prompt: "edited" }));
    expect(cron.getJob(job.id)).toBeNull();
    expect((await request()).find(row => row.id === job.id)).toMatchObject({ prompt: "edited", delivery: { enabled: false }, source: { channel: "telegram" } });
  });

  it("keeps all trials and their independent real turns, deduplicating retries", async () => {
    const create = save(null);
    const [job] = await request(create);
    await request({ ...create, definition: { ...create.definition, prompt: "changed" } }, 409);
    for (let i = 0; i < 25; i++) {
      const input = { action: "run", target: target(job), idempotencyKey: crypto.randomUUID() };
      await request(input);
      await request(input);
      expect(bus.inboundSize).toBe(1);
      const message = await complete("summary " + i);
      expect(message.turnSource).toBeNull();
      expect(message.metadata.turn_source).toBeUndefined();
    }
    const { runs } = await snapshot();
    expect(runs).toHaveLength(25);
    expect(new Set(runs.map(row => row.sessionKey)).size).toBe(25);
    expect(new Set(runs.map(row => row.engineRunId)).size).toBe(25);
    expect(runs[0].summary).toBe("summary 24");
    sessions.deleteSession(runs[0].sessionKey!);
    await cron.removeWebuiJobsForSessionKeys([runs[0].sessionKey!]);
    expect((await snapshot()).runs).toHaveLength(25);
    const pause = batch("pause", job);
    expect(await request(pause)).toEqual(await request(pause));
  });

  it("admits simultaneous deadlines, and reaching the limit wins over a concurrent pause", async () => {
    vi.useFakeTimers();
    await request(save(null, { maxRuns: 1 }));
    await request(save(null, { name: "second", maxRuns: 1 }));
    await vi.advanceTimersByTimeAsync(61000);
    expect(bus.inboundSize).toBe(2);
    const both = await request();
    expect(both.map(row => row.name)).toEqual(["second", "Morning"]);
    expect(both.every(row => row.runningCount === 1 && !row.nextRunAt)).toBe(true);
    await request(batch("pause", ...both));
    await complete();
    await complete();
    expect((await request()).every(row => row.endReason === "limit")).toBe(true);
  });

  it("rejects disallowed scheduled senders before allocating a session or counting a start", async () => {
    vi.useFakeTimers();
    vi.spyOn(channel, "isAllowed").mockImplementation(sender => sender !== "cron");
    await request(save(null));
    await vi.advanceTimersByTimeAsync(61000);
    const { jobs, runs } = await snapshot();
    expect(runs[0]).toMatchObject({ status: "failed", startedAt: null, sessionKey: null, errorCode: "engine_unavailable" });
    expect(jobs[0]).toMatchObject({ runningCount: 0, scheduledRunCount: 0 });
    expect(bus.inboundSize).toBe(0);
  });

  it("wakes on authenticated system resume without waiting for a clock tick or replaying a backlog", async () => {
    vi.useFakeTimers();
    await request(save(null));
    const path = endpoint + "/wake";
    const wake = (method = "POST", auth = true) => channel.dispatchHttp({}, {
      path, method, headers: auth ? { authorization: `Bearer ${token}` } : {},
    });
    vi.setSystemTime(Date.now() + 12 * 60_000);
    token = JSON.parse(String(channel.handleBootstrap({ remoteAddress: ["127.0.0.1"] }, {}).body)).token;
    expect((await wake("POST", false))?.status).toBe(401);
    expect((await wake("GET"))?.status).toBe(405);
    expect(bus.inboundSize).toBe(0);
    expect((await wake())?.status).toBe(200);
    await wake();
    expect(bus.inboundSize).toBe(1);
    await complete();
  });

  it("defers a deadline while account configuration is unreadable and wakes on recovery", async () => {
    vi.useFakeTimers();
    let owner = "a";
    channel.sessionDeletionServices!.scheduleOwner = () => owner;
    await request(save(null));
    owner = "";
    await vi.advanceTimersByTimeAsync(61000);
    expect(bus.inboundSize).toBe(0);
    owner = "a";
    await vi.advanceTimersByTimeAsync(1100);
    expect(bus.inboundSize).toBe(1);
    await complete();
    expect((await snapshot()).runs).toHaveLength(1);
  });

  it("waits for readiness, does not count a failed admission and isolates accounts", async () => {
    vi.useFakeTimers();
    let owner = "a";
    let ready = false;
    channel.sessionDeletionServices!.scheduleOwner = () => owner;
    Object.assign(channel, { runtimeReady: () => ready });
    await request(save(null, { maxRuns: 1 }));
    await vi.advanceTimersByTimeAsync(65000);
    expect((await snapshot()).runs).toHaveLength(0);
    vi.spyOn(channel, "handleMessage").mockRejectedValueOnce(new Error("admission"));
    ready = true;
    await vi.advanceTimersByTimeAsync(1100);
    const state = await snapshot();
    expect(state.runs[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(state.jobs[0]).toMatchObject({ scheduledRunCount: 0, status: "active" });
    owner = "b";
    expect(await request()).toHaveLength(0);
    owner = "a";
    expect(await request()).toHaveLength(1);
  });

  it("ends expired windows on resume, allows extending an automatic limit and preserves manual end", async () => {
    vi.useFakeTimers();
    const [once] = await request(save(null, { rule: { kind: "at", at: new Date(Date.now() + 1000).toISOString() } }));
    const [paused] = await request(batch("pause", once));
    await vi.advanceTimersByTimeAsync(2000);
    expect((await request(batch("resume", paused)))[0].endReason).toBe("schedule");
    await request(save(null));
    await vi.advanceTimersByTimeAsync(61000);
    await complete();
    const [active] = await request();
    const [limited] = await request(save(active, { maxRuns: 1 }));
    expect(limited.endReason).toBe("limit");
    const [extended] = await request(save(limited, { maxRuns: 2 }));
    expect(extended.status).toBe("active");
    const [ended] = await request(batch("end", extended));
    await request(save(ended), 422);
  });

  it("offers connected targets in the desktop and limits the chat tool to running ones", async () => {
    channel.channelAdmin = { status: async () => ({ connections: [
      { status: "connected", running: false, provider: "telegram", displayName: "Stopped" },
      { status: "connected", running: true, provider: "wechat", displayName: "WeChat" },
      { status: "starting", running: true, provider: "discord", displayName: "Starting" },
      { status: "connected", running: true, provider: "feishu", displayName: "Feishu" },
    ] }) } as any;
    expect(await snapshot()).toMatchObject({ capabilities: {
      imBound: true, imChannel: null, imRecipientLabel: null,
      imTargets: [{ channel: "telegram", recipientLabel: "Stopped" },
        { channel: "wechat", recipientLabel: "WeChat" }, { channel: "feishu", recipientLabel: "Feishu" }],
    } });
    const { controller, owner } = await channel.startSchedules();
    expect((await controller.listJobs(owner)).capabilities.imTargets).toEqual([
      { channel: "wechat", recipientLabel: "WeChat" }, { channel: "feishu", recipientLabel: "Feishu" },
    ]);
  });

  function connectTelegram() {
    const manager = new ChannelManager({}, bus, { sessionManager: sessions, imAccountId: () => "local-user" });
    const telegram = new BaseChannel("telegram", { allowFrom: ["*"] }, bus);
    telegram.running = true;
    const send = vi.spyOn(telegram, "send").mockResolvedValue(undefined);
    manager.register(telegram);
    channel.sessionDeletionServices!.pushSchedule = (provider, text) => manager.pushScheduleResult(provider, text);
    channel.channelAdmin = { status: async () => ({ connections: [{ status: "connected", running: true, provider: "telegram", displayName: "Bot" }] }) } as any;
    return { telegram, send };
  }

  it("resolves the latest Telegram topic at completion even when the recipient changed during the run", async () => {
    const { telegram, send } = connectTelegram();
    await telegram.handleMessage({ senderId: "a", chatId: "first", content: "hello", isDm: true });
    await bus.consumeInbound();
    const [job] = await request(save(null, { delivery: { enabled: true, channel: "telegram", recipientLabel: "Bot" } }));
    await request({ action: "run", target: target(job) });
    await telegram.handleMessage({ senderId: "b", chatId: "group", content: "hi", isDm: false,
      imRoute: { chatId: "group", threadKey: "42", metadata: { chatType: "supergroup", messageThreadId: 42 } } });
    expect(send).not.toHaveBeenCalled();
    await complete();
    await vi.waitFor(async () => expect((await snapshot()).runs[0].deliveryStatus).toBe("delivered"));
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({
      chatId: "group", metadata: { thread_id: "42", chatType: "supergroup" },
      content: "Scheduled task “Morning” completed\n\ndone",
    });
  });

  it("records a delivery failure when the connected bot has no recipient, without failing the run", async () => {
    const { send } = connectTelegram();
    const [job] = await request(save(null, { delivery: { enabled: true, channel: "telegram", recipientLabel: "Bot" } }));
    await request({ action: "run", target: target(job) });
    await complete();
    await vi.waitFor(async () => expect((await snapshot()).runs[0]).toMatchObject({
      status: "completed", deliveryStatus: "failed",
      deliveryError: "No message from you has been received by the bot in Telegram, so the push recipient is unknown. Send the bot a message in Telegram first.",
    }));
    expect(send).not.toHaveBeenCalled();
  });

  it("delivers only after completion and never follows a disabled legacy IM route", async () => {
    const push = vi.fn(async () => "delivered" as const);
    channel.sessionDeletionServices!.pushSchedule = push;
    channel.channelAdmin = { status: async () => ({ connections: [{ status: "connected", running: true, provider: "telegram", displayName: "Bot" }] }) } as any;
    cron.addJob({ name: "IM", message: "task", channel: "telegram", to: "private", deliver: true,
      schedule: new CronSchedule({ kind: "every", everyMs: 60000 }) });
    const [legacy] = await request();
    expect(legacy.delivery.enabled).toBe(true);
    await request({ action: "run", target: target(legacy) });
    expect((await snapshot()).runs[0].deliveryStatus).toBe("pending");
    expect(push).not.toHaveBeenCalled();
    await complete();
    await snapshot();
    expect((await snapshot()).runs[0].deliveryStatus).toBe("delivered");
    expect(push).toHaveBeenCalledWith("telegram", "Scheduled task “IM” completed\n\ndone");
    const [off] = await request(save(legacy));
    await request({ action: "run", target: target(off) });
    await complete();
    expect((await snapshot()).runs[0].deliveryStatus).toBe("not_requested");
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("uses the same catalog and rules for all seven chat actions and rejects stale turns", async () => {
    await channel.startSchedules();
    const tool = new CronTool(cron, "Asia/Shanghai");
    const chatId = crypto.randomUUID(), turnId = crypto.randomUUID();
    const sessionKey = `websocket:${chatId}`;
    sessions.save(sessions.getOrCreate(sessionKey));
    tool.setContext(new RequestContext({ sessionKey, chatId, channel: "websocket", metadata: { turn_id: turnId } }));
    await channel.sendRunStatus(chatId, "running", { startedAt: Date.now(), turnId });
    const added = JSON.parse(await tool.execute({ action: "add", message: "brief", max_runs: 3,
      schedule_expression: JSON.stringify({ rule: { kind: "daily", time: "08:00" }, timeZone: "Asia/Shanghai" }) }));
    const job_id = added.job.id;
    expect((await request())[0]).toMatchObject({ id: job_id, maxRuns: 3, modelMode: "auto" });
    await tool.execute({ action: "update", job_id, name: "updated", active_until: "2099-12-31" });
    expect((await request())[0]).toMatchObject({ maxRuns: 3, name: "updated", activeUntil: "2099-12-31" });
    for (const [action, status] of [["pause", "paused"], ["resume", "active"], ["end", "ended"]]) {
      await tool.execute({ action, job_id });
      expect(JSON.parse(await tool.execute({ action: "list" })).jobs[0].status).toBe(status);
    }
    await tool.execute({ action: "remove", job_id });
    expect(await request()).toEqual([]);
    await channel.sendRunStatus(chatId, "idle", { turnId });
    expect(await tool.execute({ action: "list" })).toContain("current session and turn");
  });

  it("reuses identical attachments across selections and rejects empty files and oversized images", async () => {
    const upload = async (blob: Blob, name: string) => {
      const form = new FormData();
      form.append("files", blob, name);
      const req = new Request("http://localhost/", { method: "POST", body: form });
      return channel.dispatchHttp({}, {
        path: endpoint + "/attachments", method: "POST", body: Buffer.from(await req.arrayBuffer()),
        headers: { authorization: `Bearer ${token}`, "content-type": req.headers.get("content-type") },
      });
    };
    const file = new Blob(["same"], { type: "text/plain" });
    const first = await upload(file, "a.txt");
    const second = await upload(file, "b.txt");
    expect(first?.status).toBe(200);
    expect(JSON.parse(String(second?.body)).attachments[0].reference)
      .toBe(JSON.parse(String(first?.body)).attachments[0].reference);
    expect((await upload(new Blob([]), "empty.txt"))?.status).toBe(415);
    expect((await upload(new Blob([new Uint8Array(6 * 1024 * 1024 + 1)], { type: "image/png" }), "huge.png"))?.status).toBe(413);
  });

  it("stages audio, video and arbitrary files privately, passing raster images separately", async () => {
    const form = new FormData();
    form.append("files", new Blob(["audio"], { type: "audio/mpeg" }), "clip.mp3");
    form.append("files", new Blob(["movie"], { type: "video/mp4" }), "clip.mp4");
    form.append("files", new Blob(["report"], { type: "application/octet-stream" }), "data.bin");
    form.append("files", new Blob([Buffer.from("89504e470d0a1a0a", "hex")], { type: "image/png" }), "photo.png");
    const req = new Request("http://localhost/", { method: "POST", body: form });
    const response = await channel.dispatchHttp({}, {
      path: endpoint + "/attachments", method: "POST", body: Buffer.from(await req.arrayBuffer()),
      headers: { authorization: `Bearer ${token}`, "content-type": req.headers.get("content-type") },
    });
    expect(response?.status, String(response?.body)).toBe(200);
    const { attachments } = JSON.parse(String(response?.body));
    const [job] = await request(save(null, { attachments }));
    await request({ action: "run", target: target(job) });
    const msg = await complete();
    expect(msg.media).toEqual([attachments[3].reference]);
    for (const file of attachments.slice(0, 3)) expect(msg.content).toContain(`- ${file.name} ${file.reference}`);
    expect(msg.content).not.toContain("photo.png");
    await request(save(null, { attachments: [{ ...attachments[0], reference: cron.storePath }] }), 422);
  });

  function scheduleLoop() {
    const loop = new AgentLoop({
      bus, sessionManager: sessions, workspace: root, cronService: cron, model: "test-model",
      config: new Config({ memmyMemory: { enabled: false } }),
      provider: { generation: { maxTokens: 256 }, getDefaultModel: () => "test-model" },
    });
    loop.initializeRuntimeTools = vi.fn(async () => undefined);
    channel.modelSelectionResolver = input => loop.resolveTurnModelSelection(input);
    channel.stopCurrentTurn = (key, turnId) => loop.stopCurrentTurn(key, turnId);
    return loop;
  }

  it("stops only the admitted AgentLoop turn and records cancellation after end", async () => {
    const loop = scheduleLoop();
    let signal: AbortSignal | undefined;
    loop.runner.run = vi.fn(async spec => {
      signal = spec.abortSignal;
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return new AgentRunResult({ messages: spec.initialMessages, stopReason: "cancelled" });
    });
    const running = loop.run();
    try {
      const [job] = await request(save(null));
      const started = await snapshot({ action: "run", target: target(job) });
      await vi.waitFor(() => expect(signal).toBeDefined());
      const [paused] = await request(batch("pause", started.jobs[0]));
      expect(signal?.aborted).toBe(false);
      const result = await snapshot(batch("end", paused));
      expect(result.cancellationFailures ?? []).toEqual([]);
      expect(signal?.aborted).toBe(true);
      await vi.waitFor(async () => {
        while (bus.outboundSize) await channel.send(await bus.consumeOutbound());
        const { jobs, runs } = await snapshot();
        expect(runs[0]).toMatchObject({ status: "cancelled", engineRunId: started.runs[0].engineRunId });
        expect(jobs[0]).toMatchObject({ status: "ended", runningCount: 0 });
      });
    } finally {
      loop.stop();
      await running;
    }
  }, 10000);

  it("round-trips an isolated session through AgentLoop admission and the real outbound channel", async () => {
    const loop = scheduleLoop();
    const log: string[] = [];
    loop.runner.run = vi.fn(async spec => {
      const job = (await snapshot()).runs[0];
      expect(spec.turnId).toBe(job.engineRunId);
      const chatId = job.sessionKey!.slice("websocket:".length);
      await bus.publishOutbound(new OutboundMessage({ channel: "websocket", chatId, content: "",
        metadata: { turnId: spec.turnId, agentProgress: true, toolEvents: [
          { phase: "end", name: "write_file", call_id: "a", arguments: { path: "report.md" }, result: "File written." },
          { phase: "error", name: "write_file", call_id: "b", arguments: { path: "bad.md" }, result: "File written." },
        ] } }));
      return new AgentRunResult({ finalContent: "loop result", stopReason: "completed",
        messages: [...spec.initialMessages, { role: "assistant", content: "loop result" }] });
    });
    const running = loop.run();
    try {
      const [job] = await request(save(null));
      await request({ action: "run", target: target(job) });
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        while (bus.outboundSize) {
          const event = await bus.consumeOutbound();
          log.push(Object.keys(event.metadata).join(",") + " " + event.content.slice(0, 80));
          await channel.send(event);
        }
        const [run] = (await snapshot()).runs;
        if (run.status !== "running") break;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      const [run] = (await snapshot()).runs;
      expect(run, log.join("\n")).toMatchObject({ status: "completed", summary: "loop result", artifacts: [{ name: "report.md" }] });
      expect(sessions.get(run.sessionKey!)?.messages.some(item => item.content === "loop result")).toBe(true);
    } finally {
      loop.stop();
      await running;
    }
  }, 10000);
});
