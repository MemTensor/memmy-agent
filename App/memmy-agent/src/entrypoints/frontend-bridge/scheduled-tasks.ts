import { randomUUID } from "node:crypto";
import {
  ScheduledTaskMutationSchema, type ScheduledTask, type TaskSchedule,
} from "@memmy/local-api-contracts";
import { Session, type SessionManager, WEBUI_PROJECT_ID_METADATA_KEY, WEBUI_WORKSPACE_CWD_METADATA_KEY } from "../../core/session/manager.js";
import { WEBUI_LANGUAGE_METADATA_KEY } from "../../core/session/webui-turns.js";
import { computeNextRun, type CronService } from "../../cron/service.js";
import { CronSchedule, type CronJob } from "../../cron/types.js";
import { httpJsonResponse, requestBodyText, type HttpLikeResponse } from "./http.js";

function failure(status: number, code: string): HttpLikeResponse {
  return httpJsonResponse({ code }, { status });
}

function readSchedule(schedule: CronSchedule): TaskSchedule | null {
  if (schedule.kind === "at") {
    const atMs = schedule.atMs ?? Date.parse(schedule.at ?? "");
    return Number.isSafeInteger(atMs) ? { kind: "at", atMs } : null;
  }
  if (schedule.kind === "every" && schedule.everyMs && schedule.everyMs > 0) {
    return { kind: "every", everyMs: schedule.everyMs };
  }
  if (schedule.kind === "cron" && schedule.expr) {
    return { kind: "cron", expr: schedule.expr, tz: schedule.tz };
  }
  return null;
}

function describeJob(job: CronJob): ScheduledTask {
  return {
    id: job.id, name: job.name, enabled: job.enabled, updatedAtMs: job.updatedAtMs,
    system: job.system || job.payload.kind === "systemEvent",
    message: job.payload.message || job.payload.prompt,
    channel: job.payload.channel, schedule: readSchedule(job.schedule),
    nextRunAtMs: job.state.nextRunAtMs, lastRunAtMs: job.state.lastRunAtMs, lastStatus: job.state.lastStatus,
  };
}

function validSchedule(schedule: CronSchedule): boolean {
  if (schedule.kind === "every" && (!schedule.everyMs || !Number.isSafeInteger(schedule.everyMs) || schedule.everyMs < 1000)) return false;
  if (schedule.kind === "cron" && (!schedule.expr || schedule.expr.length > 256 || schedule.tz === "")) return false;
  const now = Date.now();
  const next = computeNextRun(schedule, now);
  return next != null && next > now && Number.isFinite(new Date(next).getTime());
}

export function handleScheduledTasks(
  request: { method?: string; body?: Buffer | string },
  cron: CronService,
  sessions: SessionManager,
  createWorkspace: () => string,
): HttpLikeResponse {
  const method = (request.method ?? "GET").toUpperCase();
  if (!cron.running) return failure(503, "scheduler_unavailable");
  const list = () => httpJsonResponse({ jobs: cron.listJobs({ includeDisabled: true }).map(describeJob) });
  if (method === "GET") return list();
  if (method !== "POST") return failure(405, "method_not_allowed");

  let body: unknown;
  try {
    body = JSON.parse(requestBodyText(request));
  } catch {
    return failure(400, "invalid_input");
  }
  const result = ScheduledTaskMutationSchema.safeParse(body);
  if (!result.success) return failure(400, "invalid_input");
  const input = result.data;
  if (input.action === "create") {
    const schedule = new CronSchedule(input.schedule);
    if (!validSchedule(schedule)) return failure(422, "invalid_schedule");
    // The gateway delivers results to an existing WebUI session and resolves its workspace before execution.
    const chatId = randomUUID();
    const session = new Session({ key: `websocket:${chatId}` });
    session.metadata = {
      webui: true, title: input.name, titleUserEdited: true,
      [WEBUI_LANGUAGE_METADATA_KEY]: input.language,
      [WEBUI_PROJECT_ID_METADATA_KEY]: null,
      [WEBUI_WORKSPACE_CWD_METADATA_KEY]: createWorkspace(),
    };
    sessions.save(session, { fsync: true });
    try {
      cron.addJob({
        name: input.name, message: input.message, schedule,
        channel: "websocket", to: chatId, sessionKey: session.key, deliver: true,
        channelMeta: { [WEBUI_LANGUAGE_METADATA_KEY]: input.language },
        deleteAfterRun: input.schedule.kind === "at",
      });
    } catch (error) {
      sessions.deleteSession(session.key);
      throw error;
    }
    return list();
  }

  const job = cron.getJob(input.id);
  if (!job) return failure(404, "task_not_found");
  if (job.system || job.payload.kind === "systemEvent") return failure(403, "protected_task");
  if (job.updatedAtMs !== input.updatedAtMs) return failure(409, "task_changed");
  switch (input.action) {
    case "update": {
      const schedule = input.schedule && new CronSchedule(input.schedule);
      if (schedule && !validSchedule(schedule)) return failure(422, "invalid_schedule");
      cron.updateJob(input.id, {
        name: input.name, message: input.message,
        ...(schedule ? { schedule, deleteAfterRun: schedule.kind === "at" } : {}),
      });
      break;
    }
    case "setEnabled":
      if (input.enabled && !validSchedule(job.schedule)) return failure(422, "invalid_schedule");
      cron.enableJob(input.id, input.enabled);
      break;
    case "delete":
      cron.removeJob(input.id);
      break;
  }
  return list();
}
