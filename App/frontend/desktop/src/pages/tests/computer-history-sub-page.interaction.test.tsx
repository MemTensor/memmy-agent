// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ComputerHistorySnapshot,
  MemmyAgentClient
} from "../../api/memmy-agent-client.js";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { saveHistoryPermissionSetup, readHistoryPermissionSetup } from "../memory/computer-history-permission-state.js";
import { readWeChatPermissionReturn, rememberWeChatPermissionReturn } from "../memory/computer-history-wechat-permission-state.js";
import { PanelVisibilityContext } from "../memory/panel-visibility.js";
import { ComputerHistorySubPage } from "../memory/computer-history-sub-page.js";
import { hasComputerHistoryLaunchEnable, requestComputerHistoryLaunchEnable } from "../../app/computer-history-launch-intent.js";

// The page reads its copy from the catalog, so it only renders inside a
// provider; these assertions read the zh-CN catalog the app defaults to.
function page(client: MemmyAgentClient, quotaExhausted = false, actions: {
  memoryClient?: MemoryRuntimeClient | null;
  onOpenSkill?: (skillId: string) => void;
  onOpenMemory?: (memoryId: string) => void;
} = {}, language: "zh-CN" | "en-US" = "zh-CN") {
  return (
    <I18nProvider language={language}>
      <ComputerHistorySubPage client={client} quotaExhausted={quotaExhausted} {...actions} />
    </I18nProvider>
  );
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ComputerHistorySubPage", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    Reflect.deleteProperty(window, "memmy");
    vi.useRealTimers();
  });

  const renderWith = async (initial: ComputerHistorySnapshot, overrides: Partial<MemmyAgentClient> = {}, actions: {
    memoryClient?: MemoryRuntimeClient | null;
    onOpenSkill?: (skillId: string) => void;
    onOpenMemory?: (memoryId: string) => void;
  } = {}) => {
    const client = {
      getComputerHistory: vi.fn().mockResolvedValue(initial),
      getComputerHistorySettings: vi.fn().mockResolvedValue({ observation: {
        defaultApplicationBehavior: "observe", defaultURLBehavior: "observe", rules: [],
      } }),
      updateComputerHistorySettings: vi.fn().mockImplementation(async (settings) => settings),
      listComputerHistoryApplications: vi.fn().mockResolvedValue([]),
      deleteComputerHistory: vi.fn().mockResolvedValue(initial),
      clearComputerHistories: vi.fn().mockResolvedValue(initial),
      startComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      pauseComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      resumeComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      stopComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      pinComputerHistory: vi.fn().mockResolvedValue(initial),
      setComputerHistoryWeChatAccess: vi.fn().mockResolvedValue(initial),
      connectComputerHistoryWeChat: vi.fn().mockResolvedValue(initial),
      prepareComputerHistoryWeChatReader: vi.fn().mockResolvedValue({ ready: true, appPath: "/example/Memmy WeChat Reader.app", error: null }),
      getApplicationIcon: vi.fn().mockResolvedValue(null),
      ...overrides,
    } as unknown as MemmyAgentClient;
    await act(async () => {
      root.render(page(client, false, actions));
    });
    return client;
  };

  it("routes the announcement's enable request through the normal confirmation", async () => {
    requestComputerHistoryLaunchEnable(window.sessionStorage);
    const client = await renderWith(snapshot());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("开启电脑历史记录？");
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(hasComputerHistoryLaunchEnable(window.sessionStorage)).toBe(false);
    await confirmStart();
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
  });

  it("uses the same introduction on an empty, stopped History page", async () => {
    const client = await renderWith(snapshot({ histories: [], workflows: [] }));
    expect(container.querySelector(".ch__intro .history-launch-card")).not.toBeNull();
    expect(container.textContent).toContain("我感觉好像忘记了什么事情");
    expect(container.textContent).toContain("可能包括 工作IM如钉钉、个人IM如微信 等通信内容");
    expect(container.querySelector(".ch__head")).toBeNull();
    expect(container.querySelector(".ch__feed")).toBeNull();
    expect(container.textContent).not.toContain("还没有记录");
    expect(container.querySelector(".ch__dependent-settings:disabled")).toBeNull();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLButtonElement>(".ch__intro .history-launch-primary")!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("开启电脑历史记录？");
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("saves a custom app scope before starting and leaves Memory sync unchanged", async () => {
    const settings = { memory: { syncEnabled: true }, observation: {
      defaultApplicationBehavior: "observe" as const, defaultURLBehavior: "observe" as const, rules: [],
    } };
    const updateComputerHistorySettings = vi.fn().mockImplementation(async (value) => value);
    const client = await renderWith(snapshot(), {
      getComputerHistorySettings: vi.fn().mockResolvedValue(settings),
      updateComputerHistorySettings,
      listComputerHistoryApplications: vi.fn().mockResolvedValue([{ bundleId: "com.example.Writer", name: "Example Writer" }]),
    });
    act(() => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await act(async () => confirmationButton()!.click());
    const dialog = document.querySelector<HTMLElement>(".ch-source-dialog")!;
    expect(dialog.querySelectorAll(".ch-source-dialog__column")).toHaveLength(2);
    act(() => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__add")!.click());
    expect(dialog.querySelector(".ch-source-dialog__list--apps > .ch-source-dialog__app-menu")).not.toBeNull();
    const search = dialog.querySelector<HTMLInputElement>('[aria-label="搜索应用"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Example");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const option = dialog.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(option.textContent).toContain("Example Writer");
    expect(option.textContent).not.toContain("com.example.Writer");
    expect(dialog.textContent).not.toContain("请输入有效的应用 Bundle ID");
    await act(async () => option.click());
    expect(updateComputerHistorySettings).not.toHaveBeenCalled();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    await act(async () => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
    expect(updateComputerHistorySettings).toHaveBeenCalledWith({ memory: { syncEnabled: true }, observation: {
      defaultApplicationBehavior: "observe", defaultURLBehavior: "observe",
      rules: [{ scope: "app", bundleID: "com.example.Writer", behavior: "do_not_observe" }],
    } });
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
  });

  it("can limit both apps and websites to an explicit allowlist", async () => {
    const client = await renderWith(snapshot(), {
      listComputerHistoryApplications: vi.fn().mockResolvedValue([{ bundleId: "com.example.Writer", name: "Example Writer" }]),
    });
    act(() => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await act(async () => confirmationButton()!.click());
    const columns = [...document.querySelectorAll<HTMLElement>(".ch-source-dialog__column")];
    for (const column of columns) {
      const select = column.querySelector<HTMLSelectElement>("select")!;
      await act(async () => {
        select.value = "do_not_observe";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }
    act(() => columns[0]!.querySelector<HTMLButtonElement>(".ch-source-dialog__add")!.click());
    const appInput = document.querySelector<HTMLInputElement>('[aria-label="搜索应用"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(appInput, "Writer");
      appInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => document.querySelector<HTMLButtonElement>(".ch-source-dialog__app-option")!.click());
    act(() => columns[1]!.querySelector<HTMLButtonElement>(".ch-source-dialog__add")!.click());
    const domainInput = columns[1]!.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(domainInput, "example.com");
      domainInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => columns[1]!.querySelector<HTMLButtonElement>(".ch-source-dialog__add-field button")!.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
    expect(client.updateComputerHistorySettings).toHaveBeenCalledWith({ observation: {
      defaultApplicationBehavior: "do_not_observe", defaultURLBehavior: "do_not_observe",
      rules: [
        { scope: "app", bundleID: "com.example.Writer", behavior: "observe" },
        { scope: "url", urlDomain: "example.com", behavior: "observe" },
      ],
    } });
  });

  it("discards custom scope edits when canceled and never enables recording", async () => {
    const client = await renderWith(snapshot());
    act(() => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await act(async () => confirmationButton()!.click());
    const dialog = document.querySelector<HTMLElement>(".ch-source-dialog")!;
    act(() => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__add")!.click());
    act(() => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__footer button")!.click());
    expect(document.querySelector(".ch-source-dialog")).toBeNull();
    expect(client.updateComputerHistorySettings).not.toHaveBeenCalled();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("keeps recording off when saving the chosen scope fails", async () => {
    const client = await renderWith(snapshot(), {
      updateComputerHistorySettings: vi.fn().mockRejectedValue(new Error("settings unavailable")),
    });
    act(() => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await act(async () => confirmationButton()!.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
    expect(document.querySelector(".ch-source-dialog [role=alert]")?.textContent).toContain("settings unavailable");
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(document.querySelector(".ch-source-dialog")).not.toBeNull();
  });

  it("opens the same scope selector from the running settings without restarting", async () => {
    const initial = snapshot({ observation: { ...snapshot().observation, state: "running" } });
    const client = await renderWith(initial);
    expect(container.querySelector(".ch__sources-choose")?.textContent).toBe("选择");
    await act(async () => container.querySelector<HTMLButtonElement>(".ch__sources-choose")!.click());
    expect(document.querySelector(".ch-source-dialog__continue")?.textContent).toBe("保存");
    await act(async () => document.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
    expect(client.updateComputerHistorySettings).toHaveBeenCalledOnce();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("does not offer a separate Memory sync switch", async () => {
    await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running" } }));
    expect(container.textContent).not.toContain("同步到记忆");
    expect(container.querySelector('[aria-labelledby="computer-history-memory-sync-label"]')).toBeNull();
  });

  it("lets macOS users hide the menu bar recording indicator locally", async () => {
    Object.defineProperty(window, "memmy", { configurable: true, value: { platform: "darwin" } });
    await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running" } }));
    const toggle = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-tray-label"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(window.localStorage.getItem("memmy.computerHistory.trayIndicatorEnabled")).toBe("false");
  });

  it("never toggles an already running History off from the announcement", async () => {
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running" } }));
    await act(async () => requestComputerHistoryLaunchEnable(window.sessionStorage));
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(hasComputerHistoryLaunchEnable(window.sessionStorage)).toBe(false);
  });

  it("offers resume, rather than stop, for an announcement opened while paused", async () => {
    requestComputerHistoryLaunchEnable(window.sessionStorage);
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "paused" } }));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("开启电脑历史记录？");
    await act(async () => confirmationButton()!.click());
    expect(client.resumeComputerHistoryObservation).toHaveBeenCalledOnce();
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("does not show WeChat when the history snapshot has no WeChat source", async () => {
    await renderWith(snapshot());
    expect(container.querySelector("#computer-history-wechat-label")).toBeNull();
    expect(container.textContent).not.toContain("允许读取微信聊天");
  });

  it.each(["darwin", "win32"])("requires the full risk countdown before any WeChat preparation on %s", async (platform) => {
    vi.useFakeTimers();
    window.memmy = {
      platform,
      getFullDiskAccessStatus: vi.fn().mockResolvedValue(true),
    } as unknown as NonNullable<Window["memmy"]>;
    if (platform === "win32") document.body.classList.add("memmy-platform-windows");
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const client = await renderWith(disabled);
    const accessSwitch = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    await act(async () => accessSwitch.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("开启微信读取前，请了解以下说明");
    expect(dialogButton("我已登录")).toBeUndefined();
    expect(accessSwitch.getAttribute("aria-checked")).toBe("false");
    const waiting = dialogButton("我已知晓（3秒）")!;
    expect(waiting.disabled).toBe(true);
    act(() => waiting.click());
    expect(client.prepareComputerHistoryWeChatReader).not.toHaveBeenCalled();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
    expect(dialogButton("我已知晓（1秒）")?.disabled).toBe(true);
    act(() => dialogButton("我已知晓（1秒）")!.click());
    expect(client.prepareComputerHistoryWeChatReader).not.toHaveBeenCalled();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(dialogButton("我已知晓")?.disabled).toBe(false);
    expect(client.prepareComputerHistoryWeChatReader).not.toHaveBeenCalled();
    await act(async () => dialogButton("我已知晓")!.click());
    expect(dialogButton("我已登录")).toBeDefined();
    expect(client.prepareComputerHistoryWeChatReader).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
    document.body.classList.remove("memmy-platform-windows");
  });

  it.each(["darwin", "win32"].flatMap((platform) => ["cancel", "close", "escape"].map((dismissal) => [platform, dismissal])))
    ("keeps WeChat disabled after %s risk dialog %s and starts a fresh countdown on reopening", async (platform, dismissal) => {
      vi.useFakeTimers();
      window.memmy = { platform, getFullDiskAccessStatus: vi.fn().mockResolvedValue(true) } as unknown as NonNullable<Window["memmy"]>;
      if (platform === "win32") document.body.classList.add("memmy-platform-windows");
      const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
      const client = await renderWith(disabled);
      const accessSwitch = () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
      await act(async () => accessSwitch().click());
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(dialogButton("我已知晓（1秒）")?.disabled).toBe(true);
      if (dismissal === "cancel") await act(async () => dialogButton("取消")!.click());
      else if (dismissal === "close") await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
      else act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(accessSwitch().getAttribute("aria-checked")).toBe("false");
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(client.prepareComputerHistoryWeChatReader).not.toHaveBeenCalled();
      expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
      expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
      await act(async () => accessSwitch().click());
      expect(dialogButton("我已知晓（3秒）")?.disabled).toBe(true);
      expect(dialogButton("我已登录")).toBeUndefined();
      document.body.classList.remove("memmy-platform-windows");
    });

  it.each(["darwin", "win32"])("requires risk confirmation again after disabling a connected WeChat reader on %s", async (platform) => {
    vi.useFakeTimers();
    window.memmy = { platform, getFullDiskAccessStatus: vi.fn().mockResolvedValue(true) } as unknown as NonNullable<Window["memmy"]>;
    if (platform === "win32") document.body.classList.add("memmy-platform-windows");
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const connected = snapshot({ wechat: { enabled: true, connection: "connected", phase: null, error: null } });
    const client = await renderWith(disabled, {
      setComputerHistoryWeChatAccess: vi.fn().mockImplementation(async (enabled) => enabled ? connected : disabled),
      connectComputerHistoryWeChat: vi.fn().mockResolvedValue(connected),
    });
    const accessSwitch = () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    await act(async () => dialogButton("我已登录")!.click());
    expect(client.connectComputerHistoryWeChat).toHaveBeenCalledOnce();
    expect(accessSwitch().getAttribute("aria-checked")).toBe("true");
    await act(async () => dialogButton("完成")?.click());
    await act(async () => accessSwitch().click());
    expect(client.setComputerHistoryWeChatAccess).toHaveBeenLastCalledWith(false);
    expect(accessSwitch().getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const preparationCalls = vi.mocked(client.prepareComputerHistoryWeChatReader).mock.calls.length;
    await act(async () => accessSwitch().click());
    expect(dialogButton("我已知晓（3秒）")?.disabled).toBe(true);
    expect(dialogButton("我已登录")).toBeUndefined();
    expect(client.prepareComputerHistoryWeChatReader).toHaveBeenCalledTimes(preparationCalls);
    expect(client.setComputerHistoryWeChatAccess).toHaveBeenCalledTimes(2);
    expect(client.connectComputerHistoryWeChat).toHaveBeenCalledOnce();
    document.body.classList.remove("memmy-platform-windows");
  });

  it("keeps WeChat off until risk confirmation and connection both finish", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const connecting = snapshot({ wechat: { enabled: true, connection: "connecting",
      phase: "awaiting_wechat_login", error: null } });
    const connected = snapshot({ wechat: { enabled: true, connection: "connected", phase: null, error: null } });
    const setComputerHistoryWeChatAccess = vi.fn().mockResolvedValue(disabled);
    const connectComputerHistoryWeChat = vi.fn().mockResolvedValue(connecting);
    const getComputerHistory = vi.fn().mockResolvedValue(disabled);
    await renderWith(disabled, {
      getComputerHistory, setComputerHistoryWeChatAccess, connectComputerHistoryWeChat,
    });
    const accessSwitch = () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    expect(accessSwitch().getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).not.toContain("连接微信");

    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    const notice = document.querySelector('[role="dialog"]');
    expect(setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(notice?.textContent).toContain("先登录微信");
    expect(notice?.textContent).toContain("我已登录");
    expect(notice?.textContent).not.toContain("现在轮到你");
    expect(notice?.textContent).not.toContain("不需要小号");
    await act(async () => dialogButton("取消")!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(accessSwitch().getAttribute("aria-checked")).toBe("false");
    expect(connectComputerHistoryWeChat).not.toHaveBeenCalled();

    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    getComputerHistory.mockResolvedValue(connected);
    await act(async () => dialogButton("我已登录")!.click());
    expect(setComputerHistoryWeChatAccess).toHaveBeenCalledTimes(1);
    expect(setComputerHistoryWeChatAccess).toHaveBeenCalledWith(true);
    expect(connectComputerHistoryWeChat).toHaveBeenCalledOnce();
    expect(accessSwitch().getAttribute("aria-checked")).toBe("false");
    expect(accessSwitch().disabled).toBe(true);
    expect(container.textContent).toContain("请完成电脑上的微信登录及手机确认");
    expect(container.textContent).not.toContain("连接微信");

    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(accessSwitch().getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).not.toContain("已连接，电脑历史记录开启时将读取新消息。");
  });

  it("asks for Full Disk Access before starting the WeChat reader", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const connecting = snapshot({ wechat: { enabled: true, connection: "connecting",
      phase: "awaiting_wechat_login", error: null } });
    const setComputerHistoryWeChatAccess = vi.fn().mockResolvedValue(disabled);
    const connectComputerHistoryWeChat = vi.fn().mockResolvedValue(connecting);
    let granted = false;
    const openExternal = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "memmy", {
      configurable: true,
      value: { getFullDiskAccessStatus: vi.fn(async () => granted), openExternal },
    });
    await renderWith(disabled, { setComputerHistoryWeChatAccess, connectComputerHistoryWeChat });
    const accessSwitch = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    await act(async () => accessSwitch.click());
    await confirmWeChatRisk();
    expect(connectComputerHistoryWeChat).not.toHaveBeenCalled();
    expect(setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(dialogButton("我已登录")).toBeUndefined();
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => dialogButton("打开 Memmy 的完全磁盘访问")!.click());
    expect(openExternal).toHaveBeenCalledWith("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Memmy 需要完全磁盘访问");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("重启后重新打开");
    expect(readWeChatPermissionReturn()).not.toBeNull();

    granted = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(connectComputerHistoryWeChat).not.toHaveBeenCalled();
    expect(accessSwitch.getAttribute("aria-checked")).toBe("false");
    await act(async () => dialogButton("取消")!.click());
    expect(readWeChatPermissionReturn()).toBeNull();
  });

  it("returns to the WeChat switch once after a restart without enabling or connecting", async () => {
    const disabled = snapshot({ histories: [], workflows: [], wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const getComputerHistoryPermissionSessionId = vi.fn().mockResolvedValue("old-process");
    window.memmy = { getComputerHistoryPermissionSessionId } as unknown as NonNullable<Window["memmy"]>;
    await rememberWeChatPermissionReturn();
    getComputerHistoryPermissionSessionId.mockResolvedValue("new-process");
    const client = await renderWith(disabled);
    expect(container.textContent).not.toContain("已回到微信读取设置");
    expect(container.querySelector('[aria-labelledby="computer-history-wechat-label"]')?.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(readWeChatPermissionReturn()).toBeNull();
  });

  it("stops before WeChat consent when the Full Disk Access check fails", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    window.memmy = { getFullDiskAccessStatus: vi.fn().mockRejectedValue(new Error("native probe failed")) } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(disabled);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!.click());
    await confirmWeChatRisk();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("暂时无法确认完全磁盘访问权限");
    expect(dialogButton("我已登录")).toBeUndefined();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
  });

  it("saves the settings destination before an explicit permission restart", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const restartForComputerHistoryPermissions = vi.fn(async () => {
      expect(readWeChatPermissionReturn()?.sessionId).toBe("current-process");
    });
    window.memmy = {
      getFullDiskAccessStatus: vi.fn().mockResolvedValue(false),
      getComputerHistoryPermissionSessionId: vi.fn().mockResolvedValue("current-process"),
      restartForComputerHistoryPermissions,
      openExternal: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(disabled);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!.click());
    await confirmWeChatRisk();
    await act(async () => dialogButton("打开 Memmy 的完全磁盘访问")!.click());
    await act(async () => dialogButton("重启 Memmy")!.click());
    expect(restartForComputerHistoryPermissions).toHaveBeenCalledOnce();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
  });

  it("ignores an old login permission check after canceling and reopening", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const oldCheck = deferred<boolean>();
    window.memmy = {
      getFullDiskAccessStatus: vi.fn().mockResolvedValueOnce(true).mockReturnValueOnce(oldCheck.promise).mockResolvedValue(true),
    } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(disabled);
    const accessSwitch = () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    act(() => dialogButton("我已登录")!.click());
    act(() => dialogButton("取消")!.click());
    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    await act(async () => oldCheck.resolve(true));
    expect(dialogButton("我已登录")).toBeDefined();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
    await act(async () => dialogButton("我已登录")!.click());
    expect(client.connectComputerHistoryWeChat).toHaveBeenCalledOnce();
  });

  it("ignores an old settings request after canceling and reopening", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const oldSession = deferred<string>();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.memmy = {
      getFullDiskAccessStatus: vi.fn().mockResolvedValue(false),
      getComputerHistoryPermissionSessionId: vi.fn().mockReturnValueOnce(oldSession.promise).mockResolvedValue("current-process"),
      openExternal,
    } as unknown as NonNullable<Window["memmy"]>;
    await renderWith(disabled);
    const accessSwitch = () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    act(() => dialogButton("打开 Memmy 的完全磁盘访问")!.click());
    act(() => dialogButton("取消")!.click());
    await act(async () => accessSwitch().click());
    await confirmWeChatRisk();
    await act(async () => oldSession.resolve("current-process"));
    expect(openExternal).not.toHaveBeenCalled();
    expect(readWeChatPermissionReturn()).toBeNull();
    await act(async () => dialogButton("打开 Memmy 的完全磁盘访问")!.click());
    expect(openExternal).toHaveBeenCalledOnce();
    expect(readWeChatPermissionReturn()?.sessionId).toBe("current-process");
  });

  it("explains a failed System Settings action without claiming it opened", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    window.memmy = {
      getFullDiskAccessStatus: vi.fn().mockResolvedValue(false),
      openExternal: vi.fn().mockRejectedValue(new Error("open failed")),
      restartForComputerHistoryPermissions: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(disabled);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!.click());
    await confirmWeChatRisk();
    await act(async () => dialogButton("打开 Memmy 的完全磁盘访问")!.click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("未能打开系统设置或重启 Memmy");
    expect(dialogButton("重启 Memmy")).toBeUndefined();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
  });

  it("does not ask Windows for Full Disk Access before connecting WeChat", async () => {
    vi.useFakeTimers();
    document.body.classList.add("memmy-platform-windows");
    try {
      const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
      const setComputerHistoryWeChatAccess = vi.fn().mockResolvedValue(disabled);
      const connectComputerHistoryWeChat = vi.fn().mockResolvedValue(disabled);
      const getFullDiskAccessStatus = vi.fn(async () => false);
      Object.defineProperty(window, "memmy", {
        configurable: true,
        value: { getFullDiskAccessStatus, openExternal: vi.fn() },
      });
      await renderWith(disabled, { setComputerHistoryWeChatAccess, connectComputerHistoryWeChat });
      act(() => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!.click());
      await confirmWeChatRisk();
      await act(async () => dialogButton("我已登录")!.click());
      expect(getFullDiskAccessStatus).not.toHaveBeenCalled();
      expect(connectComputerHistoryWeChat).toHaveBeenCalledOnce();
    } finally {
      document.body.classList.remove("memmy-platform-windows");
    }
  });

  it("turns WeChat back off when connection does not finish", async () => {
    vi.useFakeTimers();
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const setComputerHistoryWeChatAccess = vi.fn().mockImplementation(async (enabled: boolean) => (
      snapshot({ wechat: { enabled, connection: enabled ? "needs_setup" : "disabled", phase: null, error: null } })
    ));
    const connectComputerHistoryWeChat = vi.fn().mockRejectedValue(new Error("key_capture_crashed"));
    await renderWith(disabled, { setComputerHistoryWeChatAccess, connectComputerHistoryWeChat });
    const accessSwitch = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    await act(async () => accessSwitch.click());
    await confirmWeChatRisk();
    await act(async () => dialogButton("我已登录")!.click());
    expect(setComputerHistoryWeChatAccess.mock.calls.map((call) => call[0])).toEqual([true, false]);
    expect(accessSwitch.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("微信连接组件意外退出");
    expect(container.textContent).not.toContain("key_capture_crashed");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("微信连接组件意外退出");
    expect(container.textContent).not.toContain("连接微信");
  });

  it("closes an unfinished WeChat authorization instead of offering a connect button", async () => {
    const unfinished = snapshot({ wechat: { enabled: true, connection: "needs_setup", phase: null, error: null } });
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const setComputerHistoryWeChatAccess = vi.fn().mockResolvedValue(disabled);
    await renderWith(unfinished, { setComputerHistoryWeChatAccess });
    const accessSwitch = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    expect(accessSwitch.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).not.toContain("连接微信");
    expect(setComputerHistoryWeChatAccess).toHaveBeenCalledWith(false);
    expect(container.textContent).not.toContain("未授权");
  });

  it("turns off a connected WeChat reader from the same switch", async () => {
    const connected = snapshot({ wechat: { enabled: true, connection: "connected", phase: null, error: null } });
    const disabled = snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const setComputerHistoryWeChatAccess = vi.fn().mockResolvedValue(disabled);
    await renderWith(connected, { setComputerHistoryWeChatAccess });
    const accessSwitch = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    expect(accessSwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => accessSwitch.click());
    expect(setComputerHistoryWeChatAccess).toHaveBeenCalledWith(false);
    expect(accessSwitch.getAttribute("aria-checked")).toBe("false");
  });

  it("shows a Memory sync failure and a pending history deletion separately", async () => {
    const sources = () => container.querySelector<HTMLElement>('section[aria-label="采集范围"]')!;
    await renderWith(snapshot({ memorySync: { lastSyncedAt: null, error: "service unavailable", pendingDeletionCount: 0 } }));
    expect(sources().textContent).toContain("记忆同步暂未成功");
    expect(sources().textContent).toContain("service unavailable");

    await renderWith(snapshot({ memorySync: { lastSyncedAt: null, error: "service unavailable", pendingDeletionCount: 1 } }));
    expect(sources().textContent).toContain("对应记忆尚未删除完成");
    expect(sources().textContent).not.toContain("记忆同步暂未成功");
  });

  it("groups multiple History sources into one crystallized Skill shortcut", async () => {
    const onOpenSkill = vi.fn();
    const first = snapshot().histories[0]!;
    const memoryClient = { getMemory: vi.fn().mockResolvedValue({
      item: { title: "My crystallized Skill", memoryLayer: "Skill", status: "activated" },
    }) } as unknown as MemoryRuntimeClient;
    const initial = snapshot({ histories: [
      { ...first, skillMemoryIds: ["skill-memory-1"] },
      { ...first, id: "history-2", title: "Second recording", skillMemoryIds: ["skill-memory-1"] },
    ] });
    await renderWith(initial, {}, { memoryClient, onOpenSkill });

    expect(container.querySelector(".ch__skills-button")?.textContent).toContain("(1)");
    act(() => { container.querySelector<HTMLButtonElement>(".ch__skills-button")?.click(); });
    await act(async () => Promise.resolve());
    expect(memoryClient.getMemory).toHaveBeenCalledExactlyOnceWith("skill-memory-1");
    expect(container.querySelectorAll(".ch__skill-list li")).toHaveLength(1);
    expect(container.querySelector(".ch__skill-list")?.textContent).toContain("My crystallized Skill");
    expect(container.querySelector(".ch__skill-list")?.textContent).toContain("来源记录 2 条");
    act(() => { container.querySelector<HTMLButtonElement>(".ch__skill-list li button")?.click(); });
    expect(onOpenSkill).toHaveBeenCalledExactlyOnceWith("skill-memory-1");
  });

  it("hides the Skill shortcut when no History evidence has produced one", async () => {
    await renderWith(snapshot(), {}, { onOpenSkill: vi.fn() });
    expect(container.querySelector(".ch__skills-button")).toBeNull();
  });

  it("opens the synced History observation in the Memory page", async () => {
    const onOpenMemory = vi.fn();
    const initial = snapshot({ histories: [{ ...snapshot().histories[0]!, memoryId: "memory-observation-1" }] });
    await renderWith(initial, {}, { onOpenMemory });
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="在记忆中查看My recording"]')!.click());
    expect(onOpenMemory).toHaveBeenCalledExactlyOnceWith("memory-observation-1");
  });

  it("keeps the processing hint until skipped, then shows the available description", async () => {
    vi.useFakeTimers();
    const base = { ...snapshot().histories[0]!, description: "Saved activity details." };
    const getComputerHistory = vi.fn().mockResolvedValueOnce(snapshot({ histories: [{ ...base, summaryStatus: "pending" }] }))
      .mockResolvedValue(snapshot({ histories: [{ ...base, summaryStatus: "skipped" }] }));
    await renderWith(snapshot(), { getComputerHistory });
    expect(container.querySelector(".ch-entry__summary")?.textContent).toBe(base.description);
    expect(container.querySelector(".ch-entry__summary[role=status]")?.textContent).toContain("原始活动已保存，摘要正在整理或更新");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.querySelector(".ch-entry__summary")?.textContent).toBe(base.description);
    expect(container.querySelector(".ch-entry__summary[role=status]")).toBeNull();
  });

  it("renders each L1 verbatim and folds the segment when its closed rollup first appears", async () => {
    vi.useFakeTimers();
    const base = snapshot().histories[0]!;
    const segment = { ...base, title: "分段原题", description: "分段的 L1 正文。", memoryId: "segment-l1" };
    const rollup = { ...base, id: "window", sourceType: "rollup" as const, summaryWindow: "6h" as const,
      coveredHistoryIds: [segment.id], title: "Six-hour review", description: "A distinct consolidated decision.", memoryId: "window-l1" };
    const getComputerHistory = vi.fn().mockResolvedValueOnce(snapshot({ histories: [segment] }))
      .mockResolvedValue(snapshot({ histories: [rollup, segment] }));
    const onOpenMemory = vi.fn();
    await renderWith(snapshot(), { getComputerHistory }, { onOpenMemory });
    for (const row of [segment, rollup]) {
      expect(container.querySelector(".ch-entry h3")?.textContent).toBe(row.title);
      expect(container.querySelector(".ch-entry__summary")?.textContent).toBe(row.description);
      expect(container.querySelectorAll(".ch-entry h3")).toHaveLength(1);
      act(() => container.querySelector<HTMLButtonElement>(`[aria-label="在记忆中查看${row.title}"]`)!.click());
      expect(onOpenMemory).toHaveBeenLastCalledWith(row.memoryId);
      await act(async () => vi.advanceTimersByTimeAsync(5000));
    }
  });

  it("lets a user exclude an installed application from History", async () => {
    const saved = { observation: {
      defaultApplicationBehavior: "observe" as const, defaultURLBehavior: "observe" as const,
      rules: [] as Array<{ scope: "app"; bundleID: string; behavior: "do_not_observe" }>,
    } };
    const updateComputerHistorySettings = vi.fn().mockImplementation(async (settings) => {
      saved.observation = settings.observation;
      return settings;
    });
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running" } }), {
      getComputerHistorySettings: vi.fn().mockImplementation(async () => saved),
      listComputerHistoryApplications: vi.fn().mockResolvedValue([{ bundleId: "com.example.Notes", name: "Example Notes" }]),
      updateComputerHistorySettings,
    });
    expect(container.querySelector(".ch__sources-choose")?.textContent).toBe("选择");
    await act(async () => container.querySelector<HTMLButtonElement>(".ch__sources-choose")!.click());
    const dialog = document.querySelector<HTMLElement>(".ch-source-dialog")!;
    act(() => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__add")!.click());
    const search = dialog.querySelector<HTMLInputElement>('[aria-label="搜索应用"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "ding");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog.textContent).toContain("没有找到应用");
    expect(dialog.textContent).not.toContain("请输入有效的应用 Bundle ID");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Example");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog.textContent).toContain("Example Notes");
    expect(dialog.querySelector(".ch-source-dialog__app-option small")).toBeNull();
    await act(async () => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__app-option")!.click());
    expect(updateComputerHistorySettings).not.toHaveBeenCalled();
    await act(async () => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
    expect(updateComputerHistorySettings).toHaveBeenCalledWith({ observation: {
      defaultApplicationBehavior: "observe", defaultURLBehavior: "observe",
      rules: [{ scope: "app", bundleID: "com.example.Notes", behavior: "do_not_observe" }],
    } });
    expect(client.getApplicationIcon).toHaveBeenCalledWith("com.example.Notes");
    expect(container.querySelector(".ch__sources-choose")?.textContent).toBe("已选中 1 项");
  });

  it("finds personal WeChat by its Chinese alias without changing WeChat consent", async () => {
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running" } }), {
      listComputerHistoryApplications: vi.fn().mockResolvedValue([
        { bundleId: "com.tencent.xinWeChat", name: "WeChat" },
        { bundleId: "com.tencent.WeWorkMac", name: "企业微信" },
        { bundleId: "com.example.wechat", name: "Other Chat" },
      ]),
    });
    await act(async () => container.querySelector<HTMLButtonElement>(".ch__sources-choose")!.click());
    const dialog = document.querySelector<HTMLElement>(".ch-source-dialog")!;
    act(() => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__add")!.click());
    const search = dialog.querySelector<HTMLInputElement>('[aria-label="搜索应用"]')!;
    const searchFor = async (query: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, query);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const options = () => [...dialog.querySelectorAll<HTMLButtonElement>('[role="option"]')];

    await searchFor("企业微信");
    expect(options()).toHaveLength(1);
    expect(options()[0]!.textContent).toContain("企业微信");
    await searchFor("微信");
    expect(options()).toHaveLength(2);
    expect(options().some((option) => option.textContent?.includes("Other Chat"))).toBe(false);
    const personalWeChat = options().find((option) => option.textContent?.includes("WeChat"))!;
    await act(async () => personalWeChat.click());
    await act(async () => dialog.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
    expect(client.updateComputerHistorySettings).toHaveBeenCalledWith({ observation: {
      defaultApplicationBehavior: "observe", defaultURLBehavior: "observe",
      rules: [{ scope: "app", bundleID: "com.tencent.xinWeChat", behavior: "do_not_observe" }],
    } });
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
  });

  it("shows missing permissions as setup, and cancellation survives subsequent polls and actions", async () => {
    vi.useFakeTimers();
    const missing = snapshot({ observation: { ...snapshot().observation, permissions: { supported: true, accessibility: false, inputMonitoring: false } } });
    const client = await renderWith(snapshot(), {
      startComputerHistoryObservation: vi.fn().mockResolvedValue(missing),
      getComputerHistory: vi.fn().mockResolvedValue(missing),
      checkComputerHistoryPermissions: vi.fn().mockResolvedValue(missing.observation.permissions),
      openComputerHistoryPermission: vi.fn().mockResolvedValue(missing.observation.permissions),
      clearComputerHistories: vi.fn().mockResolvedValue(missing),
    });
    expect(document.querySelector(".ch__permission-dialog")).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await confirmStart();
    expect(document.querySelector(".ch__permission-dialog")).not.toBeNull();
    expect(container.textContent).not.toContain("记录失败");
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(readHistoryPermissionSetup()).toBe("start");
    await act(async () => document.querySelector<HTMLButtonElement>('.ch__permission-dialog button[aria-label="关闭"]')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(document.querySelector(".ch__permission-dialog")).toBeNull();
    expect(readHistoryPermissionSetup()).toBeNull();
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
  });

  it.each(["stop", "poll"])("does not reopen permission setup on %s when only Input Monitoring is missing", async (action) => {
    vi.useFakeTimers();
    const permissions = { supported: true, accessibility: true, inputMonitoring: false };
    const stopped = snapshot({ observation: { ...snapshot().observation, state: "stopped", permissions } });
    const running = snapshot({ observation: { ...snapshot().observation, state: "running", permissions } });
    const client = await renderWith(running, {
      stopComputerHistoryObservation: vi.fn().mockResolvedValue(stopped),
      checkComputerHistoryPermissions: vi.fn().mockResolvedValue(permissions),
    });
    if (action === "stop") {
      await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
      expect(client.stopComputerHistoryObservation).toHaveBeenCalledOnce();
    } else {
      vi.mocked(client.getComputerHistory).mockResolvedValue(stopped);
      await act(async () => vi.advanceTimersByTimeAsync(5000));
    }
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector(".ch__permission-dialog")).toBeNull();
    expect(readHistoryPermissionSetup()).toBeNull();
  });

  it.each([true, false])("restores setup after app restart with Input Monitoring=%s", async (inputMonitoring) => {
    saveHistoryPermissionSetup("start", "old-process");
    window.memmy = { getComputerHistoryPermissionSessionId: vi.fn().mockResolvedValue("new-process") } as unknown as NonNullable<Window["memmy"]>;
    const ready = { supported: true, accessibility: true, inputMonitoring };
    const client = await renderWith(snapshot(), {
      checkComputerHistoryPermissions: vi.fn().mockResolvedValue(ready),
      openComputerHistoryPermission: vi.fn(),
      startComputerHistoryObservation: vi.fn().mockResolvedValue(snapshot({ observation: { ...snapshot().observation, state: "running", permissions: ready } })),
    });
    expect(client.checkComputerHistoryPermissions).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
    expect(readHistoryPermissionSetup()).toBeNull();
    expect(document.querySelector(".ch__permission-dialog")).toBeNull();
  });

  it("replaces Recording with Tokens exhausted without hiding or stopping existing history, then recovers", async () => {
    const initial = snapshot({ observation: { ...snapshot().observation, state: "running" } });
    const client = await renderWith(initial);
    expect(container.querySelector(".ch__recording-status")?.textContent).toContain("采集中");
    const historyTitle = container.textContent!.includes("My recording");
    expect(historyTitle).toBe(true);
    await act(async () => root.render(page(client, true)));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("Token 已用完");
    expect(container.querySelector(".ch__recording-status")?.className).not.toContain("memory-pill--processing");
    expect(container.textContent).toContain("My recording");
    expect(container.textContent).toContain("You opened Notes and drafted a short entry.");
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.clearComputerHistories).not.toHaveBeenCalled();
    await act(async () => root.render(page(client, false)));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("采集中");
    expect(container.textContent).toContain("My recording");
  });

  it("ignores exhausted account tokens once History is using the selected BYOK model", async () => {
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running", modelSource: "byok" } }));
    await act(async () => root.render(page(client, true)));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("采集中");
    expect(container.querySelector(".ch__quota-description")).toBeNull();
    expect(container.textContent).toContain("My recording");
  });

  it("shows BYOK quota errors without an account balance, retains history, and recovers", async () => {
    vi.useFakeTimers();
    const initial = snapshot({ observation: { ...snapshot().observation, state: "running",
      narrationError: "Insufficient balance", narrationErrorCategory: "quota_exhausted" } });
    const client = await renderWith(initial);
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("Token 已用完");
    expect(container.querySelector(".ch__quota-description")?.textContent).toBe("暂时无法生成新的历史摘要，已有记录仍可查看。");
    expect(container.textContent).toContain("My recording");
    expect(container.textContent).not.toContain("Insufficient balance");
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
    vi.mocked(client.getComputerHistory).mockResolvedValue(snapshot({ observation: { ...snapshot().observation, state: "running" } }));
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("采集中");
    expect(container.querySelector(".ch__quota-description")).toBeNull();
    expect(container.textContent).toContain("My recording");
  });

  it.each([
    ["zh-CN", "history_summary_accounting_unavailable", "摘要用量记录暂未同步，将稍后自动重试。"],
    ["en-US", "history_summary_accounting_unavailable", "Summary usage records have not synced yet. Memmy will retry automatically shortly."],
    ["zh-CN", "history_summary_budget_unavailable", "暂时无法确认自定义 API Key 的 Token 用量和限额，将稍后自动重试。"],
    ["en-US", "history_summary_budget_unavailable", "Custom API key token usage and limits cannot be confirmed right now. Memmy will retry automatically shortly."],
    ["zh-CN", "history_summary_budget_paused", "已达到自定义 API Key 的记忆 Token 限额，摘要生成已暂停。您可以在「Token 用量」设置中调整限额。"],
    ["en-US", "history_summary_budget_paused", "The memory token limit for your custom API key has been reached. Summary generation is paused. You can adjust the limit in Token usage settings."],
  ] as const)("explains %s BYOK summary status %s without exposing its machine code", async (language, narrationError, message) => {
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running", modelSource: "byok", narrationError } }));
    await act(async () => root.render(page(client, false, {}, language)));
    expect(container.querySelector(".ch__notices [role=alert]")?.textContent).toBe(message);
    expect(container.textContent).not.toContain(narrationError);
    expect(container.textContent).toContain("My recording");
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.clearComputerHistories).not.toHaveBeenCalled();
  });

  it.each([
    ["account", "history_summary_budget_unavailable"], ["account", "history_summary_budget_paused"],
    [null, "history_summary_budget_unavailable"], [undefined, "history_summary_budget_paused"],
  ] as const)("hides custom-key budget notices for source %s and error %s", async (modelSource, narrationError) => {
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running", modelSource, narrationError } }));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("采集中");
    expect(container.querySelector(".ch__notices")).toBeNull();
    await act(async () => root.render(page(client, true)));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("Token 已用完");
    expect(container.querySelector(".ch__notices")).toBeNull();
    expect(container.textContent).not.toContain("自定义 API Key");
    expect(container.textContent).toContain("My recording");
  });

  it.each(["429 Too many requests", "Network unavailable", "Invalid API key"])("does not show quota exhaustion for %s", async (narrationError) => {
    await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running", narrationError } }));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("采集中");
    expect(container.querySelector(".ch__quota-description")).toBeNull();
    const notices = container.querySelector(".ch__notices");
    expect(notices?.querySelector('[role="alert"]')?.textContent).toContain(narrationError);
    expect(container.querySelector(".memory-panel__header")?.nextElementSibling).toBe(notices);
    expect(notices?.nextElementSibling).toBe(container.querySelector(".ch__settings-card"));
    expect(container.textContent).toContain("My recording");
  });

  it.each(["paused", "stopped", "failed"] as const)("shows exhausted quota with history still readable when observation is %s", async (state) => {
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state } }));
    await act(async () => root.render(page(client, true)));
    expect(container.querySelector(".ch__recording-status")?.textContent).toBe("Token 已用完");
    expect(container.textContent).toContain("My recording");
    expect(container.querySelector('[aria-label="打开 My recording 的完整 Markdown"]')).not.toBeNull();
  });

  it("opens history directly without an introduction or automatic recording on a fresh installation", async () => {
    const client = await renderWith(snapshot());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector('button.ch__info')?.getAttribute("aria-label")).toBe("了解更多");
    expect(client.getComputerHistory).toHaveBeenCalledOnce();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("explains recording on hover and click without opening the introduction or starting recording", async () => {
    const client = await renderWith(snapshot());
    const info = container.querySelector<HTMLButtonElement>('button.ch__info')!;
    const tooltip = () => document.querySelector('[role="tooltip"]');
    act(() => { info.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(tooltip()?.textContent).toBe("Memmy 会将前台应用中可读取的活动和文字整理为摘要。图片、声音和无法读取的内容不会被完整记录。你可以删除单条记录或清除历史记录，控制 Memmy 可以引用的内容。");
    expect(tooltip()?.getAttribute("aria-hidden")).toBe("false");
    act(() => { info.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    expect(tooltip()?.getAttribute("aria-hidden")).toBe("true");
    act(() => { info.click(); });
    act(() => { info.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    expect(tooltip()?.getAttribute("aria-hidden")).toBe("false");
    act(() => { info.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(tooltip()?.getAttribute("aria-hidden")).toBe("true");
    act(() => { info.click(); });
    act(() => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(tooltip()?.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("keeps recording and read-only artifacts on the page, and requires two clicks to delete", async () => {
    const initial = snapshot();
    const afterDelete = snapshot({ histories: [], workflows: [] });
    const deleteComputerHistory = vi.fn().mockResolvedValue(afterDelete);
    const client = {
      getComputerHistory: vi.fn().mockResolvedValue(initial),
      deleteComputerHistory,
      getComputerHistorySettings: vi.fn().mockResolvedValue({ observation: {
        defaultApplicationBehavior: "observe", defaultURLBehavior: "observe", rules: [],
      } }),
      listComputerHistoryApplications: vi.fn().mockResolvedValue([]),
      startComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      pauseComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      resumeComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      stopComputerHistoryObservation: vi.fn().mockResolvedValue(initial),
      pinComputerHistory: vi.fn().mockResolvedValue(initial),
      getApplicationIcon: vi.fn().mockResolvedValue(null),
    } as unknown as MemmyAgentClient;

    await act(async () => {
      root.render(page(client));
    });

    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    // The timeline reads as a summary: each entry carries its own account.
    expect(container.textContent).toContain("You opened Notes and drafted a short entry.");
    expect(container.textContent).toContain("Workflow");
    expect(container.textContent).not.toContain("本次示范目标");
    expect(container.textContent).not.toContain("起始页面 URL");
    expect(container.textContent).not.toContain("运行 CUA 冒烟测试");
    // The account is the whole entry: the markdown body never reaches the page.
    expect(container.textContent).not.toContain("Recorded steps.");

    const deleteButton = container.querySelector<HTMLButtonElement>('[aria-label="删除 My recording"]');
    expect(deleteButton).not.toBeNull();
    act(() => deleteButton?.click());
    expect(deleteComputerHistory).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="确认删除 My recording"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="确认删除 My recording"]')?.click();
    });
    expect(deleteComputerHistory).toHaveBeenCalledWith("history-1");
    expect(container.querySelector(".ch__intro")).not.toBeNull();
    expect(container.textContent).not.toContain("还没有记录");
  });

  it("shows only what the model wrote, and names applications by their icon", async () => {
    await renderWith(snapshot());

    expect(container.textContent).toContain("My recording");
    expect(container.textContent).toContain("You opened Notes and drafted a short entry.");
    // The four frontmatter fields are the whole contract: neither the
    // frontmatter itself nor the markdown body belongs on the page.
    expect(container.textContent).not.toContain("capture_policy");
    expect(container.textContent).not.toContain("Recorded steps.");
    // An application is an icon, with the bundle id kept for the reader who
    // hovers or uses a screen reader.
    expect(container.querySelector('[aria-label="com.apple.Notes"]')).not.toBeNull();
  });

  it("opens an entry's complete Markdown file through the desktop bridge", async () => {
    const openComputerHistoryMarkdown = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "memmy", {
      configurable: true,
      value: { openComputerHistoryMarkdown },
    });
    await renderWith(snapshot());

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="打开 My recording 的完整 Markdown"]')?.click();
    });

    expect(openComputerHistoryMarkdown).toHaveBeenCalledWith("/tmp/history-1.md");
    expect(openComputerHistoryMarkdown).toHaveBeenCalledTimes(1);
  });

  it("shows a readable error when the desktop cannot open the Markdown file", async () => {
    Object.defineProperty(window, "memmy", {
      configurable: true,
      value: { openComputerHistoryMarkdown: vi.fn().mockRejectedValue(new Error("no default editor")) },
    });
    await renderWith(snapshot());

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="打开 My recording 的完整 Markdown"]')?.click();
    });

    expect(container.textContent).toContain("打开 Markdown 失败：no default editor");
  });

  it("keeps a current window at ten-minute resolution", async () => {
    const base = {
      applications: [] as string[],
      coveredHistoryIds: [] as string[],
      eventStreamPath: null,
      pinned: false,
      sourceType: "captured" as const,
      markdown: "## Memory summary\n\nbody",
      filePath: "/tmp/x.md",
    };
    // A rollup whose six hours have not elapsed is still being rewritten, so
    // the segments under it are the better account and it stays out of the way.
    // Anchor the fixture at local noon so the assertion remains stable when
    // the suite runs around midnight in UTC or in the developer's timezone.
    const now = new Date();
    now.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const openWindow = new Date(now.getTime() - 60 * 60_000);
    const segment = new Date(now.getTime() - 30 * 60_000);
    await renderWith(snapshot({
      histories: [
        { ...base, id: "rollup", title: "A whole window", description: "Overview.", sourceType: "rollup", summaryWindow: "6h" as const, coveredHistoryIds: ["moment"], createdAt: openWindow.toISOString() },
        { ...base, id: "moment", title: "One moment", description: "Detail.", summaryWindow: "10min" as const, createdAt: segment.toISOString() },
      ],
    }));

    expect(container.textContent).toContain("今天");
    expect(container.textContent).toContain("One moment");
    expect(container.textContent).not.toContain("A whole window");
  });

  it("names each part of the day once", async () => {
    const base = {
      applications: [] as string[],
      coveredHistoryIds: [] as string[],
      eventStreamPath: null,
      pinned: false,
      sourceType: "captured" as const,
      markdown: "## Memory summary\n\nbody",
      filePath: "/tmp/x.md",
      summaryWindow: "6h" as const,
    };
    const day = new Date(Date.now() - 2 * 86_400_000);
    const at = (hour: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour).toISOString();
    await renderWith(snapshot({
      histories: [
        { ...base, id: "evening", title: "Evening window", description: "d", createdAt: at(18) },
        { ...base, id: "afternoon", title: "Afternoon window", description: "d", createdAt: at(12) },
        { ...base, id: "morning", title: "Morning window", description: "d", createdAt: at(6) },
        { ...base, id: "night", title: "Night window", description: "d", createdAt: at(0) },
      ],
    }));

    // The window before six used to read as morning too, which is how a day
    // came to show two of them.
    const labels = [...container.querySelectorAll(".ch-entry__when")].map((node) => node.textContent);
    expect(labels).toEqual(["晚上", "下午", "上午", "凌晨"]);
  });

  it("offers no keep on a six-hour summary, and no delete on the window being recorded", async () => {
    const base = {
      applications: [] as string[],
      coveredHistoryIds: [] as string[],
      eventStreamPath: null,
      pinned: false,
      sourceType: "captured" as const,
      markdown: "## Memory summary\n\nbody",
      filePath: "/tmp/x.md",
    };
    const past = new Date(Date.now() - 2 * 86_400_000);
    past.setHours(6, 0, 0, 0);
    const now = new Date();
    const segmentId = "2026-09-11T02-10-00Z";
    await renderWith(snapshot({
      observation: { state: "running", startedAt: now.toISOString(), segmentId, segmentStartedAt: now.toISOString(), error: null, narrationError: null },
      histories: [
        { ...base, id: `${segmentId}-10min-summary`, title: "Being recorded", description: "d", summaryWindow: "10min" as const, createdAt: now.toISOString() },
        { ...base, id: "rollup", title: "A morning", description: "d", summaryWindow: "6h" as const, createdAt: past.toISOString() },
      ],
    }));

    // A rollup owns no raw events: keeping it used to keep someone else's.
    expect(container.querySelector('[aria-label="保留 A morning"]')).toBeNull();
    expect(container.querySelector('[aria-label="保留 Being recorded"]')).not.toBeNull();
    // Deleting the open window removed the directory the recorder writes to.
    expect(container.querySelector<HTMLButtonElement>('[aria-label="删除 Being recorded"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[aria-label="删除 A morning"]')?.disabled).toBe(false);
  });

  it("lets a closed rollup stand in for the segments it covers", async () => {
    const base = {
      applications: [] as string[],
      coveredHistoryIds: [] as string[],
      eventStreamPath: null,
      pinned: false,
      sourceType: "captured" as const,
      markdown: "## Memory summary\n\nbody",
      filePath: "/tmp/x.md",
    };
    // Two days back, so the window is long closed.
    const windowStart = new Date(Date.now() - 2 * 86_400_000);
    const covered = new Date(windowStart.getTime() + 90 * 60_000);
    const outside = new Date(windowStart.getTime() + 7 * 60 * 60_000);
    await renderWith(snapshot({
      histories: [
        { ...base, id: "rollup", title: "That whole window", description: "Overview.", sourceType: "rollup", summaryWindow: "6h" as const, coveredHistoryIds: ["covered"], createdAt: windowStart.toISOString() },
        { ...base, id: "covered", title: "A covered minute", description: "Detail.", summaryWindow: "10min" as const, createdAt: covered.toISOString() },
        { ...base, id: "outside", title: "An uncovered minute", description: "Detail.", summaryWindow: "10min" as const, createdAt: outside.toISOString() },
      ],
    }));

    expect(container.textContent).toContain("That whole window");
    // Saying the same hours twice is what put a six-hour account in the middle
    // of the ten-minute ones it covers.
    expect(container.textContent).not.toContain("A covered minute");
    // A segment the rollup does not reach is not the rollup's to hide.
    expect(container.textContent).toContain("An uncovered minute");
  });

  it("keeps imports and late summaries that did not contribute to a closed rollup", async () => {
    const at = new Date(Date.now() - 2 * 86_400_000);
    const base = snapshot().histories[0]!;
    await renderWith(snapshot({ histories: [
      { ...base, id: "rollup", title: "Closed rollup", sourceType: "rollup", summaryWindow: "6h", createdAt: at.toISOString(), coveredHistoryIds: ["covered", "imported-ten-minute"] },
      ...[
        { id: "covered", title: "Included segment", sourceType: "captured" as const, summaryWindow: "10min" as const },
        { id: "late", title: "Late segment", sourceType: "captured" as const, summaryWindow: "10min" as const },
        { id: "imported", title: "Imported history", sourceType: "imported" as const, summaryWindow: null },
        { id: "fixture", title: "Demo history", sourceType: "demo_fixture" as const, summaryWindow: null },
        { id: "imported-ten-minute", title: "Imported segment", sourceType: "imported" as const, summaryWindow: "10min" as const },
      ].map((entry) => ({ ...base, ...entry, createdAt: new Date(at.getTime() + 60 * 60_000).toISOString() })),
      { ...base, id: "imported-six-hour", title: "Imported six-hour history", sourceType: "imported", summaryWindow: "6h", createdAt: new Date().toISOString() },
    ] }));

    expect(container.textContent).not.toContain("Included segment");
    for (const title of ["Late segment", "Imported history", "Demo history", "Imported segment", "Imported six-hour history"]) {
      expect(container.textContent).toContain(title);
    }
  });

  it("keeps segments alongside an old rollup without coverage metadata", async () => {
    const at = new Date(Date.now() - 2 * 86_400_000);
    const base = snapshot().histories[0]!;
    await renderWith(snapshot({ histories: [
      { ...base, id: "rollup", title: "Legacy rollup", sourceType: "rollup", summaryWindow: "6h", createdAt: at.toISOString(), coveredHistoryIds: [] },
      { ...base, title: "Segment remains", createdAt: new Date(at.getTime() + 60 * 60_000).toISOString() },
    ] }));
    expect(container.textContent).toContain("Legacy rollup");
    expect(container.textContent).toContain("Segment remains");
  });

  it("keeps a pinned covered segment visible until the user cancels its pin", async () => {
    const at = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const base = snapshot().histories[0]!;
    const rollup = { ...base, id: "rollup", title: "Closed rollup", sourceType: "rollup" as const, summaryWindow: "6h" as const, createdAt: at, coveredHistoryIds: [base.id] };
    const child = { ...base, pinned: true, createdAt: at };
    const unpinned = snapshot({ histories: [rollup, { ...child, pinned: false }] });
    const pinComputerHistory = vi.fn().mockResolvedValue(unpinned);
    await renderWith(snapshot({ histories: [rollup, child] }), { pinComputerHistory });

    expect(container.textContent).toContain("Closed rollup");
    const unpin = container.querySelector<HTMLButtonElement>('[aria-label="取消保留 My recording"]');
    expect(unpin).not.toBeNull();
    await act(async () => { unpin?.click(); });

    expect(pinComputerHistory).toHaveBeenCalledWith(base.id, false);
    expect(container.textContent).not.toContain("My recording");
    expect(container.textContent).toContain("Closed rollup");
  });

  it("rejects a poll issued before a successful clear even when it returns afterwards", async () => {
    vi.useFakeTimers();
    const initial = snapshot();
    const oldPoll = deferred<ComputerHistorySnapshot>();
    const getComputerHistory = vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(oldPoll.promise);
    const clearComputerHistories = vi.fn().mockResolvedValue(snapshot({ histories: [], workflows: [] }));
    await renderWith(initial, { getComputerHistory, clearComputerHistories });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

    act(() => {
      [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("清除历史"))?.click();
    });
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === "清除全部")?.click();
    });
    expect(clearComputerHistories).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("清除全部历史记录");
    await act(async () => { dialogButton("清除")?.click(); });
    expect(container.textContent).not.toContain("My recording");

    await act(async () => { oldPoll.resolve(initial); });
    expect(clearComputerHistories).toHaveBeenCalledWith("all");
    expect(container.textContent).not.toContain("My recording");
  });

  it("rejects older polls after a newer snapshot and ignores their errors", async () => {
    vi.useFakeTimers();
    const first = deferred<ComputerHistorySnapshot>();
    const second = deferred<ComputerHistorySnapshot>();
    const third = deferred<ComputerHistorySnapshot>();
    const initial = snapshot();
    const getComputerHistory = vi.fn().mockResolvedValueOnce(initial)
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    await renderWith(initial, { getComputerHistory });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    await act(async () => { third.resolve(snapshot({ histories: [], workflows: [] })); });
    await act(async () => { second.resolve(initial); first.reject(new Error("outdated poll failure")); });

    expect(container.textContent).not.toContain("My recording");
    expect(container.textContent).not.toContain("outdated poll failure");
  });

  it("applies successful polling responses even when each takes longer than the interval", async () => {
    vi.useFakeTimers();
    const initial = snapshot({ observation: { ...snapshot().observation, state: "running" } });
    let sequence = 0;
    const getComputerHistory = vi.fn().mockResolvedValueOnce(initial).mockImplementation(() => {
      const title = `Slow result ${++sequence}`;
      return new Promise<ComputerHistorySnapshot>((resolve) => {
        setTimeout(() => resolve({ ...initial, histories: [{ ...initial.histories[0]!, title }] }), 2000);
      });
    });
    await renderWith(initial, { getComputerHistory });

    await act(async () => { await vi.advanceTimersByTimeAsync(6500); });

    // At 6500ms three polls have completed and a fourth is still in flight.
    // The pending fourth request must not prevent the first three rendering.
    expect(getComputerHistory).toHaveBeenCalledTimes(5);
    expect(container.textContent).toContain("Slow result 3");
  });

  it("shows the initial snapshot even when another poll starts before it arrives", async () => {
    vi.useFakeTimers();
    const initial = deferred<ComputerHistorySnapshot>();
    const later = deferred<ComputerHistorySnapshot>();
    const getComputerHistory = vi.fn().mockReturnValueOnce(initial.promise).mockReturnValueOnce(later.promise);
    await renderWith(snapshot(), { getComputerHistory });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await act(async () => { initial.resolve(snapshot()); });

    expect(getComputerHistory).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("My recording");
  });

  it("does not clear a newer polling failure with an older successful response", async () => {
    vi.useFakeTimers();
    const older = deferred<ComputerHistorySnapshot>();
    const newer = deferred<ComputerHistorySnapshot>();
    const initial = snapshot({ histories: [] });
    const getComputerHistory = vi.fn().mockResolvedValueOnce(initial)
      .mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await renderWith(initial, { getComputerHistory });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    await act(async () => { newer.reject(new Error("current polling failure")); });
    await act(async () => { older.resolve(snapshot()); });

    expect(container.textContent).toContain("current polling failure");
    expect(container.textContent).not.toContain("My recording");
  });

  it("invalidates pending responses across client changes and unmounts", async () => {
    vi.useFakeTimers();
    const firstPoll = deferred<ComputerHistorySnapshot>();
    const firstAction = deferred<ComputerHistorySnapshot>();
    const first = await renderWith(snapshot(), {
      getComputerHistory: vi.fn().mockResolvedValueOnce(snapshot()).mockReturnValueOnce(firstPoll.promise),
      pinComputerHistory: vi.fn().mockReturnValueOnce(firstAction.promise),
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    act(() => { container.querySelector<HTMLButtonElement>('[aria-label="保留 My recording"]')?.click(); });

    const current = snapshot({ histories: [], workflows: [] });
    const next = await renderWith(current);
    await act(async () => { firstAction.resolve(snapshot()); firstPoll.reject(new Error("old client failure")); });
    expect(first.pinComputerHistory).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("My recording");
    expect(container.textContent).not.toContain("old client failure");

    const unmountedPoll = deferred<ComputerHistorySnapshot>();
    vi.mocked(next.getComputerHistory).mockReturnValueOnce(unmountedPoll.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await act(async () => { root.render(null); });
    await act(async () => { unmountedPoll.resolve(snapshot()); });
    await renderWith(current);
    expect(container.textContent).not.toContain("My recording");
  });

  it("waits for a pending stop before polling its resulting state", async () => {
    vi.useFakeTimers();
    const initial = snapshot({ observation: { ...snapshot().observation, state: "running" } });
    const stop = deferred<ComputerHistorySnapshot>();
    const getComputerHistory = vi.fn().mockResolvedValue(initial);
    await renderWith(initial, { getComputerHistory, stopComputerHistoryObservation: vi.fn().mockReturnValue(stop.promise) });

    const recordingSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("true");
    act(() => { recordingSwitch?.click(); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(recordingSwitch?.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
    expect(getComputerHistory).toHaveBeenCalledTimes(1);
    await act(async () => { stop.resolve(snapshot()); });
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(recordingSwitch?.disabled).toBe(false);
    getComputerHistory.mockResolvedValue(snapshot());
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(getComputerHistory).toHaveBeenCalledTimes(2);
  });

  it("waits for the recorder to start before turning the switch on and prevents duplicate starts", async () => {
    const start = deferred<ComputerHistorySnapshot>();
    const startComputerHistoryObservation = vi.fn().mockReturnValue(start.promise);
    await renderWith(snapshot(), { startComputerHistoryObservation });
    const recordingSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");

    act(() => { recordingSwitch?.click(); });
    expect(startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("开启电脑历史记录？");
    expect(dialog?.textContent).toContain("大模型");
    expect(dialog?.textContent).toContain("本机");
    expect(dialog?.querySelector(".ch-recording-confirmation__details")?.textContent).toContain("完成的摘要会同步到记忆");

    await confirmStart();
    expect(recordingSwitch?.disabled).toBe(true);
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    act(() => { recordingSwitch?.click(); });
    expect(startComputerHistoryObservation).toHaveBeenCalledTimes(1);

    await act(async () => {
      start.resolve(snapshot({ observation: { ...snapshot().observation, state: "running" } }));
    });
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(recordingSwitch?.disabled).toBe(false);
  });

  it.each(["cancel", "escape"] as const)("does not start recording when the confirmation is dismissed with %s", async (dismiss) => {
    const client = await renderWith(snapshot());
    const recordingSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    act(() => { recordingSwitch?.click(); });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();

    act(() => {
      if (dismiss === "cancel") {
        [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
          .find((button) => button.textContent === "取消")?.click();
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(recordingSwitch?.disabled).toBe(false);
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.resumeComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("keeps the switch off after a failed start and lets the user retry", async () => {
    const start = deferred<ComputerHistorySnapshot>();
    const startComputerHistoryObservation = vi.fn().mockReturnValueOnce(start.promise)
      .mockResolvedValue(snapshot({ observation: { ...snapshot().observation, state: "running" } }));
    await renderWith(snapshot(), { startComputerHistoryObservation });
    const recordingSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    act(() => { recordingSwitch?.click(); });
    expect(startComputerHistoryObservation).not.toHaveBeenCalled();
    await confirmStart();
    expect(recordingSwitch?.disabled).toBe(true);

    await act(async () => { start.reject(new Error("recorder could not start")); });
    expect(container.textContent).toContain("无法开始记录，请重试。");
    expect(container.textContent).not.toContain("recorder could not start");
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(recordingSwitch?.disabled).toBe(false);

    await act(async () => { recordingSwitch?.click(); });
    expect(startComputerHistoryObservation).toHaveBeenCalledTimes(1);
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await confirmStart();
    expect(startComputerHistoryObservation).toHaveBeenCalledTimes(2);
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).not.toContain("recorder could not start");
    expect(container.textContent).not.toContain("无法开始记录");
  });

  it.each(["resume", "stop"] as const)("can %s a paused recording without starting a new session", async (action) => {
    const initial = snapshot({ observation: { ...snapshot().observation, state: "paused" } });
    const resumed = snapshot({ observation: { ...initial.observation, state: "running" } });
    const client = await renderWith(initial, {
      resumeComputerHistoryObservation: vi.fn().mockResolvedValue(resumed),
      stopComputerHistoryObservation: vi.fn().mockResolvedValue(snapshot()),
    });
    const recordingSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    const resume = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "恢复记录");
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(resume).toBeDefined();

    await act(async () => { (action === "resume" ? resume : recordingSwitch)?.click(); });
    if (action === "resume") {
      expect(client.resumeComputerHistoryObservation).not.toHaveBeenCalled();
      expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      await act(async () => { confirmationButton()?.click(); });
    } else {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }

    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.resumeComputerHistoryObservation).toHaveBeenCalledTimes(action === "resume" ? 1 : 0);
    expect(client.stopComputerHistoryObservation).toHaveBeenCalledTimes(action === "stop" ? 1 : 0);
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe(action === "resume" ? "true" : "false");
    expect([...container.querySelectorAll<HTMLButtonElement>("button")].some((button) => button.textContent === "恢复记录")).toBe(false);
  });

  it("keeps a paused recording paused when its resume confirmation is cancelled", async () => {
    const initial = snapshot({ observation: { ...snapshot().observation, state: "paused" } });
    const client = await renderWith(initial);
    const resume = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "恢复记录");
    act(() => { resume?.click(); });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(client.resumeComputerHistoryObservation).not.toHaveBeenCalled();

    act(() => {
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
        .find((button) => button.textContent === "取消")?.click();
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect([...container.querySelectorAll<HTMLButtonElement>("button")].some((button) => button.textContent === "恢复记录")).toBe(true);
    expect(client.resumeComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it.each(["paused"] as const)("shows saved child preferences as inactive when History is %s and restores them on resume", async (state) => {
    vi.useFakeTimers();
    Object.defineProperty(window, "memmy", { configurable: true, value: { platform: "darwin" } });
    window.localStorage.setItem("memmy.computerHistory.trayIndicatorEnabled", "true");
    const initial = snapshot({ observation: { ...snapshot().observation, state },
      wechat: { enabled: true, connection: "connected", phase: null, error: null } });
    const client = await renderWith(initial);
    const child = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-labelledby="${label}"]`)!;
    for (const label of ["computer-history-tray-label", "computer-history-wechat-label"]) {
      expect(child(label).getAttribute("aria-checked")).toBe("true");
      expect(child(label).className).not.toContain("bg-action-sky");
      expect(child(label).getAttribute("aria-describedby")).toContain("computer-history-capture-state");
    }
    expect(container.textContent).toContain("History 已暂停");
    const options = container.querySelector<HTMLFieldSetElement>(".ch__dependent-settings")!;
    expect(options.disabled).toBe(false);
    expect(options.hasAttribute("inert")).toBe(false);
    expect(options.querySelector("#computer-history-tray-label")).not.toBeNull();
    expect(options.querySelector("#computer-history-wechat-label")).not.toBeNull();
    expect(options.querySelector(".ch__browser-enhancement-heading")).not.toBeNull();
    expect(options.querySelector(".ch__sources")).not.toBeNull();
    vi.mocked(client.getComputerHistory).mockResolvedValue({ ...initial, observation: { ...initial.observation, state: "running" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(container.querySelector("#computer-history-capture-state")).toBeNull();
    expect(options.disabled).toBe(false);
    expect(options.hasAttribute("inert")).toBe(false);
    for (const label of ["computer-history-tray-label", "computer-history-wechat-label"]) {
      expect(child(label).getAttribute("aria-checked")).toBe("true");
      expect(child(label).className).toContain("bg-action-sky");
    }
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("memmy.computerHistory.trayIndicatorEnabled")).toBe("true");
  });

  it.each(["denied", "failed"])("offers disk repair once when entering auto-restored History with %s access", async (result) => {
    vi.useFakeTimers();
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(false);
    if (result === "failed") getFullDiskAccessStatus.mockRejectedValueOnce(new Error("probe failed"));
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus, openExternal } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(snapshot({
      observation: { ...snapshot().observation, state: "running" },
      wechat: { enabled: true, connection: "error", phase: null, error: "wechat_reader_unavailable" },
    }));
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(result === "denied" ? "若列表中已有 Memmy" : "暂时无法确认完全磁盘访问权限");
    expect(dialog.textContent).toContain("电脑历史记录仍在运行，微信读取设置已保留");
    expect(dialogButton("打开 Memmy 的完全磁盘访问")).toBeDefined();
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => dialogButton("取消")!.click());
    vi.mocked(client.getComputerHistory).mockResolvedValue(diskDeniedSnapshot());
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(vi.mocked(client.getComputerHistory).mock.calls.length).toBeGreaterThan(1);
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.prepareComputerHistoryWeChatReader).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
  });

  it("discards a late disk check after leaving History and checks again on re-entry", async () => {
    vi.useFakeTimers();
    const pending = deferred<boolean>();
    const getFullDiskAccessStatus = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(false);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(snapshot());
    vi.mocked(client.getComputerHistory).mockResolvedValue(snapshot({
      observation: { ...snapshot().observation, state: "running" },
      wechat: { enabled: true, connection: "connected", phase: null, error: null },
    }));
    const showHistory = (active: boolean) => act(async () => root.render(
      <PanelVisibilityContext.Provider value={active}>{page(client)}</PanelVisibilityContext.Provider>
    ));
    await showHistory(false);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(getFullDiskAccessStatus).not.toHaveBeenCalled();
    await showHistory(true);
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    await showHistory(false);
    await act(async () => pending.resolve(false));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await showHistory(true);
    expect(getFullDiskAccessStatus).toHaveBeenCalledTimes(2);
    expect(dialogButton("打开 Memmy 的完全磁盘访问")).toBeDefined();
    await showHistory(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each(["pin", "delete", "clear"])("keeps the entry permission check when editing history (%s)", async (action) => {
    const pending = deferred<boolean>();
    const getFullDiskAccessStatus = vi.fn().mockReturnValue(pending.promise);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(snapshot({
      observation: { ...snapshot().observation, state: "running" },
      wechat: { enabled: true, connection: "connected", phase: null, error: null },
    }));
    const click = (label: string) => act(async () =>
      container.querySelector<HTMLButtonElement>(`[aria-label="${label} My recording"]`)!.click());
    if (action === "pin") {
      await click("保留");
      expect(client.pinComputerHistory).toHaveBeenCalledOnce();
    } else if (action === "delete") {
      await click("删除");
      await click("确认删除");
      expect(client.deleteComputerHistory).toHaveBeenCalledOnce();
    } else {
      await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("清除历史"))!.click());
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === "清除全部")!.click());
      await act(async () => dialogButton("清除")!.click());
      expect(client.clearComputerHistories).toHaveBeenCalledWith("all");
    }
    await act(async () => pending.resolve(false));
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(dialogButton("打开 Memmy 的完全磁盘访问")).toBeDefined();
  });

  it.each(["record", "wechat"])("cancels a pending entry check as soon as %s is turned off", async (name) => {
    const pending = deferred<boolean>();
    const stopping = deferred<ComputerHistorySnapshot>();
    const getFullDiskAccessStatus = vi.fn().mockReturnValue(pending.promise);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const stop = vi.fn().mockReturnValue(stopping.promise);
    await renderWith(snapshot({
      observation: { ...snapshot().observation, state: "running" },
      wechat: { enabled: true, connection: "connected", phase: null, error: null },
    }), { stopComputerHistoryObservation: stop, setComputerHistoryWeChatAccess: stop });
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-labelledby="computer-history-${name}-label"]`)!.click());
    expect(stop).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(false));
    await act(async () => stopping.resolve(snapshot()));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each(["poll", "pin"])("ignores a late entry check when %s reports recording has stopped", async (source) => {
    vi.useFakeTimers();
    const pending = deferred<boolean>();
    const getFullDiskAccessStatus = vi.fn().mockReturnValue(pending.promise);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const wechat = { enabled: true, connection: "connected" as const, phase: null, error: null };
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running" }, wechat }));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    if (source === "poll") {
      vi.mocked(client.getComputerHistory).mockResolvedValue(snapshot({ wechat }));
      await act(async () => vi.advanceTimersByTimeAsync(1500));
    } else {
      vi.mocked(client.pinComputerHistory).mockResolvedValue(snapshot({ wechat }));
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="保留 My recording"]')!.click());
      expect(client.pinComputerHistory).toHaveBeenCalledOnce();
    }
    await act(async () => pending.resolve(false));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([["win32", true], ["darwin", false]] as const)("skips the entry check on %s with WeChat enabled=%s", async (platform, enabled) => {
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(false);
    window.memmy = { platform, getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    await renderWith(snapshot({
      observation: { ...snapshot().observation, state: "running" },
      wechat: { enabled, connection: enabled ? "connected" : "disabled", phase: null, error: null },
    }));
    expect(getFullDiskAccessStatus).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("keeps both preferences on stop and restores the latest choices on start", async () => {
    vi.useFakeTimers();
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window, "memmy", { configurable: true, value: { platform: "darwin", getFullDiskAccessStatus } });
    window.localStorage.setItem("memmy.computerHistory.trayIndicatorEnabled", "true");
    const wechat = { enabled: true, connection: "connected" as const, phase: null, error: null };
    const initial = snapshot({ observation: { ...snapshot().observation, state: "running" }, wechat });
    const stopped = snapshot({ wechat });
    const client = await renderWith(initial, { stopComputerHistoryObservation: vi.fn().mockResolvedValue(stopped) });
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    getFullDiskAccessStatus.mockClear();
    vi.mocked(client.getComputerHistory).mockResolvedValue(stopped);
    const child = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-labelledby="computer-history-${label}-label"]`)!;
    await act(async () => child("record").click());
    expect(container.querySelector(".ch__dependent-settings:disabled")).toBeNull();
    expect(container.querySelector(".ch__dependent-settings[inert]")).toBeNull();
    expect(container.textContent).toContain("当前不采集");
    expect(container.querySelector<HTMLButtonElement>(".ch__sources-choose")?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(".ch__browser-enhancement-heading")?.disabled).toBe(true);
    expect(child("tray").getAttribute("aria-checked")).toBe("true");
    expect(child("wechat").getAttribute("aria-checked")).toBe("true");
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    await act(async () => child("tray").click());
    expect(window.localStorage.getItem("memmy.computerHistory.trayIndicatorEnabled")).toBe("false");
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(child("record").getAttribute("aria-checked")).toBe("false");
    expect(child("wechat").className).toContain("bg-action-sky");
    await act(async () => child("record").click());
    await confirmStart();
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(getFullDiskAccessStatus).toHaveBeenCalledBefore(vi.mocked(client.startComputerHistoryObservation));
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
    expect(child("record").getAttribute("aria-checked")).toBe("true");
    expect(child("tray").getAttribute("aria-checked")).toBe("false");
    expect(child("wechat").getAttribute("aria-checked")).toBe("true");
  });

  it.each(["denied", "failed"])("starts History without revoking saved WeChat when disk access is %s", async (result) => {
    vi.useFakeTimers();
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(true);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus, openExternal } as unknown as NonNullable<Window["memmy"]>;
    window.localStorage.setItem("memmy.computerHistory.trayIndicatorEnabled", "true");
    const wechat = { enabled: true, connection: "connected" as const, phase: null, error: null };
    const running = snapshot({ observation: { ...snapshot().observation, state: "running" }, wechat });
    const interrupted = snapshot({ observation: running.observation, wechat: { ...wechat, connection: "error",
      error: result === "denied" ? "wechat_read_access_denied" : "wechat_disk_check_failed" } });
    const stopped = snapshot({ wechat });
    const client = await renderWith(running, { stopComputerHistoryObservation: vi.fn().mockResolvedValue(stopped) });
    vi.mocked(client.startComputerHistoryObservation).mockResolvedValueOnce(interrupted);
    getFullDiskAccessStatus.mockClear();
    if (result === "denied") getFullDiskAccessStatus.mockResolvedValueOnce(false);
    else getFullDiskAccessStatus.mockRejectedValueOnce(new Error("probe failed"));
    const child = (name: string) => container.querySelector<HTMLButtonElement>(`[aria-labelledby="computer-history-${name}-label"]`)!;
    await act(async () => child("record").click());
    vi.mocked(client.getComputerHistory).mockResolvedValue(stopped);
    await act(async () => child("record").click());
    await confirmStart();
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(client.startComputerHistoryObservation).toHaveBeenCalledExactlyOnceWith(result === "denied" ? "needed" : "error");
    vi.mocked(client.getComputerHistory).mockResolvedValue(interrupted);
    expect(client.prepareComputerHistoryWeChatReader).not.toHaveBeenCalled();
    expect(readHistoryPermissionSetup()).toBeNull();
    expect(child("record").getAttribute("aria-checked")).toBe("true");
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(result === "denied" ? "若列表中已有 Memmy" : "暂时无法确认完全磁盘访问权限");
    expect(dialog.textContent).toContain("微信读取设置已保留");
    expect(dialogButton("我已登录")).toBeUndefined();
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => dialogButton("打开 Memmy 的完全磁盘访问")!.click());
    expect(openExternal).toHaveBeenCalledWith("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    await act(async () => dialogButton("取消")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(child("wechat").getAttribute("aria-checked")).toBe("true");
    expect(child("tray").getAttribute("aria-checked")).toBe("true");
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("微信读取已暂停");
    await act(async () => child("record").click());
    await act(async () => child("record").click());
    await confirmStart();
    expect(getFullDiskAccessStatus).toHaveBeenCalledTimes(2);
    expect(client.startComputerHistoryObservation).toHaveBeenCalledTimes(2);
    expect(child("record").getAttribute("aria-checked")).toBe("true");
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    expect(client.connectComputerHistoryWeChat).not.toHaveBeenCalled();
  });

  it("does not use a late WeChat disk grant to start recording after a client change", async () => {
    const pending = deferred<boolean>();
    const getFullDiskAccessStatus = vi.fn().mockReturnValue(pending.promise);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const first = await renderWith(snapshot({ wechat: { enabled: true, connection: "connected", phase: null, error: null } }));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-record-label"]')!.click());
    await confirmStart();
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    const next = await renderWith(snapshot());
    await act(async () => pending.resolve(true));
    expect(first.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(next.startComputerHistoryObservation).not.toHaveBeenCalled();
    expect(readHistoryPermissionSetup()).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  function diskDeniedSnapshot() {
    return snapshot({
      observation: { ...snapshot().observation, state: "running" },
      wechat: { enabled: true, connection: "error", phase: null, error: "wechat_read_access_denied" },
    });
  }

  it("offers the existing guide once for a late reader denial despite app access and allows opt-out", async () => {
    vi.useFakeTimers();
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(true);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const current = diskDeniedSnapshot();
    const client = await renderWith(snapshot({
      observation: current.observation,
      wechat: { enabled: true, connection: "error", phase: null, error: "wechat_reader_unavailable" },
    }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    vi.mocked(client.getComputerHistory).mockResolvedValue(current);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(dialogButton("打开 Memmy 的完全磁盘访问")).toBeDefined();
    await act(async () => dialogButton("取消")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-wechat-label"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(client.setComputerHistoryWeChatAccess).toHaveBeenCalledExactlyOnceWith(false);
    expect(client.stopComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("resumes History while suspending only WeChat on denial", async () => {
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(false);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(snapshot({ observation: { ...snapshot().observation, state: "paused" },
      wechat: { enabled: true, connection: "connected", phase: null, error: null } }));
    vi.mocked(client.resumeComputerHistoryObservation).mockResolvedValue(diskDeniedSnapshot());
    const resume = [...container.querySelectorAll("button")].find(button => button.textContent === "恢复记录");
    await act(async () => resume!.click());
    await act(async () => confirmationButton()!.click());
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(client.resumeComputerHistoryObservation).toHaveBeenCalledExactlyOnceWith("needed");
    expect(dialogButton("打开 Memmy 的完全磁盘访问")).toBeDefined();
    await act(async () => dialogButton("取消")!.click());
    expect(container.textContent).toContain("微信读取已暂停");
    expect(client.setComputerHistoryWeChatAccess).not.toHaveBeenCalled();
  });

  it("switches from Accessibility restart to the disk guide without stacking dialogs", async () => {
    saveHistoryPermissionSetup("start", "previous");
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(false);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus,
      getComputerHistoryPermissionSessionId: async () => "current" } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(snapshot({ wechat: { enabled: true, connection: "connected", phase: null, error: null } }), {
      startComputerHistoryObservation: vi.fn().mockResolvedValue(diskDeniedSnapshot()),
      checkComputerHistoryPermissions: vi.fn().mockResolvedValue({ supported: true, accessibility: true, inputMonitoring: false }),
    });
    expect(getFullDiskAccessStatus).toHaveBeenCalledOnce();
    expect(client.startComputerHistoryObservation).toHaveBeenCalledExactlyOnceWith("needed");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(dialogButton("打开 Memmy 的完全磁盘访问")).toBeDefined();
    expect(readHistoryPermissionSetup()).toBeNull();
  });

  it("starts without Full Disk Access when WeChat reading is off", async () => {
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(false);
    window.memmy = { platform: "darwin", getFullDiskAccessStatus } as unknown as NonNullable<Window["memmy"]>;
    const client = await renderWith(snapshot({ wechat: { enabled: false, connection: "disabled", phase: null, error: null } }));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-labelledby="computer-history-record-label"]')!.click());
    await confirmStart();
    expect(getFullDiskAccessStatus).not.toHaveBeenCalled();
    expect(client.startComputerHistoryObservation).toHaveBeenCalledOnce();
  });

  it("lets a first-time user configure both switches while History remains stopped", async () => {
    vi.useFakeTimers();
    const getFullDiskAccessStatus = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window, "memmy", { configurable: true, value: { platform: "darwin", getFullDiskAccessStatus } });
    window.localStorage.setItem("memmy.computerHistory.trayIndicatorEnabled", "false");
    const off = snapshot({ histories: [], wechat: { enabled: false, connection: "disabled", phase: null, error: null } });
    const on = snapshot({ histories: [], wechat: { enabled: true, connection: "connected", phase: null, error: null } });
    const client = await renderWith(off, { connectComputerHistoryWeChat: vi.fn().mockResolvedValue(on) });
    const child = (name: string) => container.querySelector<HTMLButtonElement>(`[aria-labelledby="computer-history-${name}-label"]`)!;
    expect(container.querySelector(".ch__intro")).not.toBeNull();
    expect(child("tray").closest("[inert], :disabled")).toBeNull();
    expect(child("wechat").closest("[inert], :disabled")).toBeNull();
    await act(async () => child("tray").click());
    expect(child("tray").getAttribute("aria-checked")).toBe("true");
    expect(child("wechat").getAttribute("aria-checked")).toBe("false");
    await act(async () => child("wechat").click());
    await confirmWeChatRisk();
    expect(getFullDiskAccessStatus).toHaveBeenCalled();
    await act(async () => dialogButton("我已登录")!.click());
    expect(child("wechat").getAttribute("aria-checked")).toBe("true");
    expect(child("record").getAttribute("aria-checked")).toBe("false");
    await act(async () => dialogButton("完成")?.click());
    await act(async () => child("wechat").click());
    expect(client.setComputerHistoryWeChatAccess).toHaveBeenLastCalledWith(false);
    expect(child("tray").getAttribute("aria-checked")).toBe("true");
    expect(client.startComputerHistoryObservation).not.toHaveBeenCalled();
  });

  it("shows deferred cleanup separately while preserving quota exhaustion", async () => {
    await renderWith(snapshot({ observation: { ...snapshot().observation,
      retentionDeferred: true, narrationError: "Insufficient balance",
      narrationErrorCategory: "quota_exhausted" } }));
    expect(container.textContent).toContain("尚未完成安全归档");
    expect(container.textContent).toContain("Token 已用完");
    expect(container.textContent).not.toContain("摘要生成失败");
    expect(container.textContent).not.toContain("retention_deferred");
  });

  it("shows asynchronous recording and narration failures until the backend recovers", async () => {
    vi.useFakeTimers();
    const initial = snapshot({ observation: { ...snapshot().observation, state: "failed",
      error: "[recorder] recording now; control+option+cmd+r to stop. C:\\Users\\TestUser\\.memmy\\events.jsonl System.Collections.Hashtable recorder exited",
      narrationError: "model unavailable" } });
    const getComputerHistory = vi.fn().mockResolvedValue(initial);
    await renderWith(initial, { getComputerHistory });
    expect(container.textContent).toContain("记录意外停止，请重新开始记录。");
    expect(container.textContent).not.toContain("[recorder]");
    expect(container.textContent).not.toContain("C:\\Users\\TestUser");
    expect(container.textContent).not.toContain("System.Collections.Hashtable");
    expect(container.textContent).toContain("摘要生成失败：model unavailable");
    const recordingSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(recordingSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(recordingSwitch?.disabled).toBe(false);

    getComputerHistory.mockResolvedValue(snapshot());
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(container.textContent).not.toContain("recorder exited");
    expect(container.textContent).not.toContain("记录意外停止");
    expect(container.textContent).not.toContain("model unavailable");
  });

  it("does not claim the recorder stopped when only summary processing failed", async () => {
    await renderWith(snapshot({ observation: { ...snapshot().observation, state: "running",
      error: "writeSegmentSummary failed: C:\\Users\\TestUser\\.memmy\\history.md" } }));
    expect(container.textContent).toContain("记录处理遇到问题，请稍后重试。");
    expect(container.textContent).not.toContain("记录意外停止");
    expect(container.textContent).not.toContain("writeSegmentSummary");
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  });

  it("does not erase an action failure when the next snapshot refresh succeeds", async () => {
    vi.useFakeTimers();
    const initial = snapshot();
    const client = await renderWith(initial, { pinComputerHistory: vi.fn().mockRejectedValue(new Error("cannot keep raw events")) });
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="保留 My recording"]')?.click(); });
    expect(container.textContent).toContain("cannot keep raw events");

    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(client.getComputerHistory).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("cannot keep raw events");

    vi.mocked(client.pinComputerHistory).mockResolvedValue(initial);
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="保留 My recording"]')?.click(); });
    expect(container.textContent).not.toContain("cannot keep raw events");
  });

  it.each([ ["today", "清除今天"], ["all", "清除全部"] ] as const)("clears %s through the service even when pending summaries are absent from the feed", async (scope, label) => {
    const client = await renderWith(snapshot({
      histories: [],
      workflows: [],
      observation: { ...snapshot().observation, state: "paused" },
    }));
    const clear = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("清除历史"));
    expect(clear?.disabled).toBe(false);
    act(() => clear?.click());
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === label)?.click();
    });
    expect(client.clearComputerHistories).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      scope === "all" ? "清除全部历史记录" : "清除今天的历史记录",
    );
    await act(async () => { dialogButton("清除")?.click(); });
    expect(client.clearComputerHistories).toHaveBeenCalledWith(scope);
    expect(client.deleteComputerHistory).not.toHaveBeenCalled();
  });
});

function dialogButton(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent === label);
}

function confirmationButton() {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find((button) => button.textContent === "确认开启");
}

async function confirmWeChatRisk() {
  expect(dialogButton("我已知晓（3秒）")?.disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  const confirm = dialogButton("我已知晓");
  expect(confirm?.disabled).toBe(false);
  await act(async () => confirm!.click());
}

async function confirmStart() {
  await act(async () => confirmationButton()!.click());
  const sourceDialog = document.querySelector<HTMLElement>(".ch-source-dialog");
  expect(sourceDialog).not.toBeNull();
  expect(sourceDialog?.textContent).not.toContain("开启记忆");
  await act(async () => sourceDialog!.querySelector<HTMLButtonElement>(".ch-source-dialog__continue")!.click());
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function snapshot(overrides: Partial<ComputerHistorySnapshot> = {}): ComputerHistorySnapshot {
  return {
    observation: { state: "stopped", startedAt: null, segmentId: null, segmentStartedAt: null, error: null, narrationError: null },
    histories: [{
      id: "history-1",
      title: "My recording",
      description: "You opened Notes and drafted a short entry.",
      applications: ["com.apple.Notes"],
      summaryWindow: "10min",
      coveredHistoryIds: [],
      pinned: false,
      eventStreamPath: null,
      sourceType: "captured",
      createdAt: "2026-09-01T05:00:00.000Z",
      markdown: '---\ncapture_policy: accessibility_events\ntitle: "My recording"\n---\n\n## Memory summary\n\nRecorded steps.',
      filePath: "/tmp/history-1.md",
    }],
    workflows: [{
      id: "workflow-1",
      title: "My workflow",
      createdAt: "2026-09-01T05:01:00.000Z",
      markdown: "# Workflow\n\nGenerated in chat.",
      filePath: "/tmp/workflow-1.md",
      sourceHistoryId: "history-1",
    }],
    privacy: {
      screenshots: false,
      audio: false,
      rawRetentionHours: 48,
      markdownDirectory: "/tmp/histories",
      eventStreamDirectory: "/tmp/recordings/segments",
    },
    ...overrides,
  };
}

describe("computer history source dialog styles", () => {
  it("keeps an opaque application picker anchor flush with the list", () => {
    const styles = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../styles.css"), "utf8");
    const addAppRule = styles.match(/\.ch-source-dialog__add--app \{[^}]+\}/u)?.[0] ?? "";
    const appListRule = styles.match(/\.ch-source-dialog__list--apps \{[^}]+\}/u)?.[0] ?? "";
    expect(addAppRule).toContain("background: var(--ch-surface)");
    expect(appListRule).toContain("padding-top: 0");
    expect(appListRule).toContain("overflow: hidden");
  });

  it("places the application picker in the list flow instead of over selected apps", () => {
    const styles = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../styles.css"), "utf8");
    const menuRule = styles.match(/\.ch-source-dialog__app-menu \{[^}]+\}/u)?.[0] ?? "";
    expect(menuRule).not.toContain("position: absolute");
    expect(menuRule).toContain("flex: 0 1 220px");
  });

  it("does not let a missing application icon grow with the exclusion row", () => {
    const styles = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../styles.css"), "utf8");
    const nameRule = styles.match(/\.ch-source-dialog__rules li span:not\(\.ch-app-icon\) \{[^}]+\}/u)?.[0] ?? "";
    expect(nameRule).toContain("flex: 1");
    const iconRule = styles.match(/\.ch-app-icon \{[^}]+\}/u)?.[0] ?? "";
    expect(iconRule).toContain("flex: 0 0 24px");
  });
});
