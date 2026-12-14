// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRoutePageTitle } from "../../analytics/page-view.js";
import { isAgentRuntimeBridgeRoute } from "../../app/agent-runtime-bridge.js";
import { isCollabLaunchSurfaceReady } from "../../app/collab-launch-prompt-state.js";
import { AppProviders } from "../../app/providers.js";
import { routeTable } from "../../app/routes.js";
import { WindowDragRegion, resolveWindowDragExclusionSelector } from "../../app/window-drag-region.js";
import { isWorkspacePromptSurfaceReady } from "../../app/workspace-prompt-readiness.js";
import { appActions } from "../../state/app-actions.js";
import { useAppState } from "../../state/app-state.js";
import { applyWindowPlatformClass } from "../../utils/window-fullscreen.js";
import { SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("scheduled tasks sidebar entry and page frame", () => {
  let root: Root | null = null;

  function RouteSeeder(props: { initialPath: "/main" | "/schedules" }) {
    const { dispatch } = useAppState();
    useEffect(() => {
      dispatch(appActions.navigate(props.initialPath));
    }, [dispatch, props.initialPath]);
    return null;
  }

  function RouteObserver(props: { onPath: (path: string) => void }) {
    const { state } = useAppState();
    useEffect(() => {
      props.onPath(state.navigation.currentPath);
    }, [props, state.navigation.currentPath]);
    return null;
  }

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    document.body.replaceChildren();
    window.sessionStorage.clear();
    applyWindowPlatformClass(null);
  });

  it("registers /schedules metadata across routes, analytics, and workspace readiness", () => {
    expect(routeTable["/schedules"]).toEqual({
      path: "/schedules",
      navKey: "nav.schedules",
      requiresBootstrap: true
    });
    expect(resolveRoutePageTitle("/schedules")).toBe("Schedules");
    expect(isAgentRuntimeBridgeRoute("/schedules")).toBe(true);
    expect(isWorkspacePromptSurfaceReady({ startupStatus: "ready", currentPath: "/schedules" })).toBe(true);
    expect(isCollabLaunchSurfaceReady({ startupStatus: "ready", currentPath: "/schedules" })).toBe(true);

    const tokensCss = readFileSync(resolve(__dirname, "../../theme/tokens.css"), "utf8");
    const schedulesCss = readFileSync(resolve(__dirname, "../schedules.css"), "utf8");
    expect(tokensCss).toContain("--codex-content-padding-top: 36px;");
    expect(schedulesCss).toContain("padding: var(--codex-content-padding-top) var(--schedule-page-padding-x) 32px;");
    expect(schedulesCss).toContain(
      ".sidebar-shell:not(.sidebar-shell--windows-titlebar) .app-frame-main--sidebar-hidden .schedule-page .schedule-toolbar"
    );
  });

  it("renders sidebar entry with active state, preserves Memmy nav items, and switches between jobs and runs tabs", async () => {
    let currentPath = "";
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AppProviders>
          <RouteSeeder initialPath="/schedules" />
          <RouteObserver onPath={(path) => { currentPath = path; }} />
          <SchedulesPage />
        </AppProviders>
      );
    });

    const navButtons = [...document.querySelectorAll<HTMLButtonElement>(".app-frame-nav-button")];
    const labels = navButtons.map((button) => button.textContent?.trim());
    expect(labels).toContain("新任务");
    expect(labels).toContain("定时任务");
    expect(labels).toContain("连接与工具");
    expect(labels).toContain("知识库");

    const scheduleNav = navButtons.find((button) => button.textContent?.trim() === "定时任务");
    expect(scheduleNav?.className).toContain("app-frame-nav-button--active");
    expect(currentPath).toBe("/schedules");
    expect(document.querySelector(".app-frame-content-body--topbar-reserved")).toBeNull();

    const jobsTab = buttonText("定时任务", ".schedule-tabs button");
    const runsTab = buttonText("运行记录", ".schedule-tabs button");
    expect(jobsTab.getAttribute("aria-selected")).toBe("true");
    expect(runsTab.getAttribute("aria-selected")).toBe("false");
    expect(document.querySelector(".schedule-empty")).not.toBeNull();

    await act(async () => runsTab.click());
    expect(jobsTab.getAttribute("aria-selected")).toBe("false");
    expect(runsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".schedule-empty-copy--pad")?.textContent).toBe("还没有匹配的运行记录");

    await act(async () => jobsTab.click());
    expect(jobsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".schedule-empty")).not.toBeNull();
  });

  it.each(["darwin", "win32"])("tracks drag exclusions on /schedules and keeps sidebar collapse/restore working on %s", async (platform) => {
    applyWindowPlatformClass(platform);
    const pageTop = platform === "win32" ? 46 : 0;
    const headerTop = pageTop + 36;
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <AppProviders>
          <RouteSeeder initialPath="/schedules" />
          <WindowDragRegion dynamicExclusionSelector={resolveWindowDragExclusionSelector("/schedules")} />
          <SchedulesPage />
        </AppProviders>
      );
    });

    const page = element(".schedule-page");
    measure(page, { left: 0, top: pageTop, width: 1440, height: 900 - pageTop });
    const tab = element<HTMLButtonElement>(".schedule-tabs button");
    const search = element<HTMLInputElement>(".schedule-search input");
    const searchBox = element<HTMLElement>(".schedule-search");
    const tabBounds = { left: 300, top: headerTop, width: 72, height: 30 };
    measure(tab, tabBounds);
    measure(search, { left: 728, top: headerTop + 4, width: 270, height: 26 });
    measure(searchBox, { left: 700, top: headerTop, width: 300, height: 34 });
    measure(element(".schedule-toolbar"), { left: 280, top: headerTop, width: 1140, height: 36 });
    if (platform === "win32") measure(element(".windows-titlebar__leading"), { left: 12, top: 8, width: 180, height: 28 });

    await syncRectangles();
    expect(rects()).toContainEqual({ left: "300px", top: `${headerTop}px`, width: "72px" });
    expect(rects()).toContainEqual({ left: "728px", top: `${headerTop + 4}px`, width: "270px" });
    expect(rects()).toContainEqual({ left: "700px", top: `${headerTop}px`, width: "300px" });
    expect(rects()).not.toContainEqual({ left: "280px", top: `${headerTop}px`, width: "1140px" });

    // Scrolling clips exclusions to the .schedule-page viewport so they do not bleed above pageTop.
    await act(async () => {
      tabBounds.top = pageTop - 10;
      page.dispatchEvent(new Event("scroll", { bubbles: false }));
      await frame();
    });
    expect(rects()).toContainEqual({ left: "300px", top: `${pageTop}px`, width: "72px" });

    await act(async () => element<HTMLButtonElement>(".sidebar-toolbar-button").click());
    expect(document.querySelector(".sidebar-shell--hidden")).not.toBeNull();
    expect(document.querySelector(".app-frame-main--sidebar-hidden")).not.toBeNull();
    const restore = platform === "win32"
      ? element<HTMLButtonElement>(".windows-titlebar__sidebar")
      : element<HTMLButtonElement>(".sidebar-restore-button");
    await act(async () => restore.click());
    expect(document.querySelector(".sidebar-shell--hidden")).toBeNull();
  });
});

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const value = document.querySelector<T>(selector);
  expect(value, selector).toBeTruthy();
  return value!;
}

function buttonText(text: string, selector = "button") {
  const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find((value) => value.textContent === text);
  expect(button, text).toBeTruthy();
  return button!;
}

function measure(target: HTMLElement, bounds: { left: number; top: number; width: number; height: number }) {
  target.getBoundingClientRect = () => ({ ...bounds, right: bounds.left + bounds.width, bottom: bounds.top + bounds.height } as DOMRect);
}

function rects() {
  return [...document.querySelectorAll<HTMLElement>(".window-drag-exclusion--dynamic")].map((value) => ({
    left: value.style.left,
    top: value.style.top,
    width: value.style.width
  }));
}

function frame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

async function syncRectangles() {
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    await frame();
  });
}
