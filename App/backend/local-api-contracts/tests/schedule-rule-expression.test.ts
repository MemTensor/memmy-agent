import { describe, expect, it } from "vitest";
import { parseScheduleExpression, formatScheduleExpression, previewScheduleExpression, type ScheduleExpression } from "../src/schedules/schedule-rule-expression.js";
import { nextScheduleRunAt } from "../src/schedules/schedule-catalog.js";
import type { EnterpriseScheduleRule } from "../src/schedules/schedules.js";

const now = new Date("2026-11-04T02:00:00.000Z");
const defaults = { timeZone: "Asia/Shanghai", activeFrom: null, activeUntil: null, maxRuns: null };
const expression = (rule: EnterpriseScheduleRule): ScheduleExpression => ({ ...defaults, rule });

describe("data-only custom schedule expressions", () => {
  it("accepts standard Cron with the caller's time zone, date window and execution limit", () => {
    const parsed = parseScheduleExpression("  */7 9-17 * * 1-5  ", { ...defaults, activeUntil: "2026-11-30", maxRuns: 8 });
    expect(parsed).toEqual({ rule: { kind: "cron", expression: "*/7 9-17 * * 1-5" }, ...defaults, activeUntil: "2026-11-30", maxRuns: 8 });
    expect(previewScheduleExpression(parsed, { now })).toHaveLength(5);
  });

  it.each<EnterpriseScheduleRule>([
    { kind: "daily", time: "11:00" },
    { kind: "weekly", time: "11:00", weekdays: [1, 3, 5] },
    { kind: "monthly", time: "11:00", day: 15 },
    { kind: "interval", everyHours: 5, weekdays: [1, 2, 3, 4, 5] },
    { kind: "once", date: "2026-11-05", time: "11:00" },
    { kind: "every", everySeconds: 37 },
    { kind: "cron", expression: "13 11 * * 1,3,5" },
    { kind: "at", at: "2026-11-05T03:00:15.000Z" }
  ])("round-trips and previews the existing $kind rule in JSON", rule => {
    const value = expression(rule);
    const serialized = formatScheduleExpression(value);
    expect(parseScheduleExpression(serialized)).toEqual(value);
    expect(formatScheduleExpression(parseScheduleExpression(serialized))).toBe(serialized);
    const preview = previewScheduleExpression(serialized, { now });
    expect(preview.length).toBe(rule.kind === "once" || rule.kind === "at" ? 1 : 5);
    expect(new Set(preview).size).toBe(preview.length);
    expect(preview.every((item, i) => Date.parse(item) > (i === 0 ? now.getTime() : Date.parse(preview[i - 1]!)))).toBe(true);
  });

  it.each([
    "", "* * * * * *", "not cron", "() => new Date()", "[1,2]", "{", "null",
    JSON.stringify({ rule: { kind: "every", everySeconds: 0 } }),
    JSON.stringify({ rule: { kind: "every", everySeconds: "180" } }),
    JSON.stringify({ rule: { kind: "every", everySeconds: 180, callback: "execute()" } }),
    JSON.stringify({ rule: { kind: "every", everySeconds: 180 }, command: "echo hi" }),
    JSON.stringify({ rule: { kind: "daily", time: "25:00" } }),
    JSON.stringify({ rule: { kind: "weekly", time: "11:00", weekdays: [1, 1] } }),
    JSON.stringify({ rule: { kind: "once", date: "2026-02-30", time: "11:00" } }),
    JSON.stringify({ rule: { kind: "every", everySeconds: 180 }, timeZone: "invalid-zone" }),
    JSON.stringify({ rule: { kind: "every", everySeconds: 180 }, activeFrom: "2026-12-01", activeUntil: "2026-11-01" }),
    JSON.stringify({ rule: { kind: "every", everySeconds: 180 }, maxRuns: 0 }),
    JSON.stringify({ rule: { kind: "every", everySeconds: 180 }, maxRuns: 2.5 })
  ])("rejects invalid configuration without interpreting code: %s", text => {
    expect(() => parseScheduleExpression(text, defaults)).toThrow();
  });

  it.each<EnterpriseScheduleRule>([
    { kind: "once", date: "2026-11-05", time: "11:00" },
    { kind: "at", at: "2026-11-05T03:00:00.000Z" }
  ])("rejects an ignored date window for the one-time $kind configuration", rule => {
    for (const window of [{ activeFrom: "2026-11-04" }, { activeUntil: "2026-11-06" }]) {
      const value = { ...expression(rule), ...window };
      expect(() => parseScheduleExpression(JSON.stringify(value))).toThrow("one-time schedule uses its own execution date and time");
      expect(() => formatScheduleExpression(value)).toThrow("activeFrom and activeUntil must be null");
    }
    expect(parseScheduleExpression(JSON.stringify(expression(rule)))).toEqual(expression(rule));
  });

  it("previews the remaining automatic count and treats null as unlimited", () => {
    const value = { ...expression({ kind: "every", everySeconds: 42 }), maxRuns: 4 };
    expect(previewScheduleExpression(value, { now, scheduledRunCount: 2 })).toHaveLength(2);
    expect(previewScheduleExpression(value, { now, scheduledRunCount: 4 })).toEqual([]);
    expect(previewScheduleExpression({ ...value, maxRuns: null }, { now, scheduledRunCount: 100 })).toHaveLength(5);
  });

  it("uses the scheduler's real anchor and accepted-start spacing", () => {
    const value = expression({ kind: "every", everySeconds: 180 });
    const anchor = new Date("2026-11-03T12:18:45.953Z");
    const after = new Date("2026-11-03T12:39:52.698Z");
    const lastScheduledStartAt = "2026-11-03T12:39:45.769Z";
    const next = nextScheduleRunAt({ ...value, after, anchor, lastScheduledStartAt });
    const preview = previewScheduleExpression(value, { now: after, anchor, lastScheduledStartAt });
    expect(preview[0]).toBe(next);
    expect(preview[0]).toBe("2026-11-03T20:42:45.769+08:00");
    expect(preview[1]).toBe("2026-11-03T20:45:45.769+08:00");
  });

  it("shows past one-time rules as exhausted and never repeats an exact timestamp", () => {
    expect(previewScheduleExpression(expression({ kind: "at", at: "2026-11-04T01:00:00.000Z" }), { now })).toEqual([]);
    expect(previewScheduleExpression(expression({ kind: "once", date: "2026-11-04", time: "09:00" }), { now })).toEqual([]);
    expect(previewScheduleExpression(expression({ kind: "at", at: "2026-11-04T03:00:00.000Z" }), { now })).toEqual(["2026-11-04T11:00:00.000+08:00"]);
  });
});
