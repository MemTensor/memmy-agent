import { CronExpressionParser } from "cron-parser";
import type { EnterpriseScheduleRule } from "./schedules.js";

export function nextScheduleRunAt(input: {
  rule: EnterpriseScheduleRule;
  timeZone: string;
  activeFrom: string | null;
  activeUntil: string | null;
  after: Date;
  anchor: Date;
  lastScheduledStartAt?: string | null;
}): string | null {
  const period = scheduleIntervalMs(input.rule);
  const lastStart = input.lastScheduledStartAt ? Date.parse(input.lastScheduledStartAt) : NaN;
  // Elapsed intervals are based on the last accepted automatic start, not a
  // wall-clock grid. Otherwise even normal IPC latency would skip a whole
  // period. A newer explicit rule edit establishes a fresh initial anchor.
  const anchor = period && Number.isFinite(lastStart)
    ? new Date(Math.max(input.anchor.getTime(), lastStart)) : input.anchor;
  const after = input.after;
  // Memmy 1.2.4's tool accepts seconds, a five-field expression, or an exact
  // timestamp. Preserve those values in the same employee book used by the UI.
  if (input.rule.kind === "at") return Date.parse(input.rule.at) > after.getTime() ? input.rule.at : null;
  if (input.rule.kind === "cron") {
    try {
      const cronAfter = input.activeFrom ? new Date(Math.max(after.getTime(), zonedLocalToUtc(input.activeFrom, "00:00", input.timeZone).getTime() - 1)) : after;
      const next = CronExpressionParser.parse(input.rule.expression, { currentDate: cronAfter, tz: input.timeZone }).next().toDate();
      return input.activeUntil && localDate(zonedParts(next, input.timeZone)) > input.activeUntil ? null : next.toISOString();
    } catch { return null; }
  }
  if (input.rule.kind === "every") {
    const step = input.rule.everySeconds * 1000;
    const lower = input.activeFrom ? Math.max(after.getTime(), zonedLocalToUtc(input.activeFrom, "00:00", input.timeZone).getTime() - 1) : after.getTime();
    const index = Math.max(1, Math.floor((lower - anchor.getTime()) / step) + 1);
    const next = new Date(anchor.getTime() + index * step);
    if (!Number.isFinite(next.getTime())) return null;
    return input.activeUntil && localDate(zonedParts(next, input.timeZone)) > input.activeUntil ? null : next.toISOString();
  }
  const from = input.rule.kind === "once" ? null : input.activeFrom;
  const until = input.rule.kind === "once" ? null : input.activeUntil;
  const next = input.rule.kind === "interval"
    ? nextInterval(input.rule, input.timeZone, from, until, after, anchor)
    : input.rule.kind === "once"
      ? nextOnce(input.rule, input.timeZone, after)
      : input.rule.kind === "monthly"
        ? nextMonthly(input.rule, input.timeZone, from, until, after)
        : nextClock(input.rule, input.timeZone, from, until, after);
  return next ? next.toISOString() : null;
}

const WEEKDAY_INDEX: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Only interval rules use elapsed-time periods; calendar rules keep their named clock times. */
function scheduleIntervalMs(rule: EnterpriseScheduleRule): number | null {
  return rule.kind === "every" ? rule.everySeconds * 1000 : rule.kind === "interval" ? rule.everyHours * 3_600_000 : null;
}

function nextOnce(rule: Extract<EnterpriseScheduleRule, { kind: "once" }>, timeZone: string, after: Date): Date | null {
  const candidate = zonedLocalToUtc(rule.date, rule.time, timeZone);
  return candidate.getTime() > after.getTime() ? candidate : null;
}

function nextClock(
  rule: Extract<EnterpriseScheduleRule, { kind: "daily" | "weekly" }>,
  timeZone: string,
  from: string | null,
  until: string | null,
  after: Date
): Date | null {
  let date = localDate(zonedParts(after, timeZone));
  if (from && date < from) date = from;
  for (let step = 0; step < 800; step += 1) {
    if (until && date > until) return null;
    const weekday = zonedParts(zonedLocalToUtc(date, "12:00", timeZone), timeZone).weekday;
    const allowed = rule.kind === "daily" || rule.weekdays.includes(weekday);
    const candidate = zonedLocalToUtc(date, rule.time, timeZone);
    if (allowed && candidate.getTime() > after.getTime()) return candidate;
    date = addCalendarDays(date, 1);
  }
  return null;
}

function nextMonthly(
  rule: Extract<EnterpriseScheduleRule, { kind: "monthly" }>,
  timeZone: string,
  from: string | null,
  until: string | null,
  after: Date
): Date | null {
  const start = zonedParts(after, timeZone);
  let year = start.year;
  let month = start.month;
  if (from) {
    const [fromYear, fromMonth] = from.split("-").map(Number);
    if ((fromYear ?? year) > year || ((fromYear ?? year) === year && (fromMonth ?? month) > month)) {
      year = fromYear ?? year;
      month = fromMonth ?? month;
    }
  }
  for (let step = 0; step < 240; step += 1) {
    if (rule.day <= daysInMonth(year, month)) {
      const date = `${year}-${pad(month)}-${pad(rule.day)}`;
      if (until && date > until) return null;
      const candidate = zonedLocalToUtc(date, rule.time, timeZone);
      if ((!from || date >= from) && candidate.getTime() > after.getTime()) return candidate;
    } else if (until && `${year}-${pad(month)}-01` > until) return null;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return null;
}

function nextInterval(
  rule: Extract<EnterpriseScheduleRule, { kind: "interval" }>,
  timeZone: string,
  from: string | null,
  until: string | null,
  after: Date,
  anchor: Date
): Date | null {
  const stepMs = rule.everyHours * 3_600_000;
  let index = after.getTime() < anchor.getTime() ? 0 : Math.floor((after.getTime() - anchor.getTime()) / stepMs) + 1;
  for (let step = 0; step < 10_000; step += 1) {
    const instant = new Date(anchor.getTime() + index * stepMs);
    index += 1;
    const parts = zonedParts(instant, timeZone);
    const date = localDate(parts);
    if (until && date > until) return null;
    if (instant.getTime() <= after.getTime()) continue;
    if (!rule.weekdays.includes(parts.weekday)) continue;
    if (from && date < from) continue;
    return instant;
  }
  return null;
}

function localDate(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function addCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days)).toISOString().slice(0, 10);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function zonedParts(instant: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = Number(read("hour"));
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    hour: hour === 24 ? 0 : hour,
    minute: Number(read("minute")),
    second: Number(read("second")),
    weekday: WEEKDAY_INDEX[read("weekday")] ?? 1
  };
}

function zonedLocalToUtc(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  let utc = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, 0);
  const offset = zoneOffsetMs(new Date(utc), timeZone);
  utc -= offset;
  const corrected = zoneOffsetMs(new Date(utc), timeZone);
  if (corrected !== offset) utc -= corrected - offset;
  return new Date(utc);
}

function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = zonedParts(instant, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instant.getTime();
}
