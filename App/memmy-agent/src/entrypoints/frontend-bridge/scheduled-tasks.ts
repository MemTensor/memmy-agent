import { randomUUID } from "node:crypto";
import {
  ScheduledTaskMutationSchema, type EnterpriseScheduleDefinition, type EnterpriseScheduleJob,
  type EnterpriseScheduleRun, type EnterpriseScheduleImTarget,
} from "@memmy/local-api-contracts";
import { Session, type SessionManager, WEBUI_PROJECT_ID_METADATA_KEY, WEBUI_WORKSPACE_CWD_METADATA_KEY } from "../../core/session/manager.js";
import { WEBUI_LANGUAGE_METADATA_KEY } from "../../core/session/webui-turns.js";
import { nativeScheduleRule, nextJobTime, type CronService } from "../../cron/service.js";
import { CronJob, CronSchedule } from "../../cron/types.js";
import { httpJsonResponse, requestBodyText, type HttpLikeResponse } from "./http.js";

function failure(status: number, code: string): HttpLikeResponse {
  return httpJsonResponse({ code }, { status });
}

const iso = (ms: number) => new Date(ms).toISOString();

function nativeSchedule(definition: EnterpriseScheduleDefinition, next: number): CronSchedule {
  const { rule, timeZone: tz } = definition;
  switch (rule.kind) {
    case "at": case "once": return new CronSchedule({ kind: "at", atMs: next });
    case "every": return new CronSchedule({ kind: "every", everyMs: rule.everySeconds * 1000 });
    case "interval": return new CronSchedule({ kind: "every", everyMs: rule.everyHours * 3600000 });
    case "cron": return new CronSchedule({ kind: "cron", expr: rule.expression, tz });
    default: {
      const [hours, minutes] = rule.time.split(":");
      const day = rule.kind === "monthly" ? rule.day : "*";
      const weekdays = rule.kind === "weekly" ? rule.weekdays.join(",") : "*";
      return new CronSchedule({ kind: "cron", expr: `${minutes} ${hours} ${day} * ${weekdays}`, tz });
    }
  }
}

function describeJob(job: CronJob, running: boolean): EnterpriseScheduleJob {
  const channel = job.payload.channel;
  const im = Boolean(channel && channel !== "cli" && channel !== "websocket");
  const definition = job.desktop?.definition;
  const endReason = job.state.endReason;
  return {
    instanceId: "memmy", engineId: "memmy", projectId: null, attachments: [],
    modelMode: "auto", modelPresetId: null, model: null,
    activeFrom: null, activeUntil: null, timeZone: job.schedule.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    rule: definition?.rule ?? nativeScheduleRule(job.schedule),
    delivery: { enabled: false, channel: null, recipientLabel: null },
    ...definition,
    id: job.id, name: job.name || job.id, prompt: job.payload.message || job.payload.prompt || job.name || job.id,
    version: job.updatedAtMs, system: job.system || job.payload.kind === "systemEvent",
    status: endReason ? "ended" : !job.enabled ? "paused" : running ? "running" : "active",
    endReason, runningCount: Number(running), scheduledRunCount: job.state.scheduledRunCount,
    nextRunAt: job.state.nextRunAtMs == null ? null : iso(job.state.nextRunAtMs),
    lastScheduledStartAt: job.state.lastScheduledStartAt,
    anchorAt: iso(job.desktop?.anchorMs ?? job.createdAtMs),
    createdAt: iso(job.createdAtMs), updatedAt: iso(job.updatedAtMs),
    source: { kind: im ? "im" : "desktop", channel: im ? channel : null, actorLabel: null },
  };
}

function snapshot(cron: CronService, imTargets: EnterpriseScheduleImTarget[], runId?: string): HttpLikeResponse {
  const runs: EnterpriseScheduleRun[] = [];
  const jobs = cron.list().map(job => {
    const running = cron.activeRun(job.id);
    if (running) runs.push(running.detail);
    for (const [index, record] of job.state.runHistory.entries()) {
      const startedAt = iso(record.runAtMs);
      runs.push(record.detail ?? {
        id: `${job.id}-${record.runAtMs}-${index}`, scheduleId: job.id, scheduleName: job.name || job.id,
        status: record.status === "error" ? "failed" : record.status === "ok" ? "completed" : "skipped",
        trigger: "scheduled", triggeredAt: startedAt, startedAt, finishedAt: iso(record.runAtMs + record.durationMs),
        errorCode: null, errorMessage: record.error || (record.status === "error" ? "Execution failed" : null),
        summary: null, deliveryStatus: "not_requested", artifacts: [], engineRunId: null,
        sessionKey: job.payload.sessionKey?.startsWith("websocket:") ? job.payload.sessionKey : null,
      });
    }
    return describeJob(job, Boolean(running));
  });
  runs.sort((left, right) => right.triggeredAt.localeCompare(left.triggeredAt));
  const only = imTargets.length === 1 ? imTargets[0] : null;
  return httpJsonResponse({ jobs, runs, runId, capabilities: {
    imTargets, imBound: imTargets.length > 0, imChannel: only?.channel ?? null, imRecipientLabel: only?.recipientLabel ?? null,
  } });
}

