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
import {
  EMPTY_SCHEDULE_RUN_FILTERS,
  SchedulesPage,
  filterScheduleRuns,
  scheduleRunFiltersActive
} from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const job: EnterpriseScheduleJob = {
  ...scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "memmy", engineId: "memmy" }), name: "Daily brief", prompt: "Summarize sales" }, null),
  id: "daily", version: 1, status: "active", runningCount: 0, nextRunAt: null,
  source: { kind: "desktop", channel: null, actorLabel: null },
  createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z"
};

function run(input: Pick<EnterpriseScheduleRun, "id" | "scheduleName" | "status" | "trigger"> & Partial<EnterpriseScheduleRun>): EnterpriseScheduleRun {
  const triggeredAt = input.triggeredAt ?? "2026-10-26T08:45:00.000Z";
  const terminal = input.status !== "triggered" && input.status !== "running";
  return {
    scheduleId: "daily",
    triggeredAt,
    startedAt: triggeredAt,
    finishedAt: terminal ? triggeredAt : null,
    errorCode: input.status === "failed" ? "run_failed" : null,
    errorMessage: input.status === "failed" ? "执行失败" : null,
    artifacts: [],
    sessionKey: null,
    engineRunId: null,
    summary: null,
    deliveryStatus: "not_requested",
    ...input
  };
}

const runs = [
  run({ id: "water", scheduleName: "喝水", status: "completed", trigger: "scheduled", summary: "喝水摘要" }),
  run({ id: "meal", scheduleName: "吃饭", status: "failed", trigger: "manual", errorMessage: "没做成" }),
  run({ id: "patrol", scheduleName: "巡检", status: "completed", trigger: "im", triggeredAt: "2026-10-25T08:38:00.000Z" })
];

describe("filterScheduleRuns", () => {
  it("combines status, trigger, and search", () => {
    expect(scheduleRunFiltersActive(EMPTY_SCHEDULE_RUN_FILTERS)).toBe(false);
    expect(filterScheduleRuns(runs, "", EMPTY_SCHEDULE_RUN_FILTERS).map((item) => item.id)).toEqual(["water", "meal", "patrol"]);
    expect(filterScheduleRuns(runs, "喝", EMPTY_SCHEDULE_RUN_FILTERS).map((item) => item.id)).toEqual(["water"]);
    expect(filterScheduleRuns(runs, "", { statuses: ["completed"], trigger: "im" }).map((item) => item.id)).toEqual(["patrol"]);
    expect(filterScheduleRuns(runs, "喝", { statuses: ["failed"], trigger: "all" })).toEqual([]);
    expect(filterScheduleRuns(runs, "没做成", { statuses: ["completed", "failed"], trigger: "manual" }).map((item) => item.id)).toEqual(["meal"]);
    expect(scheduleRunFiltersActive({ statuses: ["failed"], trigger: "all" })).toBe(true);
    expect(scheduleRunFiltersActive({ statuses: [], trigger: "manual" })).toBe(true);
  });
});

describe("schedule run history filter", () => {
  let root: Root;

  function Seeder() {
    const { dispatch } = useAppState();
    const { setClients } = useApiClients();
    useEffect(() => {
      dispatch(appActions.navigate("/scheduled-tasks"));
      setClients({ memmyAgent: {
        listScheduledTasks: async () => ({ revision: 1, jobs: [job], runs,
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

  it("opens the run filter and keeps status, trigger, and search together across tabs", () => {
    expect(filterButton()).toBeNull();
    clickTab("运行记录");
    expect(runNames()).toEqual(["喝水", "吃饭", "巡检"]);

    const button = filterButton();
    expect(button).toBeTruthy();
    expect(button!.getAttribute("aria-expanded")).toBe("false");
    expect(button!.getAttribute("aria-pressed")).toBe("false");
    expect(panel()).toBeNull();

    act(() => button!.click());
    expect(panel()).not.toBeNull();
    expect(filterButton()!.getAttribute("aria-expanded")).toBe("true");
    clickIn(statusGroup(), "已完成");
    expect(runNames()).toEqual(["喝水", "巡检"]);
    expect(filterButton()!.getAttribute("aria-pressed")).toBe("true");
    expect(statusGroup().querySelector<HTMLButtonElement>("button")!.getAttribute("aria-pressed")).toBe("false");

    clickIn(statusGroup(), "失败");
    expect(runNames()).toEqual(["喝水", "吃饭", "巡检"]);
    clickIn(triggerGroup(), "手动触发");
    expect(runNames()).toEqual(["吃饭"]);

    clickIn(panel()!, "清除筛选");
    expect(runNames()).toEqual(["喝水", "吃饭", "巡检"]);
    expect(document.querySelector(".schedule-run-filter__clear")).toBeNull();
    expect(filterButton()!.getAttribute("aria-pressed")).toBe("false");
    expect(panel()).not.toBeNull();

    clickIn(statusGroup(), "失败");
    expect(runNames()).toEqual(["吃饭"]);
    clickTab("定时任务");
    expect(filterButton()).toBeNull();
    clickTab("运行记录");
    expect(runNames()).toEqual(["吃饭"]);
    expect(panel()).toBeNull();
    expect(filterButton()!.getAttribute("aria-pressed")).toBe("true");

    act(() => filterButton()!.click());
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(panel()).toBeNull();
    expect(runNames()).toEqual(["吃饭"]);

    act(() => filterButton()!.click());
    act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(panel()).toBeNull();

    setSearch("喝");
    expect(document.body.textContent).toContain("还没有匹配的运行记录");
    expect(runNames()).toEqual([]);
    setSearch("");
    expect(runNames()).toEqual(["吃饭"]);
  });
});

function filterButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>("button[aria-label='筛选运行记录']");
}

function panel(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".schedule-run-filter__panel");
}

function statusGroup(): HTMLElement {
  const group = panel()?.querySelector<HTMLElement>(".schedule-run-filter__group");
  expect(group).toBeTruthy();
  return group!;
}

function triggerGroup(): HTMLElement {
  const group = panel()?.querySelectorAll<HTMLElement>(".schedule-run-filter__group")[1];
  expect(group).toBeTruthy();
  return group!;
}

function runNames(): string[] {
  return [...document.querySelectorAll(".schedule-run-row__name")].map((node) => node.childNodes[0]?.textContent ?? "");
}

function clickTab(text: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>(".schedule-tab")].find((item) => item.textContent === text);
  expect(button, text).toBeTruthy();
  act(() => button!.click());
}

function clickIn(root: ParentNode, text: string) {
  const button = [...root.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text);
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
