import { formatLocalTimestamp, getSystemTimeZone, formatScheduleExpression, parseScheduleExpression, type ScheduleExpression } from "@memmy/local-api-contracts";
import type {
  EnterpriseScheduleAttachment,
  EnterpriseScheduleCapabilities,
  EnterpriseScheduleDefinition,
  EnterpriseScheduleDelivery,
  EnterpriseScheduleImTarget,
  EnterpriseScheduleJob,
  EnterpriseScheduleRule,
  EnterpriseScheduleRun,
  EnterpriseScheduleRunStatus
} from "@memmy/local-api-contracts";
import type { ScheduleMessageKey, ScheduleTranslate } from "../i18n/schedule-messages.js";

export type ScheduleFrequency = EnterpriseScheduleRule["kind"];
export type ScheduleFrequencyMode = "period" | "interval" | "once" | "custom";
export type CustomScheduleFrequency = "every" | "cron" | "at";

export function isCustomScheduleFrequency(kind: ScheduleFrequency): kind is CustomScheduleFrequency {
  return kind === "every" || kind === "cron" || kind === "at";
}
export type SchedulePeriod = "daily" | "weekly" | "monthly";

export function scheduleFrequencyModeOf(kind: ScheduleFrequency): ScheduleFrequencyMode {
  return isCustomScheduleFrequency(kind) ? "custom" : kind === "interval" || kind === "once" ? kind : "period";
}

export function schedulePeriodOf(kind: ScheduleFrequency): SchedulePeriod {
  return kind === "weekly" || kind === "monthly" ? kind : "daily";
}

/** Keep the selected rule representation intact when reopening a tool-created task. */
export function scheduleRuleKind(draft: Pick<EnterpriseScheduleDraft, "frequencyMode" | "period" | "customFrequency" | "customExpression">): ScheduleFrequency {
  if (draft.frequencyMode === "custom" && draft.customExpression !== undefined) {
    try { return parseScheduleExpression(draft.customExpression).rule.kind; } catch { return draft.customFrequency; }
  }
  return draft.frequencyMode === "custom" ? draft.customFrequency : draft.frequencyMode === "period" ? draft.period : draft.frequencyMode;
}

export function patchScheduleFrequencyMode(
  mode: ScheduleFrequencyMode,
  draft: EnterpriseScheduleDraft
): Partial<EnterpriseScheduleDraft> {
  const next: Partial<EnterpriseScheduleDraft> = { frequencyMode: mode, period: draft.period,
    frequency: mode === "period" ? draft.period : mode === "custom" ? draft.customFrequency : mode };
  try {
    const expression = scheduleExpressionFromDraft(draft);
    if (mode === "custom") next.customExpression = formatScheduleExpression(expression);
    if (draft.frequencyMode === "custom" && mode !== "custom") {
      const rule = expression.rule;
      if ("time" in rule) next.time = rule.time;
      if ("weekdays" in rule) next.weekdays = [...rule.weekdays];
      if (rule.kind === "monthly") next.monthDay = rule.day;
      if (rule.kind === "interval") next.intervalHours = rule.everyHours;
      if (rule.kind === "once") next.onceDate = rule.date;
      if (mode === "period" && (rule.kind === "daily" || rule.kind === "weekly" || rule.kind === "monthly")) {
        next.period = rule.kind; next.frequency = rule.kind;
      }
    }
    // Keep hidden constraints when switching to a simpler editor; counts are owned by the catalog.
    Object.assign(next, { maxRuns: expression.maxRuns, timeZone: expression.timeZone,
      activeFrom: expression.activeFrom ?? "", activeUntil: expression.activeUntil ?? "" });
  } catch {
    if (mode === "custom") next.customExpression = scheduleExpressionTextFromDraft(draft);
  }
  return next;
}

export function patchSchedulePeriod(
  period: SchedulePeriod,
  weekdays: number[]
): Pick<EnterpriseScheduleDraft, "frequencyMode" | "period" | "frequency" | "weekdays"> {
  return {
    frequencyMode: "period",
    period,
    frequency: period,
    weekdays: period === "weekly" && weekdays.length === 7 ? [1] : weekdays
  };
}

