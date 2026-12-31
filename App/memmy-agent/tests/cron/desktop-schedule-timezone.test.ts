import { expect, it } from "vitest";
import { parseScheduleTimestamp } from "../../src/core/agent-runtime/tools/desktop-schedule-tool.js";
import { CronTool } from "../../src/core/agent-runtime/tools/cron.js";
import { RequestContext } from "../../src/core/agent-runtime/tools/context.js";
import type { CronService } from "../../src/cron/service.js";

it("uses the system zone for desktop schedules even when the general cron service uses a fixed offset", async () => {
  const service = {
    scheduleAccess: async () => ({
      current: () => true, activeTurn: () => true, session: () => ({}),
      controller: {
        listJobs: async () => ({ capabilities: { imTargets: [] } }),
        createJob: async (_owner: string, job: unknown) => ({ job }),
      },
    }),
  } as unknown as CronService;
  const tool = new CronTool(service, "-05:00");
  tool.setContext(new RequestContext({ channel: "websocket", chatId: "chat", metadata: { turn_id: "turn" } }));
  const add = async (tz?: string) => JSON.parse(await tool.execute({ action: "add", message: "brief", cron_expr: "0 9 * * *", tz })).job;
  expect((await add()).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect((await add("America/New_York")).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const custom = JSON.parse(await tool.execute({ action: "add", message: "brief", tz: "Asia/Tokyo",
    schedule_expression: JSON.stringify({ rule: { kind: "daily", time: "09:15" }, timeZone: "America/New_York" }) }));
  expect(custom.job.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
});

it.each(["2026-12-30T16:38:00.123", "2026-12-30T08:38:00.123Z", "2026-12-30T16:38:00.123+08:00"])(
  "normalizes %s without shifting the scheduled instant twice", value => {
    expect(parseScheduleTimestamp(value, "Asia/Shanghai")).toBe("2026-12-30T16:38:00.123+08:00");
  }
);

it("handles fractional offsets and rejects bad or missing wall-clock times", () => {
  expect(parseScheduleTimestamp("2026-01-01T00:00:00Z", "Asia/Kathmandu")).toBe("2026-01-01T05:45:00.000+05:45");
  expect(() => parseScheduleTimestamp("2026-03-08T02:30:00", "America/New_York")).toThrow();
  expect(() => parseScheduleTimestamp("2026-02-30T12:00:00", "Asia/Shanghai")).toThrow();
});
