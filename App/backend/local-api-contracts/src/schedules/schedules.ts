import { z } from "zod";
import { CronExpressionParser } from "cron-parser";

/**
 * Desktop operator contract. Jobs stay on this device for the signed-in employee.
 * Due and manual runs open an Engine Host session. Permission is not a job field;
 * the operator reads the employee global tier when the run starts.
 * IM delivery is pending when the chosen channel is connected, and a disconnected
 * channel never fails the run. A completed run pushes its summary to the employee's
 * own chat on that channel and settles as delivered or failed.
 */
export const ENTERPRISE_SCHEDULE_CONTRACT_STATUS = "desktop-operator" as const;

export const ENTERPRISE_SCHEDULE_ENDPOINTS = {
  jobs: "/api/v1/employee/schedules",
  runs: "/api/v1/employee/schedule-runs",
  job: "/api/v1/employee/schedules/:scheduleId",
  runNow: "/api/v1/employee/schedules/:scheduleId/run",
  batch: "/api/v1/employee/schedules/batch"
} as const;

// Existing books contain UTC (Z) timestamps. New writes include the zone offset.
export const ScheduleTimestampSchema = z.string().datetime({ offset: true })
  .refine(value => Number.isFinite(Date.parse(value)), "Invalid schedule timestamp");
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
  z.object({ kind: z.literal("at"), at: ScheduleTimestampSchema }).strict()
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
  system: z.boolean().optional(),
  id: z.string().min(1),
  version: z.number().int().positive(),
  status: EnterpriseScheduleJobStatusSchema,
  runningCount: z.number().int().nonnegative(),
  /** Actual scheduled starts accepted by the executor; independent of in-flight concurrency. */
  scheduledRunCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  lastScheduledStartAt: ScheduleTimestampSchema.nullable().optional(),
  endReason: z.enum(["manual", "limit", "schedule"]).nullable().optional(),
  /** Creation or explicit rule-edit time; initial interval baseline shared with previews. */
  anchorAt: ScheduleTimestampSchema.optional(),
  nextRunAt: ScheduleTimestampSchema.nullable(),
  source: EnterpriseScheduleSourceSchema,
  createdAt: ScheduleTimestampSchema,
  updatedAt: ScheduleTimestampSchema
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

export const EnterpriseScheduleJobsResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  jobs: z.array(EnterpriseScheduleJobSchema),
  capabilities: EnterpriseScheduleCapabilitiesSchema,
  serverTime: ScheduleTimestampSchema
}).strict().superRefine((snapshot, context) => {
  const ids = snapshot.jobs.map((job) => job.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["jobs"], message: "Schedule IDs must be unique." });
  }
});

export const EnterpriseScheduleCreateInputSchema = EnterpriseScheduleDefinitionSchema.safeExtend({
  idempotencyKey: z.string().uuid(),
  source: EnterpriseScheduleSourceSchema.optional()
}).strict();

export const EnterpriseScheduleRuntimeContextSchema = z.object({
  permissionTier: z.enum(["default", "full_access"]),
  imTargets: z.array(EnterpriseScheduleImTargetSchema).max(12)
}).strict().superRefine((context, issue) => {
  const channels = context.imTargets.map((target) => target.channel);
  if (new Set(channels).size !== channels.length) {
    issue.addIssue({ code: "custom", path: ["imTargets"], message: "Connected IM channels must be unique." });
  }
});

export const EnterpriseScheduleUpdateInputSchema = EnterpriseScheduleDefinitionSchema.safeExtend({
  expectedVersion: z.number().int().positive(),
  idempotencyKey: z.string().uuid()
}).strict();

export const EnterpriseScheduleMutationResultSchema = z.object({
  revision: z.number().int().nonnegative(),
  job: EnterpriseScheduleJobSchema
}).strict();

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
  triggeredAt: ScheduleTimestampSchema,
  /** Original due slot; triggeredAt remains the actual dispatch time. Null for manual runs. */
  scheduledAt: ScheduleTimestampSchema.nullable().optional(),
  /** One-based automatic start number; null for manual or rejected starts. */
  ordinal: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  startedAt: ScheduleTimestampSchema.nullable(),
  finishedAt: ScheduleTimestampSchema.nullable(),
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

