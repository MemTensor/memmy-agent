// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { type EnterpriseScheduleJob } from "@memmy/local-api-contracts";
import { AppProviders, useApiClients } from "../../app/providers.js";
import type { AppClients } from "../../api/client-types.js";
import { WindowDragRegion, resolveWindowDragExclusionSelector } from "../../app/window-drag-region.js";
import { appActions } from "../../state/app-actions.js";
import { useAppState } from "../../state/app-state.js";
import { applyWindowPlatformClass } from "../../utils/window-fullscreen.js";
import { emptyEnterpriseScheduleDraft, scheduleDefinitionFromDraft } from "../enterprise-schedule-model.js";
import { SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const job: EnterpriseScheduleJob = {
  ...scheduleDefinitionFromDraft({ ...emptyEnterpriseScheduleDraft({ instanceId: "memmy", engineId: "memmy" }), name: "销售简报", prompt: "汇总今天的销售" }, null),
  id: "sales-brief", version: 1, status: "active", runningCount: 0, nextRunAt: null,
  source: { kind: "desktop", channel: null, actorLabel: null },
  createdAt: "2026-11-04T02:00:00.000Z", updatedAt: "2026-11-04T02:00:00.000Z"
};

describe("schedule controls beneath the native window drag strip", () => {
  let root: Root | null = null;

  function Seeder() {
    const { dispatch } = useAppState();
    const { setClients } = useApiClients();
    useEffect(() => {
      dispatch(appActions.navigate("/scheduled-tasks"));
      setClients({ memmyAgent: {
        listScheduledTasks: async () => ({ revision: 1, jobs: [job], runs: [],
          capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] } })
      } } as unknown as AppClients);
    }, [dispatch, setClients]);
    return null;
  }

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    document.body.replaceChildren();
    window.sessionStorage.clear();
    applyWindowPlatformClass(null);
  });

  it.each(["darwin", "win32"])("follows actual list, new and detail controls while keeping sidebar controls separate on %s", async (platform) => {
    applyWindowPlatformClass(platform);
    const pageTop = platform === "win32" ? 46 : 0;
    const headerTop = pageTop + 36;
    const measurePage = () => measure(element(".schedule-page"), { left: 0, top: pageTop, width: 1440, height: 900 - pageTop });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<AppProviders><Seeder /><WindowDragRegion dynamicExclusionSelector={resolveWindowDragExclusionSelector("/scheduled-tasks")} /><SchedulesPage /></AppProviders>));
    measurePage();

    const tab = element<HTMLButtonElement>(".schedule-tabs button");
    const search = element<HTMLInputElement>(".schedule-search input");
    const searchBox = element<HTMLElement>(".schedule-search");
    measure(tab, { left: 300, top: headerTop, width: 72, height: 30 });
    measure(search, { left: 728, top: headerTop + 4, width: 270, height: 26 });
    measure(searchBox, { left: 700, top: headerTop, width: 300, height: 34 });
    measure(element(".schedule-toolbar"), { left: 280, top: headerTop, width: 1140, height: 36 });
    if (platform === "win32") measure(element(".windows-titlebar__leading"), { left: 12, top: 8, width: 180, height: 28 });
    await syncRectangles();
    expect(rects()).toContainEqual({ left: "300px", top: `${headerTop}px`, width: "72px" });
    expect(rects()).toContainEqual({ left: "728px", top: `${headerTop + 4}px`, width: "270px" });
    expect(rects()).toContainEqual({ left: "700px", top: `${headerTop}px`, width: "300px" });
    expect(rects()).not.toContainEqual({ left: "280px", top: `${headerTop}px`, width: "1140px" });
    expect(document.querySelector(".app-frame-content-body--topbar-reserved")).toBeNull();

    await clickText("添加定时任务");
    measurePage();
    const save = buttonText("保存", ".schedule-form-actions button");
    const name = element<HTMLInputElement>('input[placeholder="给这个定时任务起个名字"]');
    const nameBounds = { left: 300, top: 112, width: 600, height: 40 };
    measure(save, { left: 1200, top: headerTop, width: 70, height: 32 });
    measure(name, nameBounds);
    await syncRectangles();
    expect(rects()).toContainEqual({ left: "1200px", top: `${headerTop}px`, width: "70px" });
    expect(rects()).not.toContainEqual({ left: "300px", top: `${headerTop}px`, width: "72px" });
    await act(async () => {
      nameBounds.top = pageTop + 20;
      element(".schedule-page").dispatchEvent(new Event("scroll", { bubbles: false }));
      await frame();
    });
    expect(rects()).toContainEqual({ left: "300px", top: `${pageTop + 20}px`, width: "600px" });

    await clickText("取消", ".schedule-form-actions button");
    await act(async () => element<HTMLButtonElement>(".schedule-job-row__main").click());
    measurePage();
    expect(element(".schedule-form-title").textContent).toContain(job.name);
    const run = buttonText("立即执行", ".schedule-form-actions button");
    measure(run, { left: 900, top: headerTop, width: 100, height: 32 });
    await syncRectangles();
    expect(rects()).toContainEqual({ left: "900px", top: `${headerTop}px`, width: "100px" });

    await act(async () => element<HTMLButtonElement>(".sidebar-toolbar-button").click());
    expect(document.querySelector(".sidebar-shell--hidden")).not.toBeNull();
    expect(element(".schedule-form-title").textContent).toContain(job.name);
    const restore = platform === "win32" ? element<HTMLButtonElement>(".windows-titlebar__sidebar") : element<HTMLButtonElement>(".sidebar-restore-button");
    await act(async () => restore.click());
    expect(document.querySelector(".sidebar-shell--hidden")).toBeNull();
    expect(element(".schedule-form-title").textContent).toContain(job.name);
    if (platform === "win32") expect(rects()).toContainEqual({ left: "12px", top: "8px", width: "180px" });
  });
});

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const value = document.querySelector<T>(selector);
  expect(value, selector).toBeTruthy();
  return value!;
}

function buttonText(text: string, selector = "button") {
  const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find(value => value.textContent === text);
  expect(button, text).toBeTruthy();
  return button!;
}

async function clickText(text: string, selector = "button") {
  await act(async () => buttonText(text, selector).click());
}

function measure(element: HTMLElement, bounds: { left: number; top: number; width: number; height: number }) {
  element.getBoundingClientRect = () => ({ ...bounds, right: bounds.left + bounds.width, bottom: bounds.top + bounds.height } as DOMRect);
}

function rects() {
  return [...document.querySelectorAll<HTMLElement>(".window-drag-exclusion--dynamic")].map(value => ({ left: value.style.left, top: value.style.top, width: value.style.width }));
}

function frame() {
  return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

async function syncRectangles() {
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    await frame();
  });
}
