import { randomUUID } from "node:crypto";
import { z } from "zod";
import { formatLocalTimestamp, getSystemTimeZone, parseScheduleExpression, ScheduleTimestampSchema, type EnterpriseScheduleJob, type EnterpriseScheduleRule } from "@memmy/local-api-contracts";
import type { ScheduleAccess } from "../../../entrypoints/frontend-bridge/scheduled-tasks.js";
import type { RequestContext } from "./context.js";

const Input = z.object({
  action: z.enum(["add", "list", "update", "pause", "resume", "end", "remove"]).default("list"),
  name: z.string().trim().max(120).nullish(), message: z.string().trim().max(20_000).optional(),
  every_seconds: z.number().int().positive().nullish(), everySeconds: z.number().int().positive().nullish(),
  cron_expr: z.string().trim().max(256).nullish(), cronExpr: z.string().trim().max(256).nullish(),
  tz: z.string().trim().max(128).nullish(), at: z.string().trim().max(128).nullish(),
  job_id: z.string().trim().max(512).nullish(), jobId: z.string().trim().max(512).nullish(),
  deliver: z.boolean().optional(),
  schedule_expression: z.string().trim().min(1).max(8192).optional(),
  max_runs: z.number().int().positive().nullable().optional(),
  active_from: z.string().nullable().optional(), active_until: z.string().nullable().optional(),
}).strict();

export const DESKTOP_CRON_DESCRIPTION = "Use the computer’s local clock for new schedules. Omit tz and timeZone. For wall-clock times use a local ISO date and time without a suffix. Do not convert a requested hour to another zone. Preserve the existing zone on update. Manage real local Scheduled Tasks: add, list, update, pause, resume, end, remove. Use standard Cron or general JSON schedule_expression for complex schedules; max_runs is the automatic execution limit (omit/null for unlimited). Never put a stopping condition only in name/message. scheduledRunCount is cumulative automatic starts; runningCount is only current concurrency, NOT cumulative progress. The computer must be awake and this desktop running and signed in. Local results and optional delivery to the employee's connected IM channel are separate; never promise IM delivery when disabled. Tasks execute with current employee permissions.";

