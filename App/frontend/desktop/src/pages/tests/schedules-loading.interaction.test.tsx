// @vitest-environment happy-dom
import { act, useEffect, type Dispatch, type SetStateAction } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type EnterpriseScheduleJob, type EnterpriseScheduleJobsResponse } from "@memmy/local-api-contracts";
import { AppProviders, useApiClients } from "../../app/providers.js";
import type { AppClients } from "../../api/client-types.js";
import { appActions } from "../../state/app-actions.js";
import { useAppState } from "../../state/app-state.js";
import { emptyEnterpriseScheduleDraft, scheduleDefinitionFromDraft } from "../enterprise-schedule-model.js";
import { SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function namedJob(name: string): EnterpriseScheduleJob {
  return {
    ...scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "memmy", engineId: "memmy" }), name, prompt: "Summarize sales" }, null),
    id: name, version: 1, status: "active", runningCount: 0, nextRunAt: null,
    source: { kind: "desktop", channel: null, actorLabel: null },
    createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z",
  };
}

function snapshot(jobs: EnterpriseScheduleJob[], revision = 1): EnterpriseScheduleJobsResponse {
  return { revision, jobs, serverTime: new Date().toISOString(), capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] } };
}

function scheduleClient(listJobs: () => Promise<EnterpriseScheduleJobsResponse>) {
  return { listScheduledTasks: async () => ({ ...await listJobs(), runs: [] }) };
}

describe("SchedulesPage loading", () => {
  let root: Root;
  let container: HTMLDivElement;
  let replaceClients: Dispatch<SetStateAction<AppClients | null>>;

  async function render(client: ReturnType<typeof scheduleClient>) {
    function Seeder() {
      const { dispatch } = useAppState();
      const { setClients } = useApiClients();
      replaceClients = setClients;
      useEffect(() => {
        dispatch(appActions.navigate("/scheduled-tasks"));
        setClients({ memmyAgent: client } as unknown as AppClients);
      }, [dispatch, setClients]);
      return null;
    }
    await act(async () => root.render(<AppProviders><Seeder /><SchedulesPage /></AppProviders>));
  }

  function refreshButton() {
    return container.querySelector<HTMLButtonElement>('.schedule-toolbar button[aria-label="刷新"]')!;
  }

  beforeEach(() => {
    window.localStorage?.clear();
    window.sessionStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("uses a neutral first-load placeholder before it knows whether there are jobs", async () => {
    const first = deferred<EnterpriseScheduleJobsResponse>();
    await render(scheduleClient(vi.fn().mockReturnValue(first.promise)));
    expect(container.querySelector('.schedule-page [role="status"][aria-label="正在加载定时任务…"]')).not.toBeNull();
    expect(container.querySelector(".schedule-loading")).toBeNull();
    expect(container.querySelector(".schedule-empty")).toBeNull();
    expect(container.querySelector(".schedule-job-row")).toBeNull();

    await act(async () => first.resolve(snapshot([namedJob("客户摘要")])));
    expect(container.querySelector(".schedule-job-row__main strong")?.textContent).toBe("客户摘要");
    expect(container.querySelector('.schedule-page [role="status"][aria-label="正在加载定时任务…"]')).toBeNull();
  });

  it("keeps the current list page during manual and IM-triggered refresh, including errors", async () => {
    const jobs = Array.from({ length: 11 }, (_, index) => namedJob(`任务 ${index + 1}`));
    const refresh = deferred<EnterpriseScheduleJobsResponse>();
    const imRefresh = deferred<EnterpriseScheduleJobsResponse>();
    const listJobs = vi.fn()
      .mockResolvedValueOnce(snapshot(jobs))
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(imRefresh.promise);
    await render(scheduleClient(listJobs));
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!.click());
    const row = container.querySelector(".schedule-job-row");
    const pagination = container.querySelector(".schedule-pagination");
    expect(row?.textContent).toContain("任务 11");

    await act(async () => refreshButton().click());
    expect(refreshButton().disabled).toBe(true);
    expect(refreshButton().querySelector(".animate-spin")).not.toBeNull();
    expect(container.querySelector(".schedule-job-row")).toBe(row);
    expect(container.querySelector(".schedule-pagination")).toBe(pagination);
    expect(pagination?.textContent).toContain("第 2 / 2 页");

    await act(async () => refresh.resolve(snapshot(jobs, 2)));
    expect(refreshButton().querySelector(".animate-spin")).toBeNull();
    await act(async () => window.dispatchEvent(new Event("memmy:schedules-changed")));
    expect(listJobs).toHaveBeenCalledTimes(3);
    expect(container.querySelector(".schedule-job-row")).toBe(row);
    expect(pagination?.textContent).toContain("第 2 / 2 页");
    await act(async () => imRefresh.reject(new Error("Network unavailable")));
    expect(container.querySelector(".schedule-job-row")).toBe(row);
    expect(container.querySelector(".schedule-alert--error")).not.toBeNull();
    expect(container.querySelector(".schedule-loading")).toBeNull();
  });

  it("preserves a known empty state while refreshing instead of restarting first-load UI", async () => {
    const refresh = deferred<EnterpriseScheduleJobsResponse>();
    await render(scheduleClient(vi.fn().mockResolvedValueOnce(snapshot([])).mockReturnValueOnce(refresh.promise)));
    const empty = container.querySelector(".schedule-empty");
    expect(empty).not.toBeNull();
    await act(async () => refreshButton().click());
    expect(container.querySelector(".schedule-empty")).toBe(empty);
    expect(container.querySelector('.schedule-page [role="status"][aria-label="正在加载定时任务…"]')).toBeNull();
    expect(refreshButton().querySelector(".animate-spin")).not.toBeNull();
    await act(async () => refresh.resolve(snapshot([], 2)));
    expect(container.querySelector(".schedule-empty")).toBe(empty);
  });

  it("clears the previous client's data and ignores its late refresh after switching clients", async () => {
    const stale = deferred<EnterpriseScheduleJobsResponse>();
    const next = deferred<EnterpriseScheduleJobsResponse>();
    await render(scheduleClient(vi.fn().mockResolvedValueOnce(snapshot([namedJob("旧账号任务")], 20)).mockReturnValueOnce(stale.promise)));
    await act(async () => refreshButton().click());
    await act(async () => replaceClients({ memmyAgent: scheduleClient(vi.fn().mockReturnValue(next.promise)) } as unknown as AppClients));
    expect(container.textContent).not.toContain("旧账号任务");
    expect(container.querySelector(".schedule-job-row")).toBeNull();
    expect(container.querySelector('.schedule-page [role="status"][aria-label="正在加载定时任务…"]')).not.toBeNull();
    await act(async () => stale.resolve(snapshot([namedJob("旧账号迟到任务")], 21)));
    expect(container.textContent).not.toContain("旧账号迟到任务");
    await act(async () => next.resolve(snapshot([namedJob("新账号任务")], 1)));
    expect(container.textContent).toContain("新账号任务");
    expect(container.textContent).not.toContain("旧账号任务");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}
