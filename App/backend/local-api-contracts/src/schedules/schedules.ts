import { z } from "zod";
import { CronExpressionParser } from "cron-parser";

const TimeOfDaySchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).refine(isValidLocalDate, "A valid local date is required.");
const WeekdaySchema = z.number().int().min(1).max(7);

const UniqueWeekdaysSchema = z.array(WeekdaySchema).min(1).max(7).superRefine((days, context) => {
  if (new Set(days).size !== days.length) {
    context.addIssue({ code: "custom", message: "Weekdays must be unique." });
  }
});

export const EnterpriseScheduleRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("daily"), time: TimeOfDaySchema }).strict(),
  z.object({ kind: z.literal("weekly"), time: TimeOfDaySchema, weekdays: UniqueWeekdaysSchema }).strict(),
  z.object({ kind: z.literal("monthly"), time: TimeOfDaySchema, day: z.number().int().min(1).max(31) }).strict(),
  z.object({ kind: z.literal("interval"), everyHours: z.number().int().min(1).max(720), weekdays: UniqueWeekdaysSchema }).strict(),
  z.object({ kind: z.literal("once"), date: LocalDateSchema, time: TimeOfDaySchema }).strict(),
  z.object({ kind: z.literal("every"), everySeconds: z.number().int().positive().max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)) }).strict(),
  z.object({ kind: z.literal("cron"), expression: z.string().trim().max(256).refine(value => {
    if (value.split(/\s+/u).length !== 5) return false;
    try { CronExpressionParser.parse(value); return true; } catch { return false; }
  }, "A valid five-field cron expression is required.") }).strict(),
  z.object({ kind: z.literal("at"), at: z.string().datetime() }).strict()
]);

export const EnterpriseScheduleAttachmentSchema = z.object({
  reference: z.string().min(1),
  name: z.string().min(1),
  mime: z.string().min(1),
  bytes: z.number().int().nonnegative()
}).strict();

export const EnterpriseScheduleDeliverySchema = z.object({
  enabled: z.boolean(),
  channel: z.string().min(1).nullable(),
  recipientLabel: z.string().min(1).nullable()
}).strict().superRefine((delivery, context) => {
  if (delivery.enabled && !delivery.channel) {
    context.addIssue({ code: "custom", path: ["channel"], message: "Enabled delivery requires a channel." });
  }
});

export const EnterpriseScheduleDefinitionSchema = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(20_000),
  projectId: z.string().min(1).nullable(),
  attachments: z.array(EnterpriseScheduleAttachmentSchema).max(10),
  instanceId: z.string().min(1),
  engineId: z.string().min(1),
  modelMode: z.enum(["auto", "manual"]),
  modelPresetId: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  rule: EnterpriseScheduleRuleSchema,
  timeZone: z.string().min(1).refine(isValidTimeZone, "A valid IANA time zone is required."),
  activeFrom: LocalDateSchema.nullable(),
  activeUntil: LocalDateSchema.nullable(),
  /** Null or absent means no automatic execution limit. Manual runs never consume it. */
  maxRuns: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  delivery: EnterpriseScheduleDeliverySchema
}).strict().superRefine((definition, context) => {
  const references = definition.attachments.map((attachment) => attachment.reference);
  if (new Set(references).size !== references.length) {
    context.addIssue({ code: "custom", path: ["attachments"], message: "Attachment references must be unique." });
  }
  if (
    definition.activeFrom
    && definition.activeUntil
    && definition.activeUntil < definition.activeFrom
  ) {
    context.addIssue({ code: "custom", path: ["activeUntil"], message: "The active end date must not precede the start date." });
  }
  const manual = definition.modelMode === "manual";
  if (manual && (!definition.model || !definition.modelPresetId)) {
    context.addIssue({ code: "custom", path: ["model"], message: "A manual model selection requires a preset and model id." });
  }
  if (!manual && (definition.model || definition.modelPresetId)) {
    context.addIssue({ code: "custom", path: ["modelMode"], message: "Auto mode does not store a model." });
  }
});

export const EnterpriseScheduleSourceSchema = z.object({
  kind: z.enum(["desktop", "im"]),
  channel: z.string().min(1).nullable(),
  actorLabel: z.string().min(1).nullable()
}).strict();

export const EnterpriseScheduleJobStatusSchema = z.enum(["active", "paused", "running", "ended"]);

