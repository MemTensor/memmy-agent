import { z } from "zod";
import { EnterpriseScheduleDefinitionSchema, EnterpriseScheduleRuleSchema, type EnterpriseScheduleRule } from "./schedules.js";
import { nextScheduleRunAt } from "./schedule-catalog.js";

/** Data-only configuration accepted by the custom schedule editor and cron tool. */
export interface ScheduleExpression {
  rule: EnterpriseScheduleRule;
  timeZone: string;
  activeFrom: string | null;
  activeUntil: string | null;
  maxRuns: number | null;
}
export type ScheduleExpressionDefaults = Partial<Omit<ScheduleExpression, "rule">>;

const ExpressionSchema = z.object({
  rule: EnterpriseScheduleRuleSchema,
  timeZone: EnterpriseScheduleDefinitionSchema.shape.timeZone,
  activeFrom: EnterpriseScheduleDefinitionSchema.shape.activeFrom,
  activeUntil: EnterpriseScheduleDefinitionSchema.shape.activeUntil,
  maxRuns: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable()
}).strict().superRefine((value, context) => {
  if ((value.rule.kind === "once" || value.rule.kind === "at") && (value.activeFrom !== null || value.activeUntil !== null)) {
    context.addIssue({ code: "custom", path: [value.activeFrom !== null ? "activeFrom" : "activeUntil"],
      message: "A one-time schedule uses its own execution date and time; activeFrom and activeUntil must be null." });
  }
  if (value.activeFrom && value.activeUntil && value.activeUntil < value.activeFrom) {
    context.addIssue({ code: "custom", path: ["activeUntil"], message: "The active end date must not precede the start date." });
  }
});

function configuration(value: unknown, defaults: ScheduleExpressionDefaults = {}): ScheduleExpression {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A JSON schedule object is required.");
  const parsed = ExpressionSchema.safeParse({
    timeZone: defaults.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    activeFrom: defaults.activeFrom ?? null,
    activeUntil: defaults.activeUntil ?? null,
    maxRuns: defaults.maxRuns ?? null,
    ...value
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
  }
  return parsed.data;
}

/** Accept exactly a five-field Cron expression or a strict JSON configuration; never execute code. */
export function parseScheduleExpression(text: string, defaults: ScheduleExpressionDefaults = {}): ScheduleExpression {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Enter a five-field Cron expression or a JSON schedule object.");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { throw new Error("The schedule JSON is invalid."); }
    return configuration(value, defaults);
  }
  return configuration({ rule: { kind: "cron", expression: trimmed } }, defaults);
}

/** Stable field ordering makes switching editor modes lossless and reviewable. */
export function formatScheduleExpression(value: ScheduleExpression): string {
  const parsed = configuration(value);
  return JSON.stringify({
    rule: parsed.rule,
    timeZone: parsed.timeZone,
    activeFrom: parsed.activeFrom,
    activeUntil: parsed.activeUntil,
    maxRuns: parsed.maxRuns
  }, null, 2);
}

/** Preview with the same clock and interval spacing used by the persisted scheduler. */
export function previewScheduleExpression(value: string | ScheduleExpression, options: {
  now?: Date;
  anchor?: Date;
  scheduledRunCount?: number;
  lastScheduledStartAt?: string | null;
  limit?: number;
  defaults?: ScheduleExpressionDefaults;
} = {}): string[] {
  const parsed = typeof value === "string" ? parseScheduleExpression(value, options.defaults) : configuration(value, options.defaults);
  const now = options.now ?? new Date();
  const anchor = options.anchor ?? now;
  const used = options.scheduledRunCount ?? 0;
  const limit = options.limit ?? 5;
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(anchor.getTime())) throw new Error("A valid preview time and anchor are required.");
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit < 0 || limit > 100) throw new Error("Preview count and execution count must be valid nonnegative integers (preview limit <= 100).");
  const remaining = parsed.maxRuns === null ? limit : Math.min(limit, Math.max(0, parsed.maxRuns - used));
  const results: string[] = [];
  let after = now;
  for (let index = 0; index < remaining; index += 1) {
    const next = nextScheduleRunAt({ ...parsed, after, anchor, lastScheduledStartAt: options.lastScheduledStartAt });
    if (!next || Date.parse(next) <= after.getTime()) break;
    results.push(next);
    if (parsed.rule.kind === "once" || parsed.rule.kind === "at") break;
    after = new Date(next);
  }
  return results;
}