export interface EnterpriseScheduleDraft {
  name: string;
  prompt: string;
  projectId: string | null;
  attachments: EnterpriseScheduleAttachment[];
  instanceId: string;
  engineId: string;
  modelPresetId: string | null;
  model: string | null;
  frequencyMode: ScheduleFrequencyMode;
  period: SchedulePeriod;
  /** Mirrors `scheduleRuleKind` so older call sites keep a single backend kind. */
  frequency: ScheduleFrequency;
  time: string;
  weekdays: number[];
  monthDay: number;
  intervalHours: number;
  customFrequency: CustomScheduleFrequency;
  /** Optional for compatibility with previously saved form-return drafts. */
  customExpression?: string;
  maxRuns?: number | null;
  everySeconds: number;
  cronExpression: string;
  at: string;
  onceDate: string;
  activeFrom: string;
  activeUntil: string;
  timeZone: string;
  pushIm: boolean;
  /** The single connected channel this task delivers to; null until one is resolved. */
  pushChannel: string | null;
}

export interface EnterpriseScheduleTemplate {
  id: string;
  nameKey: ScheduleMessageKey;
  summaryKey: ScheduleMessageKey;
  promptKey: ScheduleMessageKey;
  frequency: SchedulePeriod;
  time: string;
  weekdays?: number[];
  monthDay?: number;
}

export const ENTERPRISE_SCHEDULE_TEMPLATES: EnterpriseScheduleTemplate[] = [
  { id: "sales", nameKey: "templateSalesName", summaryKey: "templateSalesSummary", promptKey: "templateSalesPrompt", frequency: "daily", time: "18:30" },
  { id: "service", nameKey: "templateServiceName", summaryKey: "templateServiceSummary", promptKey: "templateServicePrompt", frequency: "daily", time: "17:30" },
  { id: "weekly", nameKey: "templateWeeklyName", summaryKey: "templateWeeklySummary", promptKey: "templateWeeklyPrompt", frequency: "weekly", time: "16:00", weekdays: [5] },
  { id: "compliance", nameKey: "templateComplianceName", summaryKey: "templateComplianceSummary", promptKey: "templateCompliancePrompt", frequency: "weekly", time: "09:00", weekdays: [1] },
  { id: "onboarding", nameKey: "templateOnboardingName", summaryKey: "templateOnboardingSummary", promptKey: "templateOnboardingPrompt", frequency: "weekly", time: "15:00", weekdays: [5] },
  { id: "stock", nameKey: "templateStockName", summaryKey: "templateStockSummary", promptKey: "templateStockPrompt", frequency: "daily", time: "10:00" },
  { id: "meeting", nameKey: "templateMeetingName", summaryKey: "templateMeetingSummary", promptKey: "templateMeetingPrompt", frequency: "daily", time: "19:00" },
  { id: "interview", nameKey: "templateInterviewName", summaryKey: "templateInterviewSummary", promptKey: "templateInterviewPrompt", frequency: "daily", time: "18:00" },
  { id: "patrol", nameKey: "templatePatrolName", summaryKey: "templatePatrolSummary", promptKey: "templatePatrolPrompt", frequency: "weekly", time: "17:00", weekdays: [5] },
  { id: "competitor", nameKey: "templateCompetitorName", summaryKey: "templateCompetitorSummary", promptKey: "templateCompetitorPrompt", frequency: "weekly", time: "11:00", weekdays: [5] },
  { id: "contract", nameKey: "templateContractName", summaryKey: "templateContractSummary", promptKey: "templateContractPrompt", frequency: "monthly", time: "09:30", monthDay: 1 },
  { id: "restock", nameKey: "templateRestockName", summaryKey: "templateRestockSummary", promptKey: "templateRestockPrompt", frequency: "monthly", time: "10:00", monthDay: 1 }
];

export const SCHEDULE_WEEKDAYS = [
  { value: 1, labelKey: "weekday1" },
  { value: 2, labelKey: "weekday2" },
  { value: 3, labelKey: "weekday3" },
  { value: 4, labelKey: "weekday4" },
  { value: 5, labelKey: "weekday5" },
  { value: 6, labelKey: "weekday6" },
  { value: 7, labelKey: "weekday7" }
] as const;

/** Only new tasks follow the system. Saved tasks retain their original zone. */
export function defaultScheduleTimeZone(): string {
  return getSystemTimeZone();
}

