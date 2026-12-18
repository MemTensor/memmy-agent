// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemmyAgentClient } from "../../api/memmy-agent-client.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { TeachModePermissionPrompt } from "../teach-mode-permission-prompt.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const denied = { supported: true, accessibility: false, inputMonitoring: false };
const granted = { supported: true, accessibility: true, inputMonitoring: true };
const noExtensions = { chrome: { installed: false, enabled: false }, edge: { installed: false, enabled: false } };

beforeEach(() => {
  window.memmy = {
    guideMemmyPermission: vi.fn().mockResolvedValue(true),
    restartForComputerHistoryPermissions: vi.fn().mockResolvedValue(undefined),
    getBrowserExtensionInstallation: vi.fn().mockResolvedValue(noExtensions),
    prepareBrowserExtension: vi.fn().mockResolvedValue({ status: "browser-opened", directory: "/tmp/extension" }),
    dragBrowserExtension: vi.fn().mockReturnValue(true),
  } as unknown as NonNullable<Window["memmy"]>;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); Reflect.deleteProperty(window, "memmy"); vi.useRealTimers(); });

async function render(status = denied, restartRequired = false,
  connected: Array<"chrome" | "edge"> = [], connectionError?: Error, browserExtensionOnly = false) {
  const client = {
    checkComputerHistoryPermissions: vi.fn().mockResolvedValue(status),
    openComputerHistoryPermission: vi.fn().mockResolvedValue(status),
    getExternalBrowserStatus: vi.fn().mockImplementation(() => connectionError
      ? Promise.reject(connectionError) : Promise.resolve({ connected, claims: [] })),
  };
  const onDismiss = vi.fn();
  await act(async () => { root.render(<I18nProvider language="zh-CN"><TeachModePermissionPrompt
    client={client as unknown as MemmyAgentClient} restartRequired={restartRequired}
    browserExtensionOnly={browserExtensionOnly} onDismiss={onDismiss} /></I18nProvider>); });
  return { client, onDismiss };
}
// The prompt is the Computer History permission modal, portaled into the document body.
const card = () => document.querySelector(".teach-permission-dialog")!;
async function click(label: string) {
  const button = Array.from(card().querySelectorAll("button")).find(item => item.textContent?.trim() === label);
  expect(button).toBeDefined(); await act(async () => button!.click());
}