export const EnterpriseScheduleJobSchema = EnterpriseScheduleDefinitionSchema.safeExtend({
  // Legacy CLI jobs can predate the editor's limits or need a rule repaired.
  // Only new definitions are validated against the stricter write schema.
  name: z.string(),
  prompt: z.string(),
  rule: z.union([EnterpriseScheduleRuleSchema, z.object({ kind: z.literal("cron"), expression: z.string() }),
    z.object({ kind: z.literal("every"), everySeconds: z.number() }), z.object({ kind: z.literal("at"), at: z.string() })]),
  system: z.boolean().optional(),
  id: z.string().min(1),
  version: z.number().int().positive(),
  status: EnterpriseScheduleJobStatusSchema,
  runningCount: z.number().int().nonnegative(),
  /** Actual scheduled starts accepted by the executor; independent of in-flight concurrency. */
  scheduledRunCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  lastScheduledStartAt: z.string().datetime().nullable().optional(),
  endReason: z.enum(["manual", "limit", "schedule"]).nullable().optional(),
  /** Creation or explicit rule-edit time; initial interval baseline shared with previews. */
  anchorAt: z.string().datetime().optional(),
  nextRunAt: z.string().datetime().nullable(),
  source: EnterpriseScheduleSourceSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict();

/** A personal IM channel the employee has connected and can therefore deliver a schedule to. */
export const EnterpriseScheduleImTargetSchema = z.object({
  channel: z.string().min(1),
  recipientLabel: z.string().min(1)
}).strict();

export const EnterpriseScheduleCapabilitiesSchema = z.object({
  imBound: z.boolean(),
  /** Auto-selected target when exactly one channel is connected; null when the employee must choose. */
  imChannel: z.string().min(1).nullable(),
  imRecipientLabel: z.string().min(1).nullable(),
  /** Every connected channel; delivery must name one of these and never fans out to several. */
  imTargets: z.array(EnterpriseScheduleImTargetSchema).default([])
}).strict().superRefine((capabilities, context) => {
  if (capabilities.imBound && capabilities.imTargets.length === 0) {
    context.addIssue({ code: "custom", path: ["imTargets"], message: "A bound IM integration requires a connected target." });
  }
  if (!capabilities.imBound && capabilities.imTargets.length > 0) {
    context.addIssue({ code: "custom", path: ["imBound"], message: "Connected IM targets require a bound integration." });
  }
  if (capabilities.imChannel && !capabilities.imTargets.some((target) => target.channel === capabilities.imChannel)) {
    context.addIssue({ code: "custom", path: ["imChannel"], message: "The auto-selected channel must be a connected target." });
  }
});

export const EnterpriseScheduleRunStatusSchema = z.enum([
  "triggered",
  "running",
  "completed",
  "failed",
  "cancelled",
  "skipped"
]);

export const EnterpriseScheduleRunArtifactSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["file", "image", "link"]),
  url: z.string().min(1)
}).strict();

export const EnterpriseScheduleRunSchema = z.object({
  id: z.string().min(1),
  scheduleId: z.string().min(1),
  scheduleName: z.string().min(1),
  status: EnterpriseScheduleRunStatusSchema,
  trigger: z.enum(["scheduled", "manual", "im"]),
  triggeredAt: z.string().datetime(),
  /** Original due slot; triggeredAt remains the actual dispatch time. Null for manual runs. */
  scheduledAt: z.string().datetime().nullable().optional(),
  /** One-based automatic start number; null for manual or rejected starts. */
  ordinal: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  errorCode: z.string().min(1).nullable(),
  errorMessage: z.string().min(1).nullable(),
  artifacts: z.array(EnterpriseScheduleRunArtifactSchema),
  sessionKey: z.string().min(1).nullable(),
  engineRunId: z.string().min(1).nullable(),
  summary: z.string().nullable(),
  /** pending means a connected channel still needs the summary pushed. */
  deliveryStatus: z.enum(["not_requested", "pending", "channel_unavailable", "delivered", "failed"]),
  /** Why the push failed; the run itself keeps its own status. */
  deliveryError: z.string().min(1).nullable().optional()
}).strict().superRefine((run, context) => {
  if (run.status === "failed" && !run.errorMessage) {
    context.addIssue({ code: "custom", path: ["errorMessage"], message: "Failed runs require an error message." });
  }
  if (["completed", "failed", "cancelled", "skipped"].includes(run.status) && !run.finishedAt) {
    context.addIssue({ code: "custom", path: ["finishedAt"], message: "Terminal runs require a finish time." });
  }
});

export const EnterpriseScheduleBatchInputSchema = z.object({
  action: z.enum(["pause", "resume", "end", "delete"]),
  jobs: z.array(z.object({ id: z.string().min(1), expectedVersion: z.number().int().positive() }).strict()).min(1),
  idempotencyKey: z.string().uuid()
}).strict().superRefine((input, context) => {
  const ids = input.jobs.map((job) => job.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["jobs"], message: "Batch schedule IDs must be unique." });
  }
});

export type EnterpriseScheduleSource = z.infer<typeof EnterpriseScheduleSourceSchema>;
export type EnterpriseScheduleRule = z.infer<typeof EnterpriseScheduleRuleSchema>;
export type EnterpriseScheduleAttachment = z.infer<typeof EnterpriseScheduleAttachmentSchema>;
export type EnterpriseScheduleImTarget = z.infer<typeof EnterpriseScheduleImTargetSchema>;
export type EnterpriseScheduleDelivery = z.infer<typeof EnterpriseScheduleDeliverySchema>;
export type EnterpriseScheduleDefinition = z.infer<typeof EnterpriseScheduleDefinitionSchema>;
export type EnterpriseScheduleJob = z.infer<typeof EnterpriseScheduleJobSchema>;
export type EnterpriseScheduleCapabilities = z.infer<typeof EnterpriseScheduleCapabilitiesSchema>;
export type EnterpriseScheduleRunStatus = z.infer<typeof EnterpriseScheduleRunStatusSchema>;
export type EnterpriseScheduleRun = z.infer<typeof EnterpriseScheduleRunSchema>;
export type EnterpriseScheduleBatchInput = z.infer<typeof EnterpriseScheduleBatchInputSchema>;

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function isValidLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year
    && candidate.getUTCMonth() === month - 1
    && candidate.getUTCDate() === day;
}
