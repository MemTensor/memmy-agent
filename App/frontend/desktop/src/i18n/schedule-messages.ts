/**
 * Ported verbatim from MemMate (ClawForce-Desktop) `App/frontend/desktop/src/i18n/schedule-messages.ts`.
 * Adaptation: scoped strictly to the keys used by Ticket 1 (page frame and two-tab shell);
 * additional MemMate keys for list, form/templates, lifecycle/batch, and run details are added in Tickets 3-6.
 */
import { useMemo } from "react";
import { formatMessage, type MessageValues } from "./messages.js";
import { useTranslation } from "./use-translation.js";

export const zhCNScheduleMessages = {
  title: "定时任务",
  viewLabel: "定时任务视图",
  jobsTab: "定时任务",
  runsTab: "运行记录",
  searchPlaceholder: "按名称、提示词或项目搜索",
  refresh: "刷新",
  addFromTemplate: "从模板添加",
  addSchedule: "添加定时任务",
  noMatchingRuns: "还没有匹配的运行记录",
  emptyTitle: "开启你的第一个定时任务吧",
} as const;

export type ScheduleMessageKey = keyof typeof zhCNScheduleMessages;

export const enUSScheduleMessages: Record<ScheduleMessageKey, string> = {
  title: "Scheduled tasks",
  viewLabel: "Scheduled task view",
  jobsTab: "Scheduled tasks",
  runsTab: "Run history",
  searchPlaceholder: "Search by name, prompt, or project",
  refresh: "Refresh",
  addFromTemplate: "Add from template",
  addSchedule: "Add scheduled task",
  noMatchingRuns: "No matching run records",
  emptyTitle: "Create your first scheduled task",
};

export type ScheduleTranslate = (
  key: ScheduleMessageKey,
  values?: MessageValues,
) => string;

export function useScheduleTranslation(): {
  t: ScheduleTranslate;
  language: "zh-CN" | "en-US";
} {
  const { language } = useTranslation();
  return useMemo(() => {
    const catalog =
      language === "en-US" ? enUSScheduleMessages : zhCNScheduleMessages;
    return {
      language,
      t: (key: ScheduleMessageKey, values?: MessageValues) =>
        formatMessage(catalog[key], values),
    };
  }, [language]);
}
