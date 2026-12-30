import { randomUUID } from "node:crypto";
import {
  formatLocalTimestamp, getSystemTimeZone, ScheduledTaskMutationSchema, type EnterpriseScheduleJob,
  type EnterpriseScheduleRun, ScheduleCatalogError, EnterpriseScheduleJobSchema, type ScheduleCatalogState,
} from "@memmy/local-api-contracts";
import { nativeScheduleRule, type CronService } from "../../cron/service.js";
import type { CronJob } from "../../cron/types.js";
import type { LocalScheduleController } from "../../cron/local-schedules.js";
import { httpJsonResponse, requestBodyText, type HttpLikeResponse } from "./http.js";

function failure(status: number, code: string, message?: string): HttpLikeResponse {
  return httpJsonResponse({ code, message }, { status });
}

const iso = (ms: number) => new Date(ms).toISOString();

function describeJob(job: CronJob, running: boolean): EnterpriseScheduleJob {
  const channel = job.payload.channel;
  const im = Boolean(channel && channel !== "cli" && channel !== "websocket");
  const definition = job.desktop?.definition;
  const endReason = job.state.endReason;
  const deliver = im && job.payload.deliver;
  return {
    instanceId: "memmy", engineId: "memmy", projectId: null, attachments: [],
    modelMode: "auto", modelPresetId: null, model: null,
    activeFrom: null, activeUntil: null, timeZone: job.schedule.tz ?? getSystemTimeZone(),
    rule: definition?.rule ?? nativeScheduleRule(job.schedule),
    delivery: { enabled: deliver, channel: deliver ? channel : null, recipientLabel: null },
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

function legacyRuns(job: CronJob): EnterpriseScheduleRun[] {
  const runs: EnterpriseScheduleRun[] = [];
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
  return runs;
}

// Persist the complete book before dropping a legacy timer. Replaying after a
// crash must neither duplicate history nor advance the next trigger.
export function migrateSchedules(cron: CronService, state: ScheduleCatalogState): string[] {
  const moved: string[] = [];
  for (const job of cron.list().sort((a, b) => b.createdAtMs - a.createdAtMs)) {
    if (job.system || job.payload.kind === "systemEvent" || cron.activeRun(job.id)) continue;
    const parsed = EnterpriseScheduleJobSchema.safeParse(describeJob(job, false));
    if (!parsed.success) continue;
    moved.push(job.id);
    if (state.jobs.some(item => item.id === job.id)) continue;
    state.jobs.push({ ...parsed.data, anchorAt: parsed.data.anchorAt ?? parsed.data.createdAt });
    state.runs.push(...legacyRuns(job));
    state.revision++;
  }
  if (moved.length) state.runs.sort((a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt));
  return moved;
}

export interface ScheduleAccess {
  controller: LocalScheduleController;
  owner: string;
  current(): boolean;
  activeTurn(sessionKey: string, turnId: string): boolean;
  session(sessionKey: string): { projectId: string | null; modelMode: "auto" | "manual"; modelPresetId: string | null; model: string | null };
}

export async function handleScheduledTasks(
  request: { method?: string; body?: Buffer | string; path?: string },
  cron: CronService, access: ScheduleAccess, validateMedia: (paths: string[]) => boolean,
): Promise<HttpLikeResponse> {
  const { controller, owner, current } = access;
  const method = (request.method ?? "GET").toUpperCase();
  if (!cron.running || !current()) return failure(503, "scheduler_unavailable");
  const params = new URL(request.path ?? "/", "http://localhost").searchParams;
  let runId: string | undefined;
  let affectedIds: string[] | undefined;
  let retainedRunIds: string[] | undefined;
  let cancellationFailures: { scheduleId: string; message: string }[] | undefined;
  if (method !== "GET" && method !== "POST") return failure(405, "method_not_allowed");
  try {
    if (cron.list().some(job => !job.system && job.payload.kind !== "systemEvent")) {
      const moved = await controller.importLegacy(owner, state => migrateSchedules(cron, state));
      for (const id of moved) cron.removeJob(id);
    }
    if (method === "POST") {
      let body: unknown;
      try { body = JSON.parse(requestBodyText(request)); }
      catch { return failure(400, "invalid_input"); }
      const result = ScheduledTaskMutationSchema.safeParse(body);
      if (!result.success) return failure(400, "invalid_input");
      const input = result.data;
      const targets = input.action === "batch" ? input.input.jobs : input.target ? [input.target] : [];
      if (targets.some(target => {
        const job = cron.getJob(target.id);
        return job?.system || job?.payload.kind === "systemEvent";
      })) return failure(403, "protected_task");
      if (input.action === "run") {
        const result = await controller.runNow(owner, input.target.id, {
          expectedVersion: input.target.expectedVersion, idempotencyKey: input.idempotencyKey ?? randomUUID(),
        }, current);
        runId = result.run.id;
      } else if (input.action === "batch") {
        ({ affectedIds, retainedRunIds, cancellationFailures } = await controller.batch(owner, input.input, current));
      } else {
        const { definition, target, idempotencyKey } = input;
        if (!validateMedia(definition.attachments.map(file => file.reference))) return failure(422, "invalid_media");
        const broken = target && cron.getJob(target.id);
        if (broken && target) {
          // Repair in a private copy of the book. Validation, schedule computation
          // and the idempotency entry must all succeed before retiring the old timer.
          await controller.importLegacy(owner, state => {
            if (!current() || broken.updatedAtMs !== target.expectedVersion || cron.activeRun(target.id)) {
              throw new ScheduleCatalogError("version_conflict", "The legacy task has changed.");
            }
            if (!state.jobs.some(job => job.id === target.id)) {
              const previous = describeJob(broken, false);
              state.jobs.unshift({ ...previous, ...definition, anchorAt: formatLocalTimestamp(new Date(), definition.timeZone) });
              state.runs.push(...legacyRuns(broken));
              state.runs.sort((a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt));
            }
            return [target.id];
          }, book => {
            book.updateJob(target.id, { ...definition, expectedVersion: target.expectedVersion, idempotencyKey });
          });
          cron.removeJob(broken.id);
        } else if (target) await controller.updateJob(owner, target.id, { ...definition, expectedVersion: target.expectedVersion, idempotencyKey }, current);
        else await controller.createJob(owner, { ...definition, timeZone: getSystemTimeZone(), idempotencyKey }, current);
      }
    }
    const page = Math.max(1, Math.floor(Number(params.get("page")) || 1));
    const { jobs, capabilities, revision, runs, hasNext } = await controller.snapshot(owner, page);
    if (!current()) return failure(409, "account_changed");
    if (page === 1) for (const job of cron.list()) {
      const active = cron.activeRun(job.id);
      jobs.push(describeJob(job, Boolean(active)));
      if (active) runs.push(active.detail);
      runs.push(...legacyRuns(job));
    }
    return httpJsonResponse({ jobs, runs, revision, hasNext, capabilities, affectedIds, retainedRunIds, cancellationFailures, runId });
  } catch (error) {
    if (error instanceof ScheduleCatalogError) {
      return failure(["invalid", "engine_unavailable", "model_selection_unavailable"].includes(error.code) ? 422 : 409, error.code, error.message);
    }
    throw error;
  }
}
