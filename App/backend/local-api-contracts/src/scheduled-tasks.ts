import { z } from "zod";

const schedule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("at"), atMs: z.number().int() }),
  z.object({ kind: z.literal("every"), everyMs: z.number().positive() }),
  z.object({ kind: z.literal("cron"), expr: z.string(), tz: z.string().nullable() }),
]);

const fields = {
  name: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(100_000),
};
const target = { id: z.string().min(1), updatedAtMs: z.number() };

export const ScheduledTaskMutationSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), ...fields, schedule, language: z.enum(["zh-CN", "en-US"]) }),
  z.strictObject({ action: z.literal("update"), ...target, ...fields, schedule: schedule.optional() }),
  z.strictObject({ action: z.literal("setEnabled"), ...target, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("delete"), ...target }),
]);

export const ScheduledTaskListSchema = z.object({
  jobs: z.array(z.object({
    ...target,
    name: z.string(),
    message: z.string(),
    schedule: schedule.nullable(),
    enabled: z.boolean(),
    system: z.boolean(),
    channel: z.string().nullable(),
    nextRunAtMs: z.number().nullable(),
    lastRunAtMs: z.number().nullable(),
    lastStatus: z.enum(["ok", "error", "skipped"]).nullable(),
  })),
});

export type ScheduledTask = z.infer<typeof ScheduledTaskListSchema>["jobs"][number];
export type TaskSchedule = z.infer<typeof schedule>;
export type ScheduledTaskMutation = z.infer<typeof ScheduledTaskMutationSchema>;
