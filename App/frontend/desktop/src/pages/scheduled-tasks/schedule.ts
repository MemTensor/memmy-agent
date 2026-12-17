import type { TaskSchedule } from "@memmy/local-api-contracts";
import type { I18nContextValue } from "../../i18n/i18n-provider.js";

export const frequencies = ["daily", "weekdays", "once", "interval", "custom"] as const;
export const units = { days: 86400000, hours: 3600000, minutes: 60000, seconds: 1000 };
export type Unit = keyof typeof units;
export type Frequency = typeof frequencies[number];

export function localDateTime(ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(ms - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

export function scheduleFields(schedule?: TaskSchedule | null) {
  const cron = schedule?.kind === "cron" ? schedule : null;
  const match = cron?.expr.match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/);
  const frequency: Frequency = schedule?.kind === "at" ? "once"
    : schedule?.kind === "every" ? "interval"
    : cron && !match ? "custom" : match?.[3] === "1-5" ? "weekdays" : "daily";
  const interval = schedule?.kind === "every" ? schedule.everyMs : units.hours;
  const unit = (Object.keys(units) as Unit[]).find(key => interval % units[key] === 0) ?? "seconds";
  return {
    frequency, unit, amount: interval / units[unit],
    time: match ? `${match[2]!.padStart(2, "0")}:${match[1]!.padStart(2, "0")}` : "09:00",
    at: schedule?.kind === "at" ? localDateTime(schedule.atMs) : "",
    expr: cron?.expr ?? "0 9 * * 1-5",
    tz: cron?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function describeSchedule(schedule: TaskSchedule | null, { language, t }: I18nContextValue): string {
  if (!schedule) return t("schedule.invalidRule");
  if (schedule.kind === "at") return `${t("schedule.once")} · ${scheduleTime(schedule.atMs, language)}`;
  const fields = scheduleFields(schedule);
  if (schedule.kind === "every") {
    return [t("schedule.every"), fields.amount, t(`schedule.${fields.unit}`)].join(language === "zh-CN" ? "" : " ");
  }
  const rule = fields.frequency === "custom" ? schedule.expr : `${t(`schedule.${fields.frequency}`)} ${fields.time}`;
  return schedule.tz ? `${rule} · ${schedule.tz}` : rule;
}

export function scheduleTime(ms: number, language: string): string {
  return new Date(ms).toLocaleString(language, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function readScheduleForm(data: FormData): TaskSchedule {
  const frequency = data.get("frequency");
  if (frequency === "once") return { kind: "at", atMs: Date.parse(String(data.get("at"))) };
  if (frequency === "interval") {
    return { kind: "every", everyMs: Number(data.get("amount")) * units[data.get("unit") as Unit] };
  }
  const [hour, minute] = String(data.get("time")).split(":").map(Number);
  const expr = frequency === "custom" ? String(data.get("expr")).trim()
    : `${minute} ${hour} * * ${frequency === "weekdays" ? "1-5" : "*"}`;
  return { kind: "cron", expr, tz: String(data.get("tz")).trim() };
}
