// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type EnterpriseScheduleJob, type EnterpriseScheduleRun } from "@memmy/local-api-contracts";
import { AppProviders, useApiClients } from "../../app/providers.js";
import type { AppClients } from "../../api/client-types.js";
import { useAppState } from "../../state/app-state.js";
import { appActions } from "../../state/app-actions.js";
import { emptyEnterpriseScheduleDraft, scheduleDefinitionFromDraft } from "../enterprise-schedule-model.js";
import { RunDetail, ScheduleSavedSummary, SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const job: EnterpriseScheduleJob = { ...scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "memmy", engineId: "memmy" }), name: "运行核对", prompt: "整理本次结果" }, null),
  rule: { kind: "every", everySeconds: 37 }, maxRuns: 12, scheduledRunCount: 7,
  id: "job", version: 1, status: "active", runningCount: 0, nextRunAt: "2026-11-04T14:00:45.000Z",
  source: { kind: "desktop", channel: null, actorLabel: null }, createdAt: "2026-11-04T13:00:00.000Z", updatedAt: "2026-11-04T13:57:45.000Z" };
const run: EnterpriseScheduleRun = { id: "run", scheduleId: job.id, scheduleName: job.name, trigger: "scheduled", status: "running",
  scheduledAt: "2026-11-04T13:57:45.000Z", ordinal: 7, triggeredAt: "2026-11-04T13:57:45.100Z", startedAt: "2026-11-04T13:57:46.000Z", finishedAt: null,
  summary: null, sessionKey: null, engineRunId: "turn", artifacts: [], errorCode: null, errorMessage: null, deliveryStatus: "not_requested" };

describe("schedule runtime state", () => {
  let root: Root | null = null;
  afterEach(() => { if (root) act(() => root!.unmount()); root = null; document.body.replaceChildren(); window.sessionStorage.clear(); vi.useRealTimers(); });
  async function render(element: ReactNode) { const container = document.createElement("div"); document.body.append(container); root = createRoot(container); await act(async () => root!.render(<AppProviders>{element}</AppProviders>)); return container; }

  it("shows automatic progress independently of current concurrency and flags overdue tasks without inventing a cause", async () => {
    vi.setSystemTime(new Date("2026-11-04T14:09:41.000Z"));
    const container = await render(<ScheduleSavedSummary job={job} runs={[{ ...run, status: "completed", finishedAt: "2026-11-04T13:57:52.000Z" }]} />);
    expect(container.textContent).toContain("自动启动 7 / 12 次");
    expect(container.textContent).toContain("已逾期未执行");
    expect(container.textContent).toContain("8 分 56 秒");
    expect(container.textContent).toContain("原因未记录");
    expect(container.textContent).not.toContain("关机");
    await act(async () => root!.render(<AppProviders><ScheduleSavedSummary job={{ ...job, status: "running", runningCount: 1 }} runs={[run]} /></AppProviders>));
    expect(container.textContent).toContain("自动启动 7 / 12 次");
    expect(container.textContent).toContain("当前运行 1 个");
  });

  it("uses the task timezone consistently in run details", async () => {
    await render(<RunDetail run={run} timeZone="America/New_York" onClose={() => undefined} onOpenSession={() => undefined} />);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("America/New_York");
    expect(dialog.textContent).toContain("08:57:46");
    expect(dialog.textContent).not.toContain("21:57:46");
  });

  it("refreshes an already open run detail by its ID when the authoritative run completes", async () => {
    let currentRun = { ...run };
    function Seeder() {
      const { dispatch } = useAppState(); const { setClients } = useApiClients();
      useEffect(() => {
        dispatch(appActions.navigate("/scheduled-tasks"));
        setClients({ memmyAgent: {
          listScheduledTasks: async () => ({ revision: 1, jobs: [job], runs: [currentRun],
            capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] } })
        } } as unknown as AppClients);
      }, [dispatch, setClients]); return null;
    }
    const container = await render(<><Seeder /><SchedulesPage /></>);
    await act(async () => container.querySelector<HTMLButtonElement>('.schedule-job-row__main')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('.schedule-history button')!.click());
    let dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("计划执行");
    expect(dialog.textContent).toContain("实际开始");
    expect(dialog.textContent).toContain("执行中");
    currentRun = { ...run, status: "completed", finishedAt: "2026-11-04T13:57:52.000Z", summary: "本次真实结果" };
    await act(async () => window.dispatchEvent(new Event("memmy:schedules-changed")));
    dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("已完成");
    expect(dialog.textContent).toContain("6 秒");
    expect(dialog.textContent).toContain("本次真实结果");
    expect(dialog.textContent).toContain("第 7 次");
    expect(dialog.textContent).toContain("结果保存在本机任务记录");
    expect(dialog.textContent).not.toContain("已推送");
  });
});
