import { z } from "zod";
import {
  EnterpriseScheduleBatchInputSchema, EnterpriseScheduleCapabilitiesSchema,
  EnterpriseScheduleDefinitionSchema, EnterpriseScheduleJobSchema, EnterpriseScheduleRunSchema,
} from "./schedules/schedules.js";

export * from "./schedules/schedules.js";
export * from "./schedules/schedule-rule-expression.js";
export * from "./schedules/schedule-catalog.js";
export * from "./schedules/schedule-artifacts.js";

const target = z.strictObject({ id: z.string().min(1), expectedVersion: z.number().int().positive() });
export const ScheduledTaskMutationSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"), target: target.nullable(), definition: EnterpriseScheduleDefinitionSchema,
    language: z.enum(["zh-CN", "en-US"]), idempotencyKey: z.string().uuid(),
  }),
  z.strictObject({ action: z.literal("run"), target, idempotencyKey: z.string().uuid().optional() }),
  z.strictObject({ action: z.literal("batch"), input: EnterpriseScheduleBatchInputSchema }),
]);

export const ScheduledTaskListSchema = z.object({
  revision: z.number().optional(),
  hasNext: z.boolean().optional(),
  affectedIds: z.array(z.string()).optional(),
  retainedRunIds: z.array(z.string()).optional(),
  cancellationFailures: z.array(z.object({ scheduleId: z.string(), message: z.string() })).optional(),
  // Pre-catalog CLI records remain visible for repair without weakening new writes.
  jobs: z.array(EnterpriseScheduleJobSchema.safeExtend({
    name: z.string(), prompt: z.string(),
    rule: z.union([EnterpriseScheduleJobSchema.shape.rule, z.object({ kind: z.literal("cron"), expression: z.string() }),
      z.object({ kind: z.literal("every"), everySeconds: z.number() }), z.object({ kind: z.literal("at"), at: z.string() })]),
  })),
  runs: z.array(EnterpriseScheduleRunSchema),
  capabilities: EnterpriseScheduleCapabilitiesSchema,
  runId: z.string().optional(),
});

export type ScheduledTaskSnapshot = z.infer<typeof ScheduledTaskListSchema>;
export type ScheduledTaskMutation = z.infer<typeof ScheduledTaskMutationSchema>;
