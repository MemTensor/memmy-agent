// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { SidebarMobileConnect } from "./sidebar-mobile-connect.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("sidebar mobile connection", () => {
  let root: Root;
  const getLockScreenRemote = vi.fn(async () => false);
  const setLockScreenRemote = vi.fn(async (next: boolean) => next);
  const toggle = () => document.querySelector<HTMLInputElement>('[role="switch"]')!;
  const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label="连接移动端"]')!;

  beforeEach(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    vi.stubGlobal("memmy", { getLockScreenRemote, setLockScreenRemote });
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function render(language: "zh-CN" | "en-US" = "zh-CN") {
    await act(async () => {
      root.render(<I18nProvider language={language}><SidebarMobileConnect /></I18nProvider>);
    });
  }

  it("renders the English labels through the shared language provider", async () => {
    await render("en-US");
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Connect mobile"]')!;
    await act(async () => button.click());
    expect(toggle().getAttribute("aria-label")).toBe("Allow remote access while locked");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Keep receiving IM tasks while locked");
  });

  it("loads the saved position before opening and keeps it across reopens", async () => {
    getLockScreenRemote.mockResolvedValueOnce(true);
    await render();
    expect(getLockScreenRemote).toHaveBeenCalledOnce();
    act(() => trigger().click());
    expect(toggle().checked).toBe(true);
    act(() => trigger().click());
    act(() => trigger().click());
    expect(toggle().checked).toBe(true);
    expect(getLockScreenRemote).toHaveBeenCalledOnce();
    expect(setLockScreenRemote).not.toHaveBeenCalled();
  });

  it("keeps manual changes across Escape and outside click", async () => {
    await render();
    await act(async () => trigger().click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("允许锁屏远程锁屏后继续接收 IM 任务");
    expect(toggle().checked).toBe(false);
    await act(async () => document.querySelector("label")!.click());
    expect(setLockScreenRemote).toHaveBeenCalledWith(true);
    expect(toggle().checked).toBe(true);
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(toggle()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    act(() => trigger().click());
    expect(toggle().checked).toBe(true);
    expect(getLockScreenRemote).toHaveBeenCalledOnce();
    await act(async () => toggle().click());
    expect(setLockScreenRemote).toHaveBeenLastCalledWith(false);
    expect(toggle().checked).toBe(false);
    act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(toggle()).toBeNull();
    act(() => trigger().click());
    expect(toggle().checked).toBe(false);
    expect(getLockScreenRemote).toHaveBeenCalledOnce();
  });

  it("hides the control outside the desktop bridge", async () => {
    vi.stubGlobal("memmy", undefined);
    await render();
    expect(trigger()).toBeNull();
  });

  it("disables changes while restoring or saving and keeps the saved value on write failure", async () => {
    let resolvePreference!: (enabled: boolean) => void;
    getLockScreenRemote.mockImplementationOnce(() => new Promise(resolve => { resolvePreference = resolve; }));
    await render();
    await act(async () => trigger().click());
    expect(toggle().disabled).toBe(true);
    expect(document.querySelector(".settings-switch-thumb")).toBeNull();
    await act(async () => resolvePreference(true));
    expect(toggle().checked).toBe(true);
    expect(document.querySelector(".settings-switch-thumb")).not.toBeNull();
    let rejectSave!: () => void;
    setLockScreenRemote.mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
    await act(async () => toggle().click());
    expect(toggle().disabled).toBe(true);
    expect(toggle().checked).toBe(false);
    await act(async () => rejectSave());
    expect(toggle().disabled).toBe(false);
    expect(toggle().checked).toBe(true);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("allows retrying a failed read by reopening", async () => {
    getLockScreenRemote.mockRejectedValueOnce(new Error("Preload failed"))
      .mockRejectedValueOnce(new Error("Unavailable"));
    await render();
    await act(async () => trigger().click());
    expect(toggle().disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => trigger().click());
    await act(async () => trigger().click());
    expect(toggle().disabled).toBe(false);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(getLockScreenRemote).toHaveBeenCalledTimes(3);
  });
});
