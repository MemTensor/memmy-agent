import { describe, expect, it, vi } from "vitest";
import { enUSScheduleMessages, zhCNScheduleMessages, type ScheduleTranslate } from "../../i18n/schedule-messages.js";
import { formatMessage } from "../../i18n/messages.js";
import type { EnterpriseScheduleJob } from "@memmy/local-api-contracts";
import {
  ENTERPRISE_SCHEDULE_TEMPLATES,
  defaultScheduleTimeZone,
  emptyEnterpriseScheduleDraft,
  patchScheduleFrequencyMode,
  patchSchedulePeriod,
  resolveScheduleImTarget,
  scheduleDefinitionFromDraft,
  scheduleDraftFromJob,
  scheduleDraftFromTemplate,
  scheduleRunStatusLabel,
  scheduleRuleLabel,
  toggleScheduleWeekday
} from "../enterprise-schedule-model.js";

const t: ScheduleTranslate = (key, values) => formatMessage(zhCNScheduleMessages[key], values);

describe("enterprise schedule model", () => {
  it("provides exactly twelve structured templates", () => {
    expect(ENTERPRISE_SCHEDULE_TEMPLATES).toHaveLength(12);
    expect(new Set(ENTERPRISE_SCHEDULE_TEMPLATES.map((template) => template.id)).size).toBe(12);
    expect(ENTERPRISE_SCHEDULE_TEMPLATES.every((template) => t(template.promptKey).length > 10)).toBe(true);
  });

  it.each(ENTERPRISE_SCHEDULE_TEMPLATES)("uses only the current account's role defaults for template $id", (template) => {
    const draft = scheduleDraftFromTemplate(template, { instanceId: "account-role", engineId: "openclaw" }, t);
    expect(draft).toMatchObject({ instanceId: "account-role", engineId: "openclaw", model: null, modelPresetId: null,
      name: t(template.nameKey), prompt: t(template.promptKey), frequency: template.frequency, time: template.time });
    expect(scheduleDraftFromTemplate(template, {}, t)).toMatchObject({ instanceId: "", engineId: "" });
  });

  it("builds the lightweight period, interval and once modes", () => {
    vi.setSystemTime(new Date("2026-09-09T02:00:00.000Z"));
    const base = emptyEnterpriseScheduleDraft({ instanceId: "general", engineId: "memmy" });
    const capabilities = { imBound: true, imChannel: "wecom", imRecipientLabel: "Employee", imTargets: [{ channel: "wecom", recipientLabel: "Employee" }] };
    expect(scheduleDefinitionFromDraft({ ...base, name: "n", prompt: "p" }, capabilities).rule).toEqual({ kind: "daily", time: "18:30" });
    expect(scheduleDefinitionFromDraft({ ...base, name: "n", prompt: "p", ...patchSchedulePeriod("weekly", base.weekdays), weekdays: [1, 5] }, capabilities).rule).toEqual({ kind: "weekly", time: "18:30", weekdays: [1, 5] });
    expect(scheduleDefinitionFromDraft({ ...base, name: "n", prompt: "p", ...patchSchedulePeriod("monthly", base.weekdays), monthDay: 31 }, capabilities).rule).toEqual({ kind: "monthly", time: "18:30", day: 31 });
    expect(scheduleDefinitionFromDraft({ ...base, name: "n", prompt: "p", ...patchScheduleFrequencyMode("interval", base), intervalHours: 6 }, capabilities).rule).toEqual({ kind: "interval", everyHours: 6, weekdays: [1, 2, 3, 4, 5, 6, 7] });
    expect(scheduleDefinitionFromDraft({ ...base, name: "n", prompt: "p", ...patchScheduleFrequencyMode("once", base), onceDate: "2026-09-10", time: "09:15" }, capabilities).rule).toEqual({ kind: "once", date: "2026-09-10", time: "09:15" });
    expect(defaultScheduleTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(emptyEnterpriseScheduleDraft().timeZone).toBe(defaultScheduleTimeZone());
    expect(scheduleDefinitionFromDraft({ ...base, name: "n", prompt: "p", timeZone: "UTC" }, capabilities).timeZone).toBe("UTC");
  });

  it("defaults IM off, preserves a single weekday, and maps authoritative statuses", () => {
    const draft = scheduleDraftFromTemplate(ENTERPRISE_SCHEDULE_TEMPLATES[0]!, { instanceId: "general", engineId: "memmy" }, t);
    expect(draft.instanceId).toBe("general");
    expect(draft.pushIm).toBe(false);
    expect(scheduleDefinitionFromDraft({ ...draft, pushIm: true }, { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] }).delivery.enabled).toBe(false);
    expect(toggleScheduleWeekday([1], 1)).toEqual([1]);
    expect([
      "triggered",
      "running",
      "completed",
      "failed",
      "cancelled",
      "skipped"
    ].map((status) => scheduleRunStatusLabel(status as Parameters<typeof scheduleRunStatusLabel>[0], t))).toEqual(["已触发", "执行中", "已完成", "失败", "已取消", "已跳过"]);
  });

  it("delivers to the only connected channel but never picks one when several are connected", () => {
    const single = { imBound: true, imChannel: "feishu", imRecipientLabel: "Feishu", imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }] };
    const several = {
      imBound: true,
      imChannel: null,
      imRecipientLabel: null,
      imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }, { channel: "dingtalk", recipientLabel: "DingTalk" }]
    };
    const draft = { ...emptyEnterpriseScheduleDraft({ instanceId: "general", engineId: "memmy" }), name: "n", prompt: "p", pushIm: true };

    expect(resolveScheduleImTarget(single, null)).toEqual({ channel: "feishu", recipientLabel: "Feishu" });
    expect(scheduleDefinitionFromDraft(draft, single).delivery).toEqual({ enabled: true, channel: "feishu", recipientLabel: "Feishu" });

    expect(resolveScheduleImTarget(several, null)).toBeNull();
    expect(scheduleDefinitionFromDraft(draft, several).delivery.enabled).toBe(false);
    expect(scheduleDefinitionFromDraft({ ...draft, pushChannel: "dingtalk" }, several).delivery).toEqual({
      enabled: true,
      channel: "dingtalk",
      recipientLabel: "DingTalk"
    });
  });

  it("stops delivering rather than redirecting a task whose chosen channel is gone", () => {
    const capabilities = { imBound: true, imChannel: "feishu", imRecipientLabel: "Feishu", imTargets: [{ channel: "feishu", recipientLabel: "Feishu" }] };
    const draft = {
      ...emptyEnterpriseScheduleDraft({ instanceId: "general", engineId: "memmy" }),
      name: "n",
      prompt: "p",
      pushIm: true,
      pushChannel: "dingtalk"
    };

    expect(resolveScheduleImTarget(capabilities, "dingtalk")).toBeNull();
    expect(scheduleDefinitionFromDraft(draft, capabilities).delivery).toEqual({ enabled: false, channel: null, recipientLabel: null });
  });

  it("keeps the delivery channel of a task it reopens for editing", () => {
    const job: EnterpriseScheduleJob = {
      id: "job-1",
      version: 1,
      status: "active",
      runningCount: 0,
      nextRunAt: null,
      name: "Daily summary",
      prompt: "Summarize the day",
      projectId: null,
      attachments: [],
      instanceId: "general",
      engineId: "openclaw",
      modelMode: "auto",
      modelPresetId: null,
      model: null,
      rule: { kind: "daily", time: "18:30" },
      timeZone: "Asia/Shanghai",
      activeFrom: null,
      activeUntil: null,
      delivery: { enabled: false, channel: null, recipientLabel: null },
      source: { kind: "desktop", channel: null, actorLabel: null },
      createdAt: "2026-09-08T08:00:00.000Z",
      updatedAt: "2026-09-08T08:00:00.000Z"
    };
    const draft = scheduleDraftFromJob({
      ...job,
      delivery: { enabled: true, channel: "dingtalk", recipientLabel: "DingTalk" }
    });

    expect(draft.pushIm).toBe(true);
    expect(draft.pushChannel).toBe("dingtalk");
  });

  it("maps saved daily, weekly, monthly, interval, and once rules through the period UI", () => {
    const baseJob: EnterpriseScheduleJob = {
      id: "job-1",
      version: 1,
      status: "active",
      runningCount: 0,
      nextRunAt: null,
      name: "Legacy",
      prompt: "Keep going",
      projectId: null,
      attachments: [],
      instanceId: "general",
      engineId: "openclaw",
      modelMode: "auto",
      modelPresetId: null,
      model: null,
      rule: { kind: "daily", time: "08:00" },
      timeZone: defaultScheduleTimeZone(),
      activeFrom: "2026-10-01",
      activeUntil: "2026-10-31",
      delivery: { enabled: false, channel: null, recipientLabel: null },
      source: { kind: "desktop", channel: null, actorLabel: null },
      createdAt: "2026-09-08T08:00:00.000Z",
      updatedAt: "2026-09-08T08:00:00.000Z"
    };
    const otherZone = defaultScheduleTimeZone() === "UTC" ? "Asia/Shanghai" : "UTC";
    const daily = scheduleDraftFromJob({ ...baseJob, timeZone: otherZone });
    expect(daily).toMatchObject({ frequencyMode: "custom", period: "daily", frequency: "daily", timeZone: otherZone });
    expect(scheduleDefinitionFromDraft(daily, null).rule).toEqual({ kind: "daily", time: "08:00" });

    const weekly = scheduleDraftFromJob({ ...baseJob, rule: { kind: "weekly", time: "09:00", weekdays: [1, 3] } });
    expect(weekly).toMatchObject({ frequencyMode: "period", period: "weekly" });
    expect(scheduleDefinitionFromDraft(weekly, null).rule).toEqual({ kind: "weekly", time: "09:00", weekdays: [1, 3] });

    const monthly = scheduleDraftFromJob({ ...baseJob, rule: { kind: "monthly", time: "10:00", day: 15 } });
    expect(monthly).toMatchObject({ frequencyMode: "period", period: "monthly", monthDay: 15 });
    expect(scheduleDefinitionFromDraft(monthly, null).rule).toEqual({ kind: "monthly", time: "10:00", day: 15 });

    const interval = scheduleDraftFromJob({ ...baseJob, rule: { kind: "interval", everyHours: 4, weekdays: [1, 2] } });
    expect(interval).toMatchObject({ frequencyMode: "interval", intervalHours: 4, weekdays: [1, 2] });
    expect(scheduleDefinitionFromDraft(interval, null).rule).toEqual({ kind: "interval", everyHours: 4, weekdays: [1, 2] });

    const once = scheduleDraftFromJob({ ...baseJob, rule: { kind: "once", date: "2026-11-02", time: "11:30" } });
    expect(once).toMatchObject({ frequencyMode: "once", onceDate: "2026-11-02" });
    expect(scheduleDefinitionFromDraft({ ...once, activeFrom: "2026-11-01", activeUntil: "2026-11-03" }, null)).toMatchObject({
      rule: { kind: "once", date: "2026-11-02", time: "11:30" },
      activeFrom: null,
      activeUntil: null
    });
    expect(patchSchedulePeriod("weekly", [1, 2, 3, 4, 5, 6, 7]).weekdays).toEqual([1]);
  });
  it.each([
    { rule: { kind: "every", everySeconds: 37 }, label: "每 37 秒" },
    { rule: { kind: "cron", expression: "*/7 8-18 * * 1-5" }, label: "Cron · */7 8-18 * * 1-5" },
    { rule: { kind: "at", at: "2026-11-02T01:02:03.456Z" }, label: "单次 2026/11/01 20:02" }
  ] as const)("reopens and saves tool-created $rule.kind rules without losing precision or timezone", ({ rule, label }) => {
    const definition = scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "general", engineId: "codex" }), name: "Tool task", prompt: "Run this" }, null);
    const job: EnterpriseScheduleJob = { ...definition, rule, maxRuns: 11, scheduledRunCount: 7, timeZone: "America/New_York", id: "tool-job", version: 1, status: "active", runningCount: 0, nextRunAt: null,
      source: { kind: "desktop", channel: null, actorLabel: null }, createdAt: "2026-10-28T00:00:00.000Z", updatedAt: "2026-10-28T00:00:00.000Z" };
    const draft = scheduleDraftFromJob(job);
    expect(draft).toMatchObject({ frequencyMode: "custom", customFrequency: rule.kind, frequency: rule.kind, timeZone: job.timeZone });
    expect(scheduleDefinitionFromDraft({ ...draft, name: "Edited title" }, null)).toMatchObject({ rule, timeZone: job.timeZone, maxRuns: 11 });
    expect(scheduleDefinitionFromDraft({ ...draft, name: "Edited title" }, null)).not.toHaveProperty("scheduledRunCount");
    expect(JSON.parse(draft.customExpression!)).toMatchObject({ rule, timeZone: job.timeZone, maxRuns: 11 });
    expect(scheduleRuleLabel(rule, t, job.timeZone)).toBe(label);
  });

  it.each([
    ["2 20 * * *", "每天 20:02", "Daily at 20:02"],
    ["0 9 * * 1-5", "每周一至周五 09:00", "Every Mon–Fri at 09:00"],
    ["0 9 * * 1", "每周一 09:00", "Every Mon at 09:00"],
    ["0 9 1 * *", "每月 1 日 09:00", "Day 1 of each month at 09:00"],
    ["0 0 * * 0", "每周日 00:00", "Every Sun at 00:00"],
    ["59 23 * * 7", "每周日 23:59", "Every Sun at 23:59"],
    ["0 8 * * 1-7", "每天 08:00", "Daily at 08:00"]
  ])("labels fixed-time Cron %s without converting the hour", (expression, zh, en) => {
    const rule = { kind: "cron", expression } as const;
    const english: ScheduleTranslate = (key, values) => formatMessage(enUSScheduleMessages[key], values);
    expect(scheduleRuleLabel(rule, t, "Asia/Shanghai")).toBe(zh);
    expect(scheduleRuleLabel(rule, english, "America/New_York")).toBe(en);
  });

  it.each(["0 9 1 * 1", "0 9 * 2 *", "0 9,17 * * *", "*/5 * * * *", "0 9 * * 5-1", "0 24 * * *", "0 0 9 * * *"])(
    "keeps unsupported Cron %s verbatim", (expression) => {
      expect(scheduleRuleLabel({ kind: "cron", expression }, t, "Asia/Shanghai")).toBe("Cron · " + expression);
    }
  );

  it("uses the same local date and time for manual, offset and legacy UTC one-time rules", () => {
    const zone = "Asia/Shanghai";
    const manual = scheduleRuleLabel({ kind: "once", date: "2027-01-02", time: "00:05" }, t, zone);
    expect(manual).toBe("单次 2027/01/02 00:05");
    for (const at of ["2027-01-02T00:05:30.000+08:00", "2027-01-01T16:05:30.000Z"]) {
      expect(scheduleRuleLabel({ kind: "at", at }, t, zone)).toBe(manual);
    }
  });

  it("preserves hidden run limits when changing modes and saves a complete custom configuration", () => {
    const base = { ...emptyEnterpriseScheduleDraft(), name: "n", prompt: "p", maxRuns: 9 };
    const custom = { ...base, ...patchScheduleFrequencyMode("custom", base) };
    expect(JSON.parse(custom.customExpression!)).toMatchObject({ rule: { kind: "daily", time: "18:30" }, maxRuns: 9 });
    const configured = { ...custom, customExpression: JSON.stringify({ rule: { kind: "monthly", day: 15, time: "10:10" }, timeZone: "Europe/Berlin", activeFrom: "2026-11-01", activeUntil: "2027-01-31", maxRuns: 3 }) };
    expect(scheduleDefinitionFromDraft(configured, null)).toMatchObject({ rule: { kind: "monthly", day: 15, time: "10:10" }, timeZone: "Europe/Berlin", activeFrom: "2026-11-01", activeUntil: "2027-01-31", maxRuns: 3 });
    const simple = { ...configured, ...patchScheduleFrequencyMode("interval", configured) };
    expect(scheduleDefinitionFromDraft(simple, null)).toMatchObject({ rule: { kind: "interval" }, maxRuns: 3 });
  });

  it("defaults a custom rule without a zone to the system on creation and the saved zone on edit", () => {
    const draft = { ...emptyEnterpriseScheduleDraft(), frequencyMode: "custom" as const,
      customExpression: JSON.stringify({ rule: { kind: "daily", time: "09:00" } }) };
    expect(scheduleDefinitionFromDraft(draft, null).timeZone).toBe(defaultScheduleTimeZone());
    expect(scheduleDefinitionFromDraft({ ...draft, timeZone: "Pacific/Honolulu" }, null).timeZone).toBe("Pacific/Honolulu");
  });

  it("round-trips general JSON weekly rules and hydrates the equivalent simple fields", () => {
    const definition = scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "general", engineId: "codex" }), name: "Weekly", prompt: "Run", frequencyMode: "custom",
      customExpression: JSON.stringify({ rule: { kind: "weekly", weekdays: [2, 4], time: "07:17" }, timeZone: "America/New_York", activeFrom: "2026-11-01", activeUntil: "2027-11-01", maxRuns: 18 }) }, null);
    const job: EnterpriseScheduleJob = { ...definition, id: "weekly", version: 1, status: "active", scheduledRunCount: 5, runningCount: 0, nextRunAt: null,
      source: { kind: "desktop", channel: null, actorLabel: null }, createdAt: "2026-11-04T00:00:00Z", updatedAt: "2026-11-04T00:00:00Z" };
    const reopened = scheduleDraftFromJob(job);
    expect(reopened.frequencyMode).toBe("custom");
    expect(scheduleDefinitionFromDraft({ ...reopened, name: "Renamed" }, null)).toMatchObject({ ...definition, name: "Renamed" });
    const simple = { ...reopened, ...patchScheduleFrequencyMode("period", reopened) };
    expect(simple).toMatchObject({ period: "weekly", weekdays: [2, 4], time: "07:17", maxRuns: 18, timeZone: "America/New_York" });
    expect(scheduleDefinitionFromDraft(simple, null)).toMatchObject({ rule: definition.rule, timeZone: "America/New_York", maxRuns: 18 });
  });

});