export function handleScheduledTasks(
  request: { method?: string; body?: Buffer | string },
  cron: CronService,
  sessions: SessionManager,
  binding: (projectId: string | null) => { projectId: string | null; cwd: string },
  validateMedia: (paths: string[]) => boolean,
  imTargets: EnterpriseScheduleImTarget[],
): HttpLikeResponse {
  const method = (request.method ?? "GET").toUpperCase();
  if (!cron.running) return failure(503, "scheduler_unavailable");
  if (method === "GET") return snapshot(cron, imTargets);
  if (method !== "POST") return failure(405, "method_not_allowed");
  let body: unknown;
  try { body = JSON.parse(requestBodyText(request)); }
  catch { return failure(400, "invalid_input"); }
  const result = ScheduledTaskMutationSchema.safeParse(body);
  if (!result.success) return failure(400, "invalid_input");
  const input = result.data;
  const store = cron.loadStore();
  if (!store) return failure(503, "scheduler_unavailable");
  const now = Date.now();
  if (input.action === "save" && store.jobs.some(job => job.desktop?.intent === input.idempotencyKey)) {
    return snapshot(cron, imTargets);
  }
  const targets = input.action === "batch" ? input.input.jobs : input.target ? [input.target] : [];
  const selected: CronJob[] = [];
  for (const target of targets) {
    const job = store.jobs.find(item => item.id === target.id);
    if (!job || job.updatedAtMs !== target.expectedVersion) return failure(409, "task_changed");
    if (job.system || job.payload.kind === "systemEvent") return failure(403, "protected_task");
    selected.push(job);
  }
  if (input.action === "run") {
    const job = selected[0];
    if (job.state.endReason || cron.activeRun(job.id)) return failure(409, "task_changed");
    void cron.runJob(job.id, { force: true, trial: true }).catch(() => console.warn("Scheduled trial could not be saved"));
    return snapshot(cron, imTargets, cron.activeRun(job.id)?.detail.id);
  }
  if (input.action === "batch") {
    const action = input.input.action;
    const nextTimes = new Map<string, number>();
    for (const job of selected) {
      if (action === "delete" ? cron.activeRun(job.id) : job.state.endReason) return failure(409, "task_changed");
      if (action === "resume") {
        const next = nextJobTime(job, now);
        if (job.enabled || next == null || next <= now) return failure(422, "invalid_schedule");
        nextTimes.set(job.id, next);
      }
    }
    if (action === "delete") store.jobs = store.jobs.filter(job => !selected.includes(job));
    else for (const job of selected) {
      job.enabled = action === "resume";
      job.state.nextRunAtMs = nextTimes.get(job.id) ?? null;
      if (action === "end") job.state.endReason = "manual";
      job.updatedAtMs = Math.max(now, job.updatedAtMs + 1);
    }
    cron.saveStore();
    if (action === "end") for (const job of selected) cron.activeRun(job.id)?.controller.abort();
  } else {
    const { definition } = input;
    const previous = selected[0];
    if (previous?.state.endReason === "manual" || (previous && cron.activeRun(previous.id))) return failure(409, "task_changed");
    if (definition.delivery.enabled && !imTargets.some(target => target.channel === definition.delivery.channel)) {
      return failure(422, "delivery_unavailable");
    }
    if (!validateMedia(definition.attachments.map(file => file.reference))) return failure(422, "invalid_media");
    const old = previous && describeJob(previous, false);
    const unchanged = old && JSON.stringify(old.rule) === JSON.stringify(definition.rule)
      && old.timeZone === definition.timeZone && old.activeFrom === definition.activeFrom && old.activeUntil === definition.activeUntil;
    const job = previous ? CronJob.fromObject(previous.toObject()) : new CronJob({ id: randomUUID().slice(0, 8) });
    job.desktop = { definition, anchorMs: unchanged ? previous.desktop?.anchorMs ?? previous.createdAtMs : now, intent: input.idempotencyKey };
    job.name = definition.name;
    job.payload.message = job.payload.prompt = definition.prompt;
    job.updatedAtMs = previous ? Math.max(now, previous.updatedAtMs + 1) : now;
    job.deleteAfterRun = false;
    job.enabled = old?.status !== "paused";
    const limit = definition.maxRuns;
    const next = unchanged && previous.enabled ? previous.state.nextRunAtMs : nextJobTime(job, now);
    if (next == null || (!unchanged && next <= now) || (limit != null && job.state.scheduledRunCount >= limit)) {
      return failure(422, "invalid_schedule");
    }
    job.schedule = nativeSchedule(definition, next);
    job.state.nextRunAtMs = job.enabled ? next : null;
    job.state.endReason = undefined;
    const newSession = !previous || definition.projectId !== old?.projectId;
    if (newSession) {
      if (previous && previous.payload.channel !== "websocket") return failure(422, "project_unavailable");
      const chatId = randomUUID();
      const destination = binding(definition.projectId);
      const session = new Session({ key: `websocket:${chatId}` });
      session.metadata = {
        webui: true, title: input.definition.name, titleUserEdited: true, [WEBUI_LANGUAGE_METADATA_KEY]: input.language,
        [WEBUI_PROJECT_ID_METADATA_KEY]: destination.projectId, [WEBUI_WORKSPACE_CWD_METADATA_KEY]: destination.cwd,
      };
      sessions.save(session, { fsync: true });
      Object.assign(job.payload, { channel: "websocket", to: chatId, chatId, sessionKey: session.key, deliver: true,
        channelMeta: { [WEBUI_LANGUAGE_METADATA_KEY]: input.language } });
    }
    if (previous) store.jobs[store.jobs.indexOf(previous)] = job;
    else store.jobs.push(job);
    try { cron.saveStore(); }
    catch (error) {
      if (newSession && job.payload.sessionKey) sessions.deleteSession(job.payload.sessionKey);
      throw error;
    }
  }
  cron.armTimer();
  return snapshot(cron, imTargets);
}
