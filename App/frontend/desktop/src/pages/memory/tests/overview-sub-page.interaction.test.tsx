// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import type { DesktopMemoryStartupState } from "@memmy/desktop-interface";
import type { MemoryRuntimeClient } from "../../../api/memory-runtime-client.js";
import { OverviewSubPage, OverviewSubPageView } from "../overview-sub-page.js";
import { panelOverviewFixture } from "./fixtures.js";

describe("OverviewSubPage interaction", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it.each([
    ["zh-CN", "记忆服务验证失败，本地连接凭据未被接受。"],
    ["en-US", "The memory service rejected the local connection credential."]
  ])("localizes a rejected credential by its code in %s", async (language, message) => {
    const failed: DesktopMemoryStartupState = { status: "failed", code: "credential_rejected", error: "Diagnostic detail" };
    Object.defineProperty(window, "memmy", { configurable: true, value: {
      watchMemoryStartup: async () => failed, onMemoryStartup: () => () => {}
    } });
    try {
      await act(async () => root.render(<I18nProvider language={language}>
        <OverviewSubPage client={null} onNavigate={() => {}} />
      </I18nProvider>));
      expect(container.textContent).toContain(message);
      expect(container.textContent).not.toContain(failed.error);
    } finally {
      Reflect.deleteProperty(window, "memmy");
    }
  });

  it("shows long wait only after 300s without a confirmed phase, then loads the overview on readiness", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const initial = { status: "waiting", startedAt, confirmed: false, phase: "preparing" } as const;
    let notify!: (state: DesktopMemoryStartupState) => void;
    const watchMemoryStartup = vi.fn(async () => initial);
    Object.defineProperty(window, "memmy", { configurable: true, value: {
      watchMemoryStartup, onMemoryStartup: (listener: typeof notify) => { notify = listener; return () => {}; }
    } });
    const getPanelOverview = vi.fn(async () => panelOverviewFixture);
    try {
      await act(async () => root.render(<I18nProvider language="zh-CN"><OverviewSubPage
        client={{ getPanelOverview } as unknown as MemoryRuntimeClient} onNavigate={() => {}} /></I18nProvider>));
      expect(watchMemoryStartup).toHaveBeenCalledWith(true);
      await act(async () => vi.advanceTimersByTimeAsync(300_000));
      expect(container.textContent).toContain("正在准备记忆库");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.textContent).toContain("启动时间较长，正在等待记忆服务响应");
      act(() => notify({ ...initial, confirmed: true, phase: "upgrading" }));
      expect(container.textContent).toContain("正在升级记忆库");
      expect(getPanelOverview).not.toHaveBeenCalled();
      await act(async () => notify({ status: "ready" }));
      expect(getPanelOverview).toHaveBeenCalledOnce();
      expect(container.querySelector("[data-overview-target]")).not.toBeNull();
    } finally {
      Reflect.deleteProperty(window, "memmy");
      vi.useRealTimers();
    }
  });

  it.each(["memories", "policies", "world-model", "skills", "user-memories"] as const)(
    "点击数量卡片后跳转到 %s 页面",
    (targetPage) => {
      const onNavigate = vi.fn();
      act(() => {
        root.render(
          <I18nProvider language="zh-CN">
            <OverviewSubPageView
              state={{ status: "ready", data: panelOverviewFixture }}
              onNavigate={onNavigate}
            />
          </I18nProvider>
        );
      });

      act(() => container.querySelector<HTMLButtonElement>(`[data-overview-target="${targetPage}"]`)?.click());

      expect(onNavigate).toHaveBeenCalledWith(targetPage);
    }
  );
});
