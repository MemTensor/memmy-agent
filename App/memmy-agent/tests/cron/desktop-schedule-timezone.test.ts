import { expect, it } from "vitest";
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
  expect((await add("America/New_York")).timeZone).toBe("America/New_York");
});
