// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type EnterpriseScheduleJob, type EnterpriseScheduleRun } from "@memmy/local-api-contracts";
import { AppProviders, useApiClients } from "../../app/providers.js";
import type { AppClients } from "../../api/client-types.js";
import { appActions } from "../../state/app-actions.js";
import { useAppState } from "../../state/app-state.js";
import { emptyEnterpriseScheduleDraft, scheduleDefinitionFromDraft } from "../enterprise-schedule-model.js";
import { SchedulesPage, paginateScheduleList } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseJob: EnterpriseScheduleJob = {
  ...scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "memmy", engineId: "memmy" }), name: "Daily brief", prompt: "Summarize sales" }, null),
  id: "daily", version: 1, status: "active", runningCount: 0, nextRunAt: null,
  source: { kind: "desktop", channel: null, actorLabel: null },
  createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z"
};

function namedJob(name: string, status: EnterpriseScheduleJob["status"] = "active"): EnterpriseScheduleJob {
  return { ...baseJob, id: name, name, status, runningCount: status === "running" ? 1 : 0 };
}

function namedRun(name: string, index: number): EnterpriseScheduleRun {
  const triggeredAt = new Date(Date.UTC(2026, 9, 24, 10, index)).toISOString();
  return {
    id: name,
    scheduleId: "daily",
    scheduleName: name,
    status: "completed",
    trigger: "scheduled",
    triggeredAt,
    startedAt: triggeredAt,
    finishedAt: new Date(Date.UTC(2026, 9, 24, 10, index, 30)).toISOString(),
    errorCode: null,
    errorMessage: null,
    artifacts: [],
    sessionKey: null,
    engineRunId: null,
    summary: null,
    deliveryStatus: "not_requested"
  };
}

const jobs = [
  ...Array.from({ length: 11 }, (_, index) => namedJob(`任务 ${String(index + 1).padStart(2, "0")}`)),
  namedJob("已暂停任务", "paused"),
  namedJob("正在执行", "running")
];
const runs = Array.from({ length: 11 }, (_, index) => namedRun(`记录 ${String(index + 1).padStart(2, "0")}`, index));

describe("paginateScheduleList", () => {
  it("pages a list at 10 items and clamps an out-of-range page", () => {
    const first = paginateScheduleList(jobs, 1);
    expect(first.pageSize).toBe(10);
    expect(first.totalPages).toBe(2);
    expect(first.items).toHaveLength(10);
    expect(first.hasPrev).toBe(false);
    expect(first.hasNext).toBe(true);

    const second = paginateScheduleList(jobs, 2);
    expect(second.items).toHaveLength(3);
    expect(second.hasNext).toBe(false);

    expect(paginateScheduleList(jobs, 9).page).toBe(2);
    expect(paginateScheduleList([], 4)).toMatchObject({ page: 1, total: 0, totalPages: 1, items: [] });
  });
});

describe("schedule list pagination", () => {
  let root: Root;

  function Seeder() {
    const { dispatch } = useAppState();
    const { setClients } = useApiClients();
    useEffect(() => {
      dispatch(appActions.navigate("/scheduled-tasks"));
      setClients({ memmyAgent: {
        listScheduledTasks: async () => ({ revision: 1, jobs, runs,
          capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] } })
      } } as unknown as AppClients);
    }, [dispatch, setClients]);
    return null;
  }

  beforeEach(async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<AppProviders><Seeder /><SchedulesPage /></AppProviders>));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("shows 10 scheduled tasks per page and keeps section order", () => {
    expect(jobNames()).toEqual(["正在执行", ...Array.from({ length: 9 }, (_, index) => `任务 ${String(index + 1).padStart(2, "0")}`)]);
    expect(document.querySelector(".schedule-pagination")?.textContent).toContain("第 1 / 2 页");
    expect(document.querySelector<HTMLButtonElement>("button[aria-label='上一页']")?.disabled).toBe(true);

    clickLabel("下一页");
    expect(jobNames()).toEqual(["任务 10", "任务 11", "已暂停任务"]);
    expect(document.querySelector(".schedule-pagination")?.textContent).toContain("第 2 / 2 页");
    expect(document.querySelector<HTMLButtonElement>("button[aria-label='下一页']")?.disabled).toBe(true);

    clickLabel("上一页");
    expect(jobNames()[0]).toBe("正在执行");
  });

  it("resets to the first page when the search query changes", () => {
    clickLabel("下一页");
    setSearch("任务 01");
    expect(jobNames()).toEqual(["任务 01"]);
    expect(document.querySelector(".schedule-pagination")).toBeNull();

    setSearch("");
    expect(jobNames()).toHaveLength(10);
    expect(document.querySelector(".schedule-pagination")?.textContent).toContain("第 1 / 2 页");
  });

  it("pages run history separately from scheduled tasks", () => {
    clickLabel("下一页");
    clickText("运行记录");
    expect(runNames()).toEqual(Array.from({ length: 10 }, (_, index) => `记录 ${String(index + 1).padStart(2, "0")}`));
    expect(document.querySelector(".schedule-pagination")?.textContent).toContain("第 1 / 2 页");

    clickLabel("下一页");
    expect(runNames()).toEqual(["记录 11"]);

    clickText("定时任务");
    expect(document.querySelector(".schedule-pagination")?.textContent).toContain("第 2 / 2 页");
    expect(jobNames()).toEqual(["任务 10", "任务 11", "已暂停任务"]);
  });
});

function jobNames(): string[] {
  return [...document.querySelectorAll(".schedule-job-row__main strong")].map((node) => node.textContent ?? "");
}

function runNames(): string[] {
  return [...document.querySelectorAll(".schedule-run-row__name")].map((node) => node.childNodes[0]?.textContent ?? "");
}

function clickLabel(label: string) {
  const button = document.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`);
  expect(button, label).toBeTruthy();
  act(() => button!.click());
}

function clickText(text: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>(".schedule-tab")].find((item) => item.textContent === text);
  expect(button, text).toBeTruthy();
  act(() => button!.click());
}

function setSearch(value: string) {
  const input = document.querySelector<HTMLInputElement>("input[aria-label='按名称、提示词或项目搜索']");
  expect(input).toBeTruthy();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
