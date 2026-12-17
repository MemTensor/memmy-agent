import { describe, expect, it } from "vitest";
import {
  ENTERPRISE_SCHEDULE_CONTRACT_STATUS,
  EnterpriseScheduleBatchInputSchema,
  EnterpriseScheduleCapabilitiesSchema,
  EnterpriseScheduleDefinitionSchema,
  EnterpriseScheduleJobsResponseSchema,
  EnterpriseScheduleRunSchema
} from "../src/schedules/schedules.js";

const definition = {
  name: "Daily sales brief",
  prompt: "Summarize sales and anomalies.",
  projectId: "project-sales",
  attachments: [{ reference: "/uploads/sales.csv", name: "sales.csv", mime: "text/csv", bytes: 42 }],
  instanceId: "sales",
  engineId: "openclaw",
  modelMode: "auto" as const,
  modelPresetId: null,
  model: null,
  rule: { kind: "weekly" as const, time: "18:30", weekdays: [1, 3, 5] },
  timeZone: "Asia/Shanghai",
  activeFrom: "2026-09-09",
  activeUntil: "2026-12-31",
  delivery: { enabled: true, channel: "wecom", recipientLabel: "Sales group" }
};

describe("enterprise schedule contracts", () => {
  it("marks scheduling as a desktop operator contract", () => {
    expect(ENTERPRISE_SCHEDULE_CONTRACT_STATUS).toBe("desktop-operator");
  });

  it("accepts structured schedules and original tool timing while rejecting invalid ranges", () => {
    expect(EnterpriseScheduleDefinitionSchema.parse(definition).rule).toEqual(definition.rule);
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      rule: { kind: "cron", expression: "0 18 * * *" }
    }).success).toBe(true);
    for (const rule of [{ kind: "cron", expression: "0 0 0 * * *" }, { kind: "cron", expression: "invalid" }, { kind: "every", everySeconds: 0 }, { kind: "at", at: "not-a-date" }]) {
      expect(EnterpriseScheduleDefinitionSchema.safeParse({ ...definition, rule }).success).toBe(false);
    }
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      permissionTier: "default"
    }).success).toBe(false);
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      modelMode: "manual",
      model: null,
      modelPresetId: null
    }).success).toBe(false);
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      activeFrom: "2026-12-31",
      activeUntil: "2026-09-09"
    }).success).toBe(false);
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      timeZone: "Shanghai local time"
    }).success).toBe(false);
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      rule: { kind: "once", date: "2026-09-10", time: "09:15" },
      timeZone: "Asia/Shanghai"
    }).success).toBe(true);
  });

  it("rejects duplicate weekdays, attachments, jobs and batch IDs", () => {
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      rule: { kind: "weekly", time: "18:30", weekdays: [1, 1] }
    }).success).toBe(false);
    expect(EnterpriseScheduleDefinitionSchema.safeParse({
      ...definition,
      attachments: [definition.attachments[0], definition.attachments[0]]
    }).success).toBe(false);
    const job = {
      ...definition,
      id: "schedule-1",
      version: 1,
      status: "active" as const,
      runningCount: 0,
      nextRunAt: "2026-09-10T10:30:00.000Z",
      source: { kind: "desktop" as const, channel: null, actorLabel: "Lee" },
      createdAt: "2026-09-09T10:00:00.000Z",
      updatedAt: "2026-09-09T10:00:00.000Z"
    };
    expect(EnterpriseScheduleJobsResponseSchema.safeParse({
      revision: 1,
      jobs: [job, job],
      capabilities: { imBound: false, imChannel: null, imRecipientLabel: null },
      serverTime: "2026-09-09T10:00:00.000Z"
    }).success).toBe(false);
    expect(EnterpriseScheduleBatchInputSchema.safeParse({
      action: "pause",
      jobs: [{ id: "schedule-1", expectedVersion: 1 }, { id: "schedule-1", expectedVersion: 1 }],
      idempotencyKey: "11111111-1111-4111-8111-111111111111"
    }).success).toBe(false);
  });

  it("keeps IM delivery bound to a channel the employee actually connected", () => {
    expect(EnterpriseScheduleCapabilitiesSchema.parse({ imBound: false, imChannel: null, imRecipientLabel: null }).imTargets).toEqual([]);
    expect(EnterpriseScheduleCapabilitiesSchema.safeParse({
      imBound: true,
      imChannel: null,
      imRecipientLabel: null,
      imTargets: []
    }).success).toBe(false);
    expect(EnterpriseScheduleCapabilitiesSchema.safeParse({
      imBound: false,
      imChannel: null,
      imRecipientLabel: null,
      imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }]
    }).success).toBe(false);
    expect(EnterpriseScheduleCapabilitiesSchema.safeParse({
      imBound: true,
      imChannel: "wecom",
      imRecipientLabel: "WeCom",
      imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }]
    }).success).toBe(false);
    expect(EnterpriseScheduleCapabilitiesSchema.safeParse({
      imBound: true,
      imChannel: null,
      imRecipientLabel: null,
      imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }, { channel: "dingtalk", recipientLabel: "DingTalk" }]
    }).success).toBe(true);
  });

  it("requires authoritative terminal run details", () => {
    const run = {
      id: "run-1",
      scheduleId: "schedule-1",
      scheduleName: "Daily sales brief",
      status: "failed" as const,
      trigger: "scheduled" as const,
      triggeredAt: "2026-09-09T10:00:00.000Z",
      startedAt: "2026-09-09T10:00:01.000Z",
      finishedAt: "2026-09-09T10:00:02.000Z",
      errorCode: "engine_unavailable",
      errorMessage: "Engine unavailable",
      artifacts: [],
      sessionKey: null,
      engineRunId: "engine-run-1",
      summary: null,
      deliveryStatus: "not_requested" as const
    };
    expect(EnterpriseScheduleRunSchema.parse(run)).toEqual(run);
    expect(EnterpriseScheduleRunSchema.safeParse({ ...run, errorMessage: null }).success).toBe(false);
    expect(EnterpriseScheduleRunSchema.safeParse({ ...run, status: "completed", finishedAt: null }).success).toBe(false);
  });
});