describe("Teach Mode permission prompt", () => {
  it("offers a skippable extension-only card on Windows without macOS permission rows", async () => {
    const { client, onDismiss } = await render(granted, false, [], undefined, true);
    expect(card().textContent).toContain("开启录制教学权限");
    expect(card().textContent).toContain("授权后关闭弹窗，Agent 会自动开始录制");
    expect(card().textContent).not.toContain("辅助功能");
    expect(card().textContent).not.toContain("输入监控");
    expect(client.checkComputerHistoryPermissions).not.toHaveBeenCalled();
    await click("跳过");
    expect(onDismiss).toHaveBeenCalledOnce();
  });
  it("continues automatically when the extension is enabled or connected", async () => {
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue({
      chrome: { installed: true, enabled: true }, edge: { installed: false, enabled: false },
    });
    const enabled = await render(granted, false, [], undefined, true);
    expect(enabled.onDismiss).toHaveBeenCalledOnce();
    expect(document.querySelector(".teach-permission-dialog")).toBeNull();
    await act(async () => root.render(<></>));
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue(noExtensions);
    const connected = await render(granted, false, ["edge"], undefined, true);
    expect(connected.onDismiss).toHaveBeenCalledOnce();
    expect(document.querySelector(".teach-permission-dialog")).toBeNull();
  });
  it("rechecks Windows browser installation and replaces Go install with the installed state", async () => {
    vi.useFakeTimers();
    const installation = vi.fn().mockResolvedValue(noExtensions);
    window.memmy!.getBrowserExtensionInstallation = installation;
    const { onDismiss } = await render(granted, false, [], undefined, true);
    expect(card().textContent).toContain("去安装");
    installation.mockResolvedValue({ chrome: { installed: false, enabled: false }, edge: { installed: true, enabled: true } });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(card().querySelector(".ch__extension-summary")?.textContent).toContain("已安装");
    expect(card().querySelector(".ch__extension-summary")?.textContent).not.toContain("去安装");
    expect(onDismiss).not.toHaveBeenCalled();
  });
  it("lists both system grants and the extension row", async () => {
    await render();
    expect(card().textContent).toContain("开启录制教学权限");
    expect(card().textContent).toContain("授权后关闭弹窗，Agent 会自动开始录制");
    expect(card().textContent).toContain("辅助功能");
    expect(card().textContent).toContain("输入监控");
    expect(card().textContent).toContain("浏览器扩展");
  });

  it("starts recording from the close button without another user message", async () => {
    const { onDismiss } = await render();
    await act(async () => (card().querySelector('button[aria-label="关闭"]') as HTMLButtonElement).click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("lets the user skip the extension and start recording", async () => {
    const { onDismiss } = await render(granted);
    await click("跳过");
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("keeps the footer to Skip once both grants are ready", async () => {
    await render(granted);
    const footer = card().querySelector(".confirm-dialog__footer")!;
    expect(Array.from(footer.querySelectorAll("button"), button => button.textContent?.trim())).toEqual(["跳过"]);
    expect(card().textContent).not.toContain("重新检查");
    expect(card().textContent).not.toContain("退出并重启");
  });

  it("offers Close while grants are missing", async () => {
    const { onDismiss } = await render();
    const footer = card().querySelector(".confirm-dialog__footer")!;
    expect(Array.from(footer.querySelectorAll("button"), button => button.textContent?.trim())).toEqual(["关闭"]);
    await act(async () => (footer.querySelector("button") as HTMLButtonElement).click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("keeps a single title and description once input monitoring needs a restart", async () => {
    const { client } = await render();
    // Opening the grant leaves the permission pending until the process restarts.
    client.checkComputerHistoryPermissions.mockResolvedValue(denied);
    const row = card().querySelectorAll(".ch__permission-row")[1];
    await act(async () => (row.querySelector("button") as HTMLButtonElement).click());
    expect(card().textContent).toContain("开启录制教学权限");
    expect(card().textContent).toContain("重启后确认权限，即可开始录制。");
    expect(card().textContent).not.toContain("关闭弹窗，Agent 会自动开始录制");
    expect(card().textContent).not.toContain("重启确认权限后");
    expect(row.textContent).toContain("重启后生效");
    // Restart is offered only while Input Monitoring waits for a new process.
    await click("退出并重启");
    expect(window.memmy!.restartForComputerHistoryPermissions).not.toHaveBeenCalled();
  });

  it("offers restart when the recorder still needs it after grants are visible, without dismissing the card", async () => {
    const { onDismiss } = await render(granted, true);
    expect(card().textContent).toContain("重启后确认权限，即可开始录制。");
    await click("退出并重启");
    expect(window.memmy!.restartForComputerHistoryPermissions).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("opens the chosen browser extensions page from the whole browser row", async () => {
    await render();
    await click("去安装");
    expect(card().textContent).toContain("在需要记录网页操作的浏览器中安装。");
    const rows = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Google Chrome");
    expect(rows[1].textContent).toContain("Microsoft Edge");
    await act(async () => rows[1].click());
    expect(window.memmy!.prepareBrowserExtension).toHaveBeenCalledExactlyOnceWith("edge", false);
    expect(card().textContent).toContain("开启「开发者模式」");
    expect(card().querySelector(".ch__memmy-drag")?.getAttribute("draggable")).toBe("true");
    expect(card().textContent).toContain("拖动不成功？");
    expect(card().querySelector(".ch__browser-help code")?.textContent).toBe("edge://extensions");
  });

  it.each(["browser-launch-failed", "browser-not-found"] as const)("keeps the folder draggable on %s", async status => {
    vi.mocked(window.memmy!.prepareBrowserExtension!).mockResolvedValueOnce({ status, directory: "C:\\Memmy\\browser-extension" });
    await render(granted, false, [], undefined, true);
    await click("去安装");
    const rows = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option");
    await act(async () => rows[0].click());
    expect(card().querySelector(".ch__browser-instruction code")?.textContent).toBe("chrome://extensions");
    expect(card().querySelector(".ch__memmy-drag")?.getAttribute("draggable")).toBe("true");
    await act(async () => rows[1].click());
    expect(card().textContent).not.toContain("chrome://extensions");
    expect(card().querySelector(".ch__browser-instruction")).toBeNull();
  });

  it("does not offer dragging when the bundled extension is missing", async () => {
    vi.mocked(window.memmy!.prepareBrowserExtension!).mockResolvedValueOnce({ status: "extension-missing", directory: null });
    await render(granted, false, [], undefined, true);
    await click("去安装");
    await act(async () => card().querySelector<HTMLButtonElement>(".ch__browser-option")!.click());
    expect(card().querySelector(".ch__error")).not.toBeNull();
    expect(card().querySelector(".ch__memmy-drag")).toBeNull();
  });

  it("stops offering installation once a browser extension is enabled", async () => {
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue({
      chrome: { installed: true, enabled: true }, edge: { installed: false, enabled: false },
    });
    await render();
    const row = Array.from(card().querySelectorAll(".ch__permission-row"))
      .find(item => item.textContent?.includes("浏览器扩展"));
    expect(row!.textContent).toContain("已安装");
    expect(row!.textContent).not.toContain("已启用");
    expect(row!.textContent).toContain("管理");
    await click("管理");
    const chrome = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option")[0];
    expect(chrome.textContent).toContain("已安装");
    expect(chrome.querySelector("small")).toBeNull();
    expect(chrome.querySelector(".ch__browser-check")?.textContent).toBe("已安装");
    await act(async () => chrome.click());
    expect(window.memmy!.prepareBrowserExtension).not.toHaveBeenCalled();
    expect(card().textContent).toContain("Chrome 扩展已启用。你可以关闭弹窗，或为另一个浏览器安装。");
    expect(card().querySelector(".ch__memmy-drag")).toBeNull();
  });

  it("shows a Chrome extension connected to this Host even when Chrome metadata is unreadable", async () => {
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockRejectedValue(new Error("EPERM"));
    const { client } = await render(granted, false, ["chrome"]);
    expect(client.getExternalBrowserStatus).toHaveBeenCalledOnce();
    expect(card().querySelector(".ch__extension-summary")?.textContent).toContain("已安装");
    await click("管理");
    const chrome = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option")[0];
    expect(chrome.textContent).toContain("已安装");
    expect(chrome.textContent).not.toContain("状态待确认");
  });

  it("keeps Chrome status unknown when metadata is unreadable and this Host has no connection", async () => {
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue({
      chrome: { installed: null, enabled: null }, edge: { installed: false, enabled: false },
    });
    await render(granted);
    await click("去安装");
    const chrome = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option")[0];
    expect(chrome.textContent).toContain("状态待确认");
  });

  it("updates a delayed Chrome connection without repeatedly checking system permissions", async () => {
    vi.useFakeTimers();
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue({
      chrome: { installed: null, enabled: null }, edge: { installed: false, enabled: false },
    });
    const { client } = await render(granted);
    await click("去安装");
    const chrome = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option")[0];
    expect(chrome.textContent).toContain("状态待确认");
    const connectionChecks = client.getExternalBrowserStatus.mock.calls.length;
    const permissionChecks = client.checkComputerHistoryPermissions.mock.calls.length;
    client.getExternalBrowserStatus.mockResolvedValue({ connected: ["chrome"], claims: [] });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(client.getExternalBrowserStatus).toHaveBeenCalledTimes(connectionChecks + 1);
    expect(client.checkComputerHistoryPermissions).toHaveBeenCalledTimes(permissionChecks);
    expect(chrome.textContent).toContain("已安装");
    expect(chrome.textContent).not.toContain("状态待确认");
  });

  it("retains an enabled installation when the live Host status request fails", async () => {
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue({
      chrome: { installed: true, enabled: true }, edge: { installed: false, enabled: false },
    });
    await render(granted, false, [], new Error("Host unavailable"));
    const row = Array.from(card().querySelectorAll(".ch__permission-row"))
      .find(item => item.textContent?.includes("浏览器扩展"));
    expect(row!.textContent).toContain("已安装");
  });

  it("keeps installed but disabled extensions distinct from enabled ones", async () => {
    window.memmy!.getBrowserExtensionInstallation = vi.fn().mockResolvedValue({
      chrome: { installed: true, enabled: false }, edge: { installed: false, enabled: false },
    });
    await render(granted);
    const row = card().querySelector(".ch__extension-summary")!;
    expect(row.textContent).toContain("已安装，未启用");
    expect(row.querySelector(".ch__permission-granted")).toBeNull();
    await click("管理");
    const chrome = card().querySelectorAll<HTMLButtonElement>(".ch__browser-option")[0];
    expect(chrome.textContent).toContain("已安装，未启用");
    expect(chrome.textContent).toContain("去启用");
  });
});