export async function executeDesktopSchedule(raw: Record<string, unknown>, access: ScheduleAccess, context: RequestContext) {
  const { controller, owner } = access;
  const sessionKey = context.sessionKey ?? `${context.channel}:${context.chatId}`;
  const turnId = context.metadata.turn_id ?? context.metadata.turnId;
  const guard = () => access.current() && access.activeTurn(sessionKey, turnId);
  const assertCurrent = () => {
    if (!guard()) throw new Error("The schedule request does not belong to the current session and turn.");
    return access.session(sessionKey);
  };
  try {
    const params = Input.parse(raw), session = assertCurrent();
    const catalog = await controller.listJobs(owner);
    assertCurrent();
    if (params.action === "list") return result({ jobs: catalog.jobs, serverTime: catalog.serverTime,
      countMeaning: "scheduledRunCount = cumulative automatic starts; runningCount = current concurrent execution count." });
    let existing: EnterpriseScheduleJob | undefined;
    if (params.action !== "add") {
      const id = params.job_id ?? params.jobId;
      if (!id) throw new Error(`job_id is required for ${params.action}`);
      const matches = catalog.jobs.filter(job => job.id === id || job.name === id);
      if (matches.length !== 1) throw new Error(matches.length ? "Several jobs have that name; use the job ID." : `Job ${id} not found`);
      existing = matches[0]!;
      if (params.action !== "update") {
        const action = params.action === "remove" ? "delete" : params.action;
        const changed = await controller.batch(owner, { action, jobs: [{ id: existing.id, expectedVersion: existing.version }], idempotencyKey: randomUUID() }, guard);
        return result({ message: `${params.action} job ${existing.id}`, id: existing.id, ...changed });
      }
    }
    const message = params.message ?? existing?.prompt;
    if (!message) throw new Error("message is required when action='add'");
    const every = params.every_seconds ?? params.everySeconds, expression = params.cron_expr ?? params.cronExpr;
    const selectors = [every, expression, params.at, params.schedule_expression].filter(value => value !== undefined && value !== null && value !== "").length;
    if (selectors > 1 || !existing && selectors !== 1) throw new Error("Provide exactly one of every_seconds, cron_expr, at, or schedule_expression.");
    const timeZone = existing?.timeZone ?? getSystemTimeZone();
    const rule: EnterpriseScheduleRule | undefined = every != null ? { kind: "every", everySeconds: every }
      : expression ? { kind: "cron", expression } : params.at ? { kind: "at", at: parseScheduleTimestamp(params.at, timeZone) } : existing?.rule;
    const defaults = { timeZone, activeFrom: params.active_from !== undefined ? params.active_from : existing?.activeFrom ?? null,
      activeUntil: params.active_until !== undefined ? params.active_until : existing?.activeUntil ?? null,
      maxRuns: params.max_runs !== undefined ? params.max_runs : existing?.maxRuns ?? null };
    const schedule = parseScheduleExpression(params.schedule_expression ?? JSON.stringify({ rule, ...defaults }), defaults);
    // A model-supplied zone (including one inside JSON) cannot override the desktop clock.
    schedule.timeZone = timeZone;
    if (params.schedule_expression && schedule.rule.kind === "at") {
      schedule.rule.at = parseScheduleTimestamp(schedule.rule.at, timeZone);
    }
    if (params.max_runs !== undefined && params.max_runs !== schedule.maxRuns
      || params.active_from !== undefined && params.active_from !== schedule.activeFrom
      || params.active_until !== undefined && params.active_until !== schedule.activeUntil) throw new Error("Schedule fields conflict with schedule_expression. Use one consistent schedule configuration.");
    const channel = context.channel === "weixin" ? "wechat" : context.channel;
    const source = channel && !["websocket", "cli", "heartbeat", "system"].includes(channel) ? { channel } : null;
    const target = catalog.capabilities.imTargets.find(item => item.channel === source?.channel)
      ?? (catalog.capabilities.imTargets.length === 1 ? catalog.capabilities.imTargets[0] : undefined);
    if (params.deliver === true && !target) throw new Error("No unique connected delivery channel is available. Connect a personal IM channel or set deliver=false.");
    const delivery = existing && params.deliver === undefined ? existing.delivery : params.deliver !== false && target
      ? { enabled: true, channel: target.channel, recipientLabel: target.recipientLabel }
      : { enabled: false, channel: null, recipientLabel: null };
    const engineId = existing?.engineId ?? "memmy";
    const keepsManualModel = session.modelMode === "manual";
    const definition = {
      name: params.name || existing?.name || message.slice(0, 30), prompt: message, projectId: existing ? existing.projectId : session.projectId ?? null,
      attachments: existing?.attachments ?? [], instanceId: existing?.instanceId ?? "memmy", engineId,
      modelMode: existing?.modelMode ?? (keepsManualModel ? "manual" : "auto"),
      model: existing ? existing.model : keepsManualModel ? session.model ?? null : null,
      modelPresetId: existing ? existing.modelPresetId : keepsManualModel ? session.modelPresetId ?? null : null,
      ...schedule, delivery, idempotencyKey: randomUUID(),
    };
    const created = existing ? await controller.updateJob(owner, existing.id, { ...definition, expectedVersion: existing.version }, guard)
      : await controller.createJob(owner, {
      ...definition,
      source: source ? { kind: "im", channel: source.channel, actorLabel: null } : { kind: "desktop", channel: null, actorLabel: null },
    }, guard);
    return result({ message: `${existing ? "Updated" : "Created"} job '${created.job.name}' (id: ${created.job.id})`, job: created.job,
      schedule: { ...schedule, rule: created.job.rule, scheduledRunCount: created.job.scheduledRunCount ?? 0, nextRunAt: created.job.nextRunAt, status: created.job.status },
      requirements: "Keep this computer awake and Memmy running and signed in. Name/message text never changes the persisted schedule or limit.",
      delivery: delivery.enabled ? `Results will be sent to ${delivery.recipientLabel}.` : "Results remain in Memmy Scheduled Tasks." });
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function result(value: unknown) { return JSON.stringify(value); }

/** Preserve Memmy's naive ISO interpretation using the configured local zone, including seconds. */
export function parseScheduleTimestamp(value: string, timeZone: string): string {
  if (/(?:Z|[+-]\d{2}:\d{2})$/iu.test(value)) {
    // Explicit instants (including UTC) are converted, never relabelled as local.
    return formatLocalTimestamp(new Date(ScheduleTimestampSchema.parse(value.toUpperCase())), timeZone);
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u.exec(value);
  if (!match) throw new Error("Expected an ISO datetime, such as YYYY-MM-DDTHH:MM:SS");
  const local = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? 0), Number((match[7] ?? "0").padEnd(3, "0")));
  const offset = (ms: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - Math.floor(ms / 1000) * 1000;
  };
  const guess = local - offset(local);
  const result = formatLocalTimestamp(new Date(local - offset(guess)), timeZone);
  const wallTime = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? "00"}`;
  if (!result.startsWith(wallTime + ".")) throw new Error("Invalid or nonexistent local time");
  return result;
}