export function defaultScheduleDate(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function emptyEnterpriseScheduleDraft(input: {
  instanceId?: string;
  engineId?: string;
} = {}): EnterpriseScheduleDraft {
  return {
    name: "",
    prompt: "",
    projectId: null,
    attachments: [],
    instanceId: input.instanceId ?? "",
    engineId: input.engineId ?? "",
    modelPresetId: null,
    model: null,
    frequencyMode: "period",
    period: "daily",
    frequency: "daily",
    time: "18:30",
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    monthDay: 1,
    intervalHours: 1,
    customFrequency: "every",
    maxRuns: null,
    everySeconds: 60,
    cronExpression: "0 9 * * *",
    at: formatLocalTimestamp(new Date(), defaultScheduleTimeZone()),
    onceDate: defaultScheduleDate(),
    activeFrom: "",
    activeUntil: "",
    timeZone: defaultScheduleTimeZone(),
    pushIm: false,
    pushChannel: null
  };
}

export function scheduleDraftFromTemplate(
  template: EnterpriseScheduleTemplate,
  defaults: { instanceId?: string; engineId?: string } = {},
  t: ScheduleTranslate
): EnterpriseScheduleDraft {
  return {
    ...emptyEnterpriseScheduleDraft(defaults),
    name: t(template.nameKey),
    prompt: t(template.promptKey),
    frequencyMode: scheduleFrequencyModeOf(template.frequency),
    period: schedulePeriodOf(template.frequency),
    frequency: template.frequency,
    time: template.time,
    weekdays: template.weekdays ?? [1, 2, 3, 4, 5, 6, 7],
    monthDay: template.monthDay ?? 1
  };
}

// Imported pre-catalog cron rules can be invalid. Keep their original fields editable.
function formatStoredExpression(value: ScheduleExpression): string {
  try { return formatScheduleExpression(value); }
  catch { return JSON.stringify(value, null, 2); }
}

export function scheduleDraftFromJob(job: EnterpriseScheduleJob): EnterpriseScheduleDraft {
  return {
    name: job.name,
    prompt: job.prompt,
    projectId: job.projectId,
    attachments: job.attachments,
    instanceId: job.instanceId,
    engineId: job.engineId,
    modelPresetId: job.modelPresetId,
    model: job.model,
    frequencyMode: isCustomScheduleFrequency(job.rule.kind) || job.timeZone !== defaultScheduleTimeZone() || job.maxRuns != null ? "custom" : scheduleFrequencyModeOf(job.rule.kind),
    period: schedulePeriodOf(job.rule.kind),
    frequency: job.rule.kind,
    time: "time" in job.rule ? job.rule.time : "18:30",
    weekdays: "weekdays" in job.rule ? job.rule.weekdays : [1, 2, 3, 4, 5, 6, 7],
    monthDay: job.rule.kind === "monthly" ? job.rule.day : 1,
    intervalHours: job.rule.kind === "interval" ? job.rule.everyHours : 1,
    customFrequency: isCustomScheduleFrequency(job.rule.kind) ? job.rule.kind : "every",
    customExpression: formatStoredExpression({ rule: job.rule, timeZone: job.timeZone,
      activeFrom: job.rule.kind === "once" || job.rule.kind === "at" ? null : job.activeFrom,
      activeUntil: job.rule.kind === "once" || job.rule.kind === "at" ? null : job.activeUntil, maxRuns: job.maxRuns ?? null }),
    maxRuns: job.maxRuns ?? null,
    everySeconds: job.rule.kind === "every" ? job.rule.everySeconds : 60,
    cronExpression: job.rule.kind === "cron" ? job.rule.expression : "0 9 * * *",
    at: job.rule.kind === "at" ? job.rule.at : formatLocalTimestamp(new Date(), job.timeZone),
    onceDate: job.rule.kind === "once" ? job.rule.date : defaultScheduleDate(),
    activeFrom: job.activeFrom ?? "",
    activeUntil: job.activeUntil ?? "",
    timeZone: job.timeZone,
    pushIm: job.delivery.enabled,
    pushChannel: job.delivery.channel
  };
}

export function scheduleDefinitionFromDraft(
  draft: EnterpriseScheduleDraft,
  capabilities: EnterpriseScheduleCapabilities | null
): EnterpriseScheduleDefinition {
  const expression = scheduleExpressionFromDraft(draft);
  return {
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    projectId: draft.projectId,
    attachments: draft.attachments,
    instanceId: draft.instanceId,
    engineId: draft.engineId,
    modelMode: draft.model && draft.modelPresetId ? "manual" : "auto",
    modelPresetId: draft.model && draft.modelPresetId ? draft.modelPresetId : null,
    model: draft.model && draft.modelPresetId ? draft.model : null,
    ...expression,
    delivery: deliveryFromDraft(draft, capabilities)
  };
}

/** One parser is shared by the editor, validation, preview, and scheduler. */
export function scheduleExpressionFromDraft(draft: EnterpriseScheduleDraft): ScheduleExpression {
  const defaults = { timeZone: draft.timeZone, activeFrom: draft.activeFrom || null,
    activeUntil: draft.activeUntil || null, maxRuns: draft.maxRuns ?? null };
  if (draft.frequencyMode === "custom" && draft.customExpression !== undefined) {
    return { ...parseScheduleExpression(draft.customExpression, defaults), timeZone: draft.timeZone };
  }
  const rule = ruleFromDraft(draft);
  const once = rule.kind === "once" || rule.kind === "at";
  return { rule, timeZone: draft.timeZone,
    activeFrom: once ? null : defaults.activeFrom, activeUntil: once ? null : defaults.activeUntil,
    maxRuns: draft.maxRuns ?? null };
}

/** Keep malformed restored drafts editable instead of failing during render. */
export function scheduleExpressionTextFromDraft(draft: EnterpriseScheduleDraft): string {
  if (draft.frequencyMode === "custom" && draft.customExpression !== undefined) return draft.customExpression;
  try { return formatScheduleExpression(scheduleExpressionFromDraft(draft)); }
  catch {
    return JSON.stringify({ rule: ruleFromDraft(draft), timeZone: draft.timeZone,
      activeFrom: draft.activeFrom || null, activeUntil: draft.activeUntil || null, maxRuns: draft.maxRuns ?? null }, null, 2);
  }
}

export function scheduleIsManuallyEnded(job: EnterpriseScheduleJob | null): boolean {
  return job?.status === "ended" && job.endReason !== "limit" && job.endReason !== "schedule";
}

/** Runtime counters are never inferred from current concurrency. */
export function scheduleRunTotals(job: EnterpriseScheduleJob, runs: EnterpriseScheduleRun[]) {
  const automatic = runs.filter(run => run.scheduleId === job.id && run.trigger === "scheduled");
  return { started: job.scheduledRunCount ?? automatic.filter(run => run.startedAt !== null).length,
    completed: automatic.filter(run => run.status === "completed").length,
    failed: automatic.filter(run => run.status === "failed").length };
}

export function scheduleJobIsOverdue(job: EnterpriseScheduleJob, now = new Date()): boolean {
  return job.status === "active" && job.runningCount === 0 && job.nextRunAt !== null
    && Date.parse(job.nextRunAt) < now.getTime();
}

/**
 * Resolves the single channel a task delivers to.
 *
 * A channel the employee already chose is never swapped for another one when it stops being
 * connected, so editing a task cannot silently redirect the push. Auto-selection only happens
 * while nothing is chosen yet and exactly one channel is connected.
 */
export function resolveScheduleImTarget(
  capabilities: EnterpriseScheduleCapabilities | null,
  chosen: string | null
): EnterpriseScheduleImTarget | null {
  const targets = capabilities?.imTargets ?? [];
  if (chosen) return targets.find((target) => target.channel === chosen) ?? null;
  return targets.length === 1 ? targets[0]! : null;
}

function deliveryFromDraft(
  draft: EnterpriseScheduleDraft,
  capabilities: EnterpriseScheduleCapabilities | null
): EnterpriseScheduleDelivery {
  const target = draft.pushIm ? resolveScheduleImTarget(capabilities, draft.pushChannel) : null;
  if (!target) return { enabled: false, channel: null, recipientLabel: null };
  return { enabled: true, channel: target.channel, recipientLabel: target.recipientLabel };
}

// Cron hours already use the job's time zone. Only describe unambiguous fixed-time rules.
function formatCronLabel(expression: string, t: ScheduleTranslate): string | null {
  const fields = expression.trim().split(/\s+/u);
  const [minute, hour, day, month, weekday] = fields;
  if (fields.length !== 5 || month !== "*" || !minute || !hour || !day || !weekday) return null;
  if (!/^[0-5]?\d$/u.test(minute) || !/^(?:[01]?\d|2[0-3])$/u.test(hour)) return null;
  const time = hour.padStart(2, "0") + ":" + minute.padStart(2, "0");
  if (weekday === "*") {
    if (day === "*") return t("ruleDaily", { time });
    return /^(?:0?[1-9]|[12]\d|3[01])$/u.test(day) ? t("ruleMonthly", { day: Number(day), time }) : null;
  }
  // Restricted day-of-month and weekday fields can match independently.
  if (day !== "*") return null;
  if (/^[0-7]$/u.test(weekday)) {
    return t("ruleWeekly", { days: weekdayLabel([Number(weekday) || 7], t), time });
  }
  if (!/^[0-6]-[1-7]$/u.test(weekday)) return null;
  const start = Number(weekday[0]), end = Number(weekday[2]);
  if (start >= end) return null;
  if (end - start >= 6) return t("ruleDaily", { time });
  const days = t("weekdayRange", { start: weekdayLabel([start || 7], t), end: weekdayLabel([end], t) });
  return t("ruleWeekly", { days, time });
}

export function scheduleRuleLabel(rule: EnterpriseScheduleRule, t: ScheduleTranslate, timeZone: string): string {
  if (rule.kind === "daily") return t("ruleDaily", { time: rule.time });
  if (rule.kind === "weekly") return t("ruleWeekly", { days: weekdayLabel(rule.weekdays, t), time: rule.time });
  if (rule.kind === "monthly") return t("ruleMonthly", { day: rule.day, time: rule.time });
  if (rule.kind === "interval") return t("ruleInterval", { hours: rule.everyHours, days: weekdayLabel(rule.weekdays, t) });
  if (rule.kind === "every") return t("ruleEvery", { seconds: rule.everySeconds });
  if (rule.kind === "cron") return formatCronLabel(rule.expression, t) ?? t("ruleCron", { expression: rule.expression });
  const onceLabel = (date: string, time: string) => t("ruleOnce", { date: date.replaceAll("-", "/"), time });
  if (rule.kind === "once") return onceLabel(rule.date, rule.time);
  const date = new Date(rule.at);
  if (!Number.isFinite(date.getTime())) return t("ruleAt", { at: rule.at });
  const local = formatLocalTimestamp(date, timeZone);
  return onceLabel(local.slice(0, 10), local.slice(11, 16));
}

export function scheduleRunStatusLabel(status: EnterpriseScheduleRunStatus, t: ScheduleTranslate): string {
  return ({
    triggered: t("statusTriggered"),
    running: t("statusRunning"),
    completed: t("statusCompleted"),
    failed: t("statusFailed"),
    cancelled: t("statusCancelled"),
    skipped: t("statusSkipped")
  } as const)[status];
}

export function scheduleDeliveryStatusLabel(status: EnterpriseScheduleRun["deliveryStatus"], t: ScheduleTranslate): string {
  return ({
    not_requested: t("deliveryNotRequested"),
    pending: t("deliveryPending"),
    delivered: t("deliveryDelivered"),
    failed: t("deliveryFailed"),
    channel_unavailable: t("deliveryChannelUnavailable")
  } as const)[status];
}

export function toggleScheduleWeekday(days: number[], day: number): number[] {
  const values = new Set(days);
  if (values.has(day)) {
    if (values.size === 1) return days;
    values.delete(day);
  } else {
    values.add(day);
  }
  return [...values].sort((left, right) => left - right);
}

function ruleFromDraft(draft: EnterpriseScheduleDraft): EnterpriseScheduleRule {
  const kind = scheduleRuleKind(draft);
  if (kind === "daily") return { kind: "daily", time: draft.time };
  if (kind === "weekly") return { kind: "weekly", time: draft.time, weekdays: draft.weekdays };
  if (kind === "monthly") return { kind: "monthly", time: draft.time, day: draft.monthDay };
  if (kind === "interval") return { kind: "interval", everyHours: draft.intervalHours, weekdays: draft.weekdays };
  if (kind === "every") return { kind, everySeconds: draft.everySeconds };
  if (kind === "cron") return { kind, expression: draft.cronExpression.trim() };
  if (kind === "at") return { kind, at: draft.at.trim() };
  return { kind: "once", date: draft.onceDate, time: draft.time };
}

function weekdayLabel(days: number[], t: ScheduleTranslate): string {
  if (days.length === 7) return t("weekdaysAll");
  return SCHEDULE_WEEKDAYS.filter((item) => days.includes(item.value)).map((item) => t(item.labelKey)).join(" / ");
}
