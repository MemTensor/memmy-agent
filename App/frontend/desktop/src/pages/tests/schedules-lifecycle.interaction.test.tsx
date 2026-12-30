// @vitest-environment happy-dom
import { act, useEffect, type Dispatch, type SetStateAction } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ScheduledTaskMutation,
  type EnterpriseScheduleBatchInput,
  type EnterpriseScheduleJob,
  type EnterpriseScheduleRun
} from "@memmy/local-api-contracts";
import { AppProviders, useApiClients } from "../../app/providers.js";
import { MemmyAgentRequestError } from "../../api/memmy-agent-client.js";
import type { AppClients } from "../../api/client-types.js";
import { appActions } from "../../state/app-actions.js";
import { useAppState } from "../../state/app-state.js";
import { emptyEnterpriseScheduleDraft, scheduleDefinitionFromDraft } from "../enterprise-schedule-model.js";
import { SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseJob: EnterpriseScheduleJob = {
  ...scheduleDefinitionFromDraft({
    ...emptyEnterpriseScheduleDraft({ instanceId: "memmy", engineId: "memmy" }),
    name: "每三分钟提醒", prompt: "提醒我起来活动一下"
  }, null),
  id: "reminder", version: 1, status: "active", runningCount: 0,
  nextRunAt: "2026-11-05T02:03:00.000Z",
  source: { kind: "desktop", channel: null, actorLabel: null },
  createdAt: "2026-11-04T02:00:00.000Z", updatedAt: "2026-11-04T02:00:00.000Z"
};

const completedRun: EnterpriseScheduleRun = {
  id: "previous-reminder", scheduleId: baseJob.id, scheduleName: baseJob.name,
  status: "completed", trigger: "scheduled",
  triggeredAt: "2026-11-04T02:00:00.000Z", startedAt: "2026-11-04T02:00:01.000Z",
  finishedAt: "2026-11-04T02:00:10.000Z", errorCode: null, errorMessage: null,
  artifacts: [], sessionKey: null, engineRunId: null, summary: "记得活动一下", deliveryStatus: "not_requested"
};

describe("scheduled task lifecycle controls", () => {
  let root: Root | null = null;
  let currentJob: EnterpriseScheduleJob;
  let revision: number;
  let replaceClients: Dispatch<SetStateAction<AppClients | null>>;
  const batch = vi.fn();
  const runNow = vi.fn();
  const updateJob = vi.fn();

  function applyBatch(input: EnterpriseScheduleBatchInput) {
    expect(input.jobs).toEqual([{ id: currentJob.id, expectedVersion: currentJob.version }]);
    currentJob = {
      ...currentJob,
      version: currentJob.version + 1,
      status: input.action === "pause" ? "paused" : input.action === "end" ? "ended" : "active",
      nextRunAt: input.action === "end" ? null : currentJob.nextRunAt
    };
    revision += 1;
    return { revision, jobs: [currentJob], affectedIds: [currentJob.id], retainedRunIds: [completedRun.id] };
  }

  function Seeder() {
    const { dispatch } = useAppState();
    const { setClients } = useApiClients();
    replaceClients = setClients;
    useEffect(() => {
      dispatch(appActions.navigate("/scheduled-tasks"));
      setClients({
        memmyAgent: {
          listScheduledTasks: async () => ({
            revision, jobs: [currentJob], runs: [completedRun],
            capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] }
          }),
          mutateScheduledTask: async (request: ScheduledTaskMutation) => {
            if (request.action === "run") return runNow(request);
            if (request.action === "save") return updateJob(request);
            return { ...await batch(request.input), runs: [completedRun],
              capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] } };
          }
        }
      } as unknown as AppClients);
    }, [dispatch, setClients]);
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    currentJob = { ...baseJob };
    revision = 1;
    batch.mockImplementation(async (input: EnterpriseScheduleBatchInput) => applyBatch(input));
    window.sessionStorage.clear();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
    window.sessionStorage.clear();
  });

  async function render() {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<AppProviders><Seeder /><SchedulesPage /></AppProviders>));
  }

  async function click(text: string, scope: ParentNode = document) {
    const button = findButton(text, scope);
    expect(button, text).toBeTruthy();
    await act(async () => button!.click());
  }

  function row() {
    const value = document.querySelector<HTMLElement>(".schedule-job-row");
    expect(value).toBeTruthy();
    return value!;
  }

  async function openDetail() {
    if (document.querySelector(".schedule-page--form")) return;
    await act(async () => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
    expect(document.querySelector(".schedule-form-title")?.textContent).toContain(baseJob.name);
  }

  it.each(["active", "ended"] as const)("shows the task's local time for an %s one-time schedule", async (status) => {
    const at = "2026-12-30T08:38:00.000Z";
    currentJob = { ...currentJob, status, rule: { kind: "at", at }, timeZone: "Asia/Shanghai",
      nextRunAt: status === "active" ? at : null, maxRuns: 1 };
    await render();
    expect(row().textContent).toContain("单次 2026/12/30 16:38");
    expect(row().textContent).not.toContain(at);
    await openDetail();
    expect(document.querySelector(".schedule-saved-summary strong")?.textContent).toContain("单次 2026/12/30 16:38");
  });

  it("shows a chat-created daily Cron in the list and saved summary without rewriting its rule", async () => {
    const rule = { kind: "cron", expression: "2 20 * * *" } as const;
    currentJob = { ...currentJob, rule, timeZone: "Asia/Shanghai" };
    await render();
    expect(row().textContent).toContain("每天 20:02");
    expect(row().textContent).not.toContain(rule.expression);
    await openDetail();
    expect(document.querySelector(".schedule-saved-summary strong")?.textContent).toContain("每天 20:02");
    expect(currentJob.rule).toEqual({ kind: "cron", expression: "2 20 * * *" });
  });

  it("pauses and resumes a single task directly from the list using its latest version", async () => {
    await render();
    await click("暂停", row());
    expect(batch).toHaveBeenLastCalledWith(expect.objectContaining({ action: "pause", jobs: [{ id: baseJob.id, expectedVersion: 1 }] }));
    expect(document.querySelector(".schedule-page--form")).toBeNull();
    expect(row().classList.contains("schedule-job-row--paused")).toBe(true);
    expect(findButton("恢复", row())?.disabled).toBe(false);

    await click("恢复", row());
    expect(batch).toHaveBeenLastCalledWith(expect.objectContaining({ action: "resume", jobs: [{ id: baseJob.id, expectedVersion: 2 }] }));
    expect(row().classList.contains("schedule-job-row--active")).toBe(true);
    expect(findButton("暂停", row())?.disabled).toBe(false);
  });

  it("also exposes pause, resume and end from an existing task's detail", async () => {
    await render();
    await openDetail();
    expect(findButton("结束", document.querySelector(".schedule-form-actions")!)?.disabled).toBe(false);
    await click("暂停", document.querySelector(".schedule-form-actions")!);
    await openDetail();
    expect(findButton("恢复", document.querySelector(".schedule-form-actions")!)?.disabled).toBe(false);
    await click("恢复", document.querySelector(".schedule-form-actions")!);
    expect(batch.mock.calls.map(([input]) => input.action)).toEqual(["pause", "resume"]);
    expect(runNow).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it("requires end confirmation, keeps history, and prevents an ended task from being run or saved", async () => {
    await render();
    await click("结束", row());
    let dialog = document.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.textContent).toContain("结束定时任务");
    expect(dialog?.textContent).toContain("保留");
    expect(batch).not.toHaveBeenCalled();
    await click("取消", dialog!);
    expect(batch).not.toHaveBeenCalled();
    expect(row().classList.contains("schedule-job-row--active")).toBe(true);

    await click("结束", row());
    dialog = document.querySelector<HTMLElement>("[role='dialog']");
    await click("结束", dialog!);
    expect(batch).toHaveBeenLastCalledWith(expect.objectContaining({ action: "end", jobs: [{ id: baseJob.id, expectedVersion: 1 }] }));
    expect(row().textContent).toContain("已结束");
    expect(findButton("恢复", row())?.disabled ?? true).toBe(true);
    await openDetail();
    const actions = document.querySelector(".schedule-form-actions")!;
    expect(findButton("立即执行", actions)?.disabled ?? true).toBe(true);
    expect(findButton("保存", actions)?.disabled ?? true).toBe(true);
    expect(document.querySelector(".schedule-history")?.textContent).toContain("运行历史 (1)");
    expect(document.querySelector(".schedule-history")?.textContent).toContain("已完成");
    expect(runNow).not.toHaveBeenCalled();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it("allows a running task to be selected for pause or end while disabling batch deletion", async () => {
    currentJob = { ...currentJob, status: "running", runningCount: 1 };
    await render();
    await click("批量管理");
    const checkbox = row().querySelector<HTMLInputElement>("input[type='checkbox']");
    expect(checkbox?.disabled).toBe(false);
    await act(async () => checkbox!.click());
    const actions = document.querySelector(".schedule-batch-bar")!;
    expect(findButton("暂停", actions)?.disabled).toBe(false);
    expect(findButton("结束", actions)?.disabled).toBe(false);
    expect(findButton("删除", actions)?.disabled).toBe(true);
    await click("暂停", actions);
    expect(batch).toHaveBeenLastCalledWith(expect.objectContaining({ action: "pause" }));
    expect(row().classList.contains("schedule-job-row--paused")).toBe(true);
  });

  it("lets an ended task be removed without offering batch actions that restart it", async () => {
    currentJob = { ...currentJob, status: "ended", nextRunAt: null };
    await render();
    await click("批量管理");
    await act(async () => row().querySelector<HTMLInputElement>("input[type='checkbox']")!.click());
    const actions = document.querySelector(".schedule-batch-bar")!;
    expect(findButton("暂停", actions)?.disabled).toBe(true);
    expect(findButton("恢复", actions)?.disabled).toBe(true);
    expect(findButton("结束", actions)?.disabled).toBe(true);
    expect(findButton("删除", actions)?.disabled).toBe(false);
    await click("恢复", actions);
    expect(batch).not.toHaveBeenCalled();
    await click("删除", actions);
    const dialog = document.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.textContent).toContain("删除");
    expect(dialog?.textContent).not.toContain("结束定时任务");
    await click("取消", dialog!);
    expect(batch).not.toHaveBeenCalled();
  });

  it.each([
    new Error("任务版本已变化，请刷新后重试。"),
    new MemmyAgentRequestError("定时任务已被更新，请刷新后重试。", 409, "version_conflict")
  ])("keeps the last confirmed state on failure and disables duplicate actions while waiting (%s)", async (failure) => {
    let rejectBatch!: (reason: unknown) => void;
    batch.mockImplementationOnce(() => new Promise((_, reject) => { rejectBatch = reject; }));
    await render();
    await click("暂停", row());
    expect(findButton("暂停", row())?.disabled).toBe(true);
    expect(findButton("结束", row())?.disabled).toBe(true);
    await click("暂停", row());
    expect(batch).toHaveBeenCalledTimes(1);
    expect(row().classList.contains("schedule-job-row--active")).toBe(true);
    await act(async () => rejectBatch(failure));
    expect(document.querySelector(".schedule-alert--error")?.textContent).toContain(failure.message);
    expect(row().classList.contains("schedule-job-row--active")).toBe(true);
    expect(findButton("暂停", row())?.disabled).toBe(false);
    expect(document.body.textContent).not.toContain("已暂停 1 项");
  });

  it("ignores an old account's late end result after switching scheduling clients", async () => {
    type EndResult = ReturnType<typeof applyBatch> & { cancellationFailures: Array<{ scheduleId: string; message: string }> };
    let resolveEnd!: (result: EndResult) => void;
    batch.mockImplementationOnce(() => new Promise<EndResult>((resolve) => { resolveEnd = resolve; }));
    await render();
    await click("结束", row());
    await click("结束", document.querySelector("[role='dialog']")!);
    expect(batch).toHaveBeenCalledTimes(1);

    const nextJob = { ...baseJob, id: "new-account-task", name: "新账号的计划" };
    const nextListJobs = vi.fn(async () => ({
      revision: 1, jobs: [nextJob],
      capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] }
    }));
    await act(async () => replaceClients({
      memmyAgent: { listScheduledTasks: async () => ({ ...await nextListJobs(), runs: [] }) }
    } as unknown as AppClients));
    expect(row().textContent).toContain(nextJob.name);
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(findButton("暂停", row())?.disabled).toBe(false);

    await act(async () => resolveEnd({
      ...applyBatch(batch.mock.calls[0]![0]),
      cancellationFailures: [{ scheduleId: baseJob.id, message: "旧账号的执行未能停止" }]
    }));
    expect(row().textContent).toContain(nextJob.name);
    expect(document.body.textContent).not.toContain(baseJob.name);
    expect(document.body.textContent).not.toContain("旧账号的执行未能停止");
    expect(document.body.textContent).not.toContain("已结束 1 项");
    expect(findButton("暂停", row())?.disabled).toBe(false);
    expect(nextListJobs).toHaveBeenCalledTimes(1);
  });
});

function findButton(text: string, scope: ParentNode): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
}