export const EnterpriseScheduleRunsResponseSchema = z.object({
  runs: z.array(EnterpriseScheduleRunSchema),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  hasNext: z.boolean(),
  serverTime: ScheduleTimestampSchema
}).strict().superRefine((snapshot, context) => {
  const ids = snapshot.runs.map((run) => run.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["runs"], message: "Run IDs must be unique." });
  }
});

export const EnterpriseScheduleRunNowInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  idempotencyKey: z.string().uuid()
}).strict();

export const EnterpriseScheduleRunNowResultSchema = z.object({
  revision: z.number().int().nonnegative(),
  job: EnterpriseScheduleJobSchema,
  run: EnterpriseScheduleRunSchema
}).strict();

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

export const EnterpriseScheduleBatchResultSchema = z.object({
  revision: z.number().int().nonnegative(),
  affectedIds: z.array(z.string().min(1)).min(1),
  jobs: z.array(EnterpriseScheduleJobSchema),
  retainedRunIds: z.array(z.string().min(1)),
  /** Ending always stops future triggers; failures here describe an in-flight turn that could not be stopped. */
  cancellationFailures: z.array(z.object({ scheduleId: z.string().min(1), message: z.string().min(1) }).strict()).default([])
}).strict();

export type EnterpriseScheduleSource = z.infer<typeof EnterpriseScheduleSourceSchema>;
export type EnterpriseScheduleRule = z.infer<typeof EnterpriseScheduleRuleSchema>;
export type EnterpriseScheduleAttachment = z.infer<typeof EnterpriseScheduleAttachmentSchema>;
export type EnterpriseScheduleImTarget = z.infer<typeof EnterpriseScheduleImTargetSchema>;
export type EnterpriseScheduleDelivery = z.infer<typeof EnterpriseScheduleDeliverySchema>;
export type EnterpriseScheduleDefinition = z.infer<typeof EnterpriseScheduleDefinitionSchema>;
export type EnterpriseScheduleJob = z.infer<typeof EnterpriseScheduleJobSchema>;
export type EnterpriseScheduleCapabilities = z.infer<typeof EnterpriseScheduleCapabilitiesSchema>;
export type EnterpriseScheduleJobsResponse = z.infer<typeof EnterpriseScheduleJobsResponseSchema>;
export type EnterpriseScheduleCreateInput = z.infer<typeof EnterpriseScheduleCreateInputSchema>;
export type EnterpriseScheduleUpdateInput = z.infer<typeof EnterpriseScheduleUpdateInputSchema>;
export type EnterpriseScheduleMutationResult = z.infer<typeof EnterpriseScheduleMutationResultSchema>;
export type EnterpriseScheduleRunStatus = z.infer<typeof EnterpriseScheduleRunStatusSchema>;
export type EnterpriseScheduleRun = z.infer<typeof EnterpriseScheduleRunSchema>;
export type EnterpriseScheduleRunsResponse = z.infer<typeof EnterpriseScheduleRunsResponseSchema>;
export type EnterpriseScheduleRunNowInput = z.infer<typeof EnterpriseScheduleRunNowInputSchema>;
export type EnterpriseScheduleRunNowResult = z.infer<typeof EnterpriseScheduleRunNowResultSchema>;
export type EnterpriseScheduleBatchInput = z.infer<typeof EnterpriseScheduleBatchInputSchema>;
export type EnterpriseScheduleBatchResult = z.infer<typeof EnterpriseScheduleBatchResultSchema>;
export type EnterpriseScheduleRuntimeContext = z.infer<typeof EnterpriseScheduleRuntimeContextSchema>;
export type EnterpriseSchedulePermissionTier = EnterpriseScheduleRuntimeContext["permissionTier"];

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
