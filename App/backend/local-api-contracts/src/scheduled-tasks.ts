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
  z.strictObject({ action: z.literal("run"), target }),
  z.strictObject({ action: z.literal("batch"), input: EnterpriseScheduleBatchInputSchema }),
]);

export const ScheduledTaskListSchema = z.object({
  jobs: z.array(EnterpriseScheduleJobSchema),
  runs: z.array(EnterpriseScheduleRunSchema),
  capabilities: EnterpriseScheduleCapabilitiesSchema,
  runId: z.string().optional(),
});

export type ScheduledTaskSnapshot = z.infer<typeof ScheduledTaskListSchema>;
export type ScheduledTaskMutation = z.infer<typeof ScheduledTaskMutationSchema>;
