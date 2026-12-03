// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { InstalledPluginSchema, type PluginCommandContribution } from "@memmy/local-api-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { formatMessage, messageCatalogs, type MessageKey, type MessageValues } from "../../i18n/messages.js";
import {
  addPluginCommandToDraft,
  PluginMarketplaceSection,
  pluginUseDraft,
  type MarketplacePlugin,
  type PluginMarketplaceSectionProps
} from "../plugin-marketplace-section.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const literature: MarketplacePlugin = {
  id: "literature-review",
  name: "文献综述",
  description: "检索文献并完成综述。",
  category: "research",
  defaultInstalled: true,
  requiresOfficialModel: true,
  requiresLogin: true,
  installable: true
};
const office: MarketplacePlugin = {
  id: "office",
  name: "Office",
  description: "生成和处理办公文档。",
  category: "office",
  installable: true
};

function installed(plugin: MarketplacePlugin, state: "active" | "pending_approval" | "disabled" | "failed" = "active"): MarketplacePlugin {
  return {
    ...plugin,
    installed: InstalledPluginSchema.parse({
      id: plugin.id,
      version: "1.0.0",
      manifest: {
        apiVersion: "memmy/v1", id: plugin.id, name: plugin.name, version: "1.0.0",
        runtime: { adapter: "command", config: { command: "runtime.js" } },
        capabilities: [{ id: "run", name: "Run", description: "Run", inputSchema: {}, outputSchema: {}, execution: "job" }],
        permissions: [
          { type: "network", hosts: ["arxiv.org"] },
          { type: "host-service", services: ["file-input", "plugin-data", "artifact-host", "model-inference"] }
        ]
      },
      state,
      approvedPermissions: [], config: {}, lastError: null,
      createdAt: "2026-09-14T00:00:00.000Z", updatedAt: "2026-09-14T00:00:00.000Z"
    })
  };
}

describe("PluginMarketplaceSection", () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: PluginMarketplaceSectionProps;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    props = {
      plugins: [installed(literature), office], officialModelReady: true,
      onInstall: vi.fn(), onUpdate: vi.fn(), onUninstall: vi.fn(), onEnable: vi.fn(), onAddToChat: vi.fn(), onConfigureModel: vi.fn(), onRefresh: vi.fn(), onSignIn: vi.fn(),
      onCheckUpdate: vi.fn(async () => ({ updateAvailable: false }))
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  async function render(patch: Partial<PluginMarketplaceSectionProps> = {}, language = "zh-CN") {
    props = { ...props, ...patch };
    await act(async () => root.render(<I18nProvider language={language}><PluginMarketplaceSection {...props} /></I18nProvider>));
  }

  function button(text: string, scope: ParentNode = container): HTMLButtonElement {
    const found = Array.from(scope.querySelectorAll("button")).find((item) => item.textContent === text || item.getAttribute("aria-label") === text);
    if (!found) throw new Error(`Button not found: ${text}`);
    return found;
  }

  async function click(text: string, scope?: ParentNode) {
    await act(async () => button(text, scope).click());
  }

  it.each([
    ["zh-CN", "waiting", "等待更新", "等待任务完成后更新"],
    ["zh-CN", "installing", "更新中", "正在更新…"],
    ["en-US", "waiting", "Queued", "Waiting for tasks to finish before updating"],
    ["en-US", "installing", "Updating", "Updating…"]
  ] as const)("shows the %s %s update state as the card's status button", async (language, state, label, explanation) => {
    const plugin = installed({ ...literature, version: "2.0.0" });
    plugin.installed!.update = { status: state, version: "2.0.0" };
    await render({ plugins: [plugin], signedIn: true }, language);
    const badge = container.querySelector<HTMLElement>(".plugin-marketplace-action--status")!;
    expect(badge.textContent).toBe(label);
    expect(badge.getAttribute("aria-label")).toBe(explanation);
    expect(badge.getAttribute("data-update-state")).toBe(state);
    expect(badge.tabIndex).toBe(0);
    expect(badge.querySelector(".animate-spin") !== null).toBe(state === "installing");
    await act(async () => badge.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(explanation);
    await act(async () => badge.blur());
    await act(async () => container.querySelector<HTMLButtonElement>(".plugin-marketplace-summary")!.click());
    expect(document.querySelector(".plugin-marketplace-update-note")?.textContent).toBe(explanation);
    expect(document.querySelector(".plugin-marketplace-detail-actions")?.textContent).toContain(label);
  });

  async function search(value: string, label = "搜索插件") {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    if (!input) throw new Error(`Search input not found: ${label}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("keeps the card focused on trying an installed plugin and offers its known update in details", async () => {
    const plugin = { ...installed(literature), version: "1.1.0" };
    await render({ plugins: [plugin] });
    const card = container.querySelector('article[aria-label="文献综述"]')!;
    expect(card.querySelector(".plugin-marketplace-card-try")?.textContent).toBe("");
    expect(card.querySelector(".lucide-message-square")).not.toBeNull();
    expect(card.querySelector('[aria-haspopup="menu"]')).toBeNull();
    await click("查看文献综述详情");
    const dialog = document.querySelector('[role="dialog"]')!;
    await click("文献综述更多操作", dialog);
    const checkItem = button("检查更新", dialog);
    expect(checkItem.textContent).toContain("当前版本：1.0.0");
    const versionDescription = document.getElementById(checkItem.getAttribute("aria-describedby") ?? "");
    expect(versionDescription?.textContent).toBe("当前版本：1.0.0");
    await click("更新至 v1.1.0", dialog);
    expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith(plugin);
    expect(props.onInstall).not.toHaveBeenCalled();
  });

  it.each(["0.9.0", "1.0.0"])("does not offer an update when catalog version %s is not newer", async (version) => {
    await render({ plugins: [{ ...installed(literature), version }] });
    await click("查看文献综述详情");
    const dialog = document.querySelector('[role="dialog"]')!;
    await click("文献综述更多操作", dialog);
    expect(button("检查更新", dialog).textContent).toContain("当前版本：1.0.0");
    expect(dialog.querySelector('[role="menu"]')?.textContent).not.toContain("更新至");
  });

  it("opens details from the card surface and keeps overflow only in the detail footer", async () => {
    await render();
    const cards = Array.from(container.querySelectorAll<HTMLElement>("article"));
    expect(cards).toHaveLength(2);
    expect(cards.every((card) => card.querySelectorAll(".plugin-marketplace-row-actions > *").length === 1)).toBe(true);
    expect(cards.every((card) => card.querySelector('[aria-haspopup="menu"]') === null)).toBe(true);
    await act(async () => cards[0]!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("文献综述");
    expect(dialog.querySelector(".plugin-marketplace-detail-status")?.textContent ?? "").not.toContain("已安装");
    expect(dialog.querySelector('.modal-header [aria-haspopup="menu"]')).toBeNull();
    const footer = dialog.querySelector('.plugin-marketplace-detail-actions')!;
    const menu = footer.querySelector('[aria-haspopup="menu"]')!;
    const primary = footer.querySelector('.plugin-marketplace-detail-primary')!;
    expect(menu.compareDocumentPosition(primary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(primary.textContent).toBe("在对话中使用");
  });

  it("shows an up-to-date toast and closes the detail menu", async () => {
    const onCheckUpdate = vi.fn(async () => ({ updateAvailable: false, version: "1.0.0" }));
    await render({ onCheckUpdate });
    await click("查看文献综述详情");
    const dialog = document.querySelector('[role="dialog"]')!;
    const backdropClassName = dialog.parentElement!.className;
    await click("文献综述更多操作", dialog);
    vi.useFakeTimers();
    try {
      await click("检查更新", dialog.querySelector('[role="menu"]')!);
      expect(onCheckUpdate).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
      expect(dialog.querySelector('[role="menu"]')).toBeNull();
      const toast = document.body.querySelector<HTMLElement>(":scope > .plugin-marketplace-floating-toast")!;
      expect(toast.textContent).toContain("已是最新版本");
      expect(toast.querySelector(".invite-result-toast__panel .banner-success")).not.toBeNull();
      expect(toast.querySelector(".banner-info")).toBeNull();
      expect(toast.querySelector("button")).toBeNull();
      expect(dialog.parentElement!.className).toBe(backdropClassName);
      expect(dialog.contains(toast)).toBe(false);
      expect(dialog.querySelector(".plugin-marketplace-detail-content .plugin-marketplace-floating-toast")).toBeNull();
      expect(dialog.querySelector('[data-check-result="current"]')).toBeNull();
      expect(dialog.querySelector(".banner")).toBeNull();
      await act(async () => vi.advanceTimersByTime(3_399));
      expect(document.body.querySelector(".plugin-marketplace-floating-toast")).not.toBeNull();
      await act(async () => vi.advanceTimersByTime(1));
      expect(document.body.querySelector(".plugin-marketplace-floating-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a new-version toast and retains its update action when the menu is reopened", async () => {
    const onCheckUpdate = vi.fn(async () => ({ updateAvailable: true, version: "2.0.0" }));
    await render({ onCheckUpdate });
    await click("查看文献综述详情");
    const dialog = document.querySelector('[role="dialog"]')!;
    await click("文献综述更多操作", dialog);
    vi.useFakeTimers();
    try {
      await click("检查更新", dialog.querySelector('[role="menu"]')!);
      expect(onCheckUpdate).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
      expect(dialog.querySelector('[role="menu"]')).toBeNull();
      const toast = document.body.querySelector<HTMLElement>(":scope > .plugin-marketplace-floating-toast")!;
      expect(toast.textContent).toContain("发现新版本 v2.0.0");
      expect(toast.querySelector(".invite-result-toast__panel .banner-info")).not.toBeNull();
      expect(toast.querySelector(".banner-success")).toBeNull();
      expect(toast.querySelector("button")).toBeNull();
      expect(dialog.contains(toast)).toBe(false);
      expect(dialog.querySelector(".plugin-marketplace-detail-content .plugin-marketplace-floating-toast")).toBeNull();
      await click("文献综述更多操作", dialog);
      expect(button("更新至 v2.0.0", dialog)).toBeDefined();
      expect(dialog.querySelector('[data-check-result="available"]')).toBeNull();
      await act(async () => vi.advanceTimersByTime(3_400));
      expect(document.body.querySelector(".plugin-marketplace-floating-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an unknown update status in the floating danger toast", async () => {
    const onCheckUpdate = vi.fn(async () => ({ updateAvailable: false }));
    await render({ onCheckUpdate });
    await click("查看文献综述详情");
    const dialog = document.querySelector('[role="dialog"]')!;
    await click("文献综述更多操作", dialog);
    vi.useFakeTimers();
    try {
      await click("检查更新", dialog.querySelector('[role="menu"]')!);
      expect(onCheckUpdate).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
      expect(dialog.querySelector('[role="menu"]')).toBeNull();
      const toast = document.body.querySelector<HTMLElement>(":scope > .plugin-marketplace-floating-toast")!;
      expect(toast.textContent).toContain("暂时无法确认是否为最新版本");
      expect(toast.querySelector(".invite-result-toast__panel .banner-danger")).not.toBeNull();
      expect(toast.querySelector("button")).toBeNull();
      expect(dialog.querySelector(".banner-danger")).toBeNull();
      expect(container.querySelector(".banner-danger")).toBeNull();
      await act(async () => vi.advanceTimersByTime(3_400));
      expect(document.body.querySelector(".plugin-marketplace-floating-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a failed update check in the floating danger toast without starting an update", async () => {
    const onCheckUpdate = vi.fn(async () => { throw new Error("registry unavailable"); });
    await render({ onCheckUpdate });
    await click("查看文献综述详情");
    const dialog = document.querySelector('[role="dialog"]')!;
    await click("文献综述更多操作", dialog);
    vi.useFakeTimers();
    try {
      await click("检查更新", dialog.querySelector('[role="menu"]')!);
      expect(onCheckUpdate).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
      expect(dialog.querySelector('[role="menu"]')).toBeNull();
      const toast = document.body.querySelector<HTMLElement>(":scope > .plugin-marketplace-floating-toast")!;
      expect(toast.textContent).toContain("检查文献综述更新失败，请稍后重试。");
      expect(toast.querySelector(".invite-result-toast__panel .banner-danger")).not.toBeNull();
      expect(toast.querySelector("button")).toBeNull();
      expect(dialog.querySelector(".banner-danger")).toBeNull();
      expect(container.querySelector(".banner-danger")).toBeNull();
      expect(props.onUpdate).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTime(3_400));
      expect(document.body.querySelector(".plugin-marketplace-floating-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("presents plugins and searches names and descriptions without changing installation counts", async () => {
    await render();
    expect(container.querySelector("h2")?.textContent).toBe("插件");
    expect(container.querySelector(".memory-panel__subtitle")?.textContent).toContain("完整任务能力");
    expect(container.querySelector('input[aria-label="搜索插件"]')?.getAttribute("placeholder")).toBe("搜索插件");
    await search("  oFFicE  ");
    expect(Array.from(container.querySelectorAll("article")).map((item) => item.getAttribute("aria-label"))).toEqual(["Office"]);
    expect(button("已安装 (1)")).toBeDefined();
    await search("检索文献");
    expect(Array.from(container.querySelectorAll("article")).map((item) => item.getAttribute("aria-label"))).toEqual(["文献综述"]);
    expect(button("已安装 (1)")).toBeDefined();
    expect(props.plugins).toHaveLength(2);
    expect(props.onInstall).not.toHaveBeenCalled();
    expect(props.onUninstall).not.toHaveBeenCalled();
  });

  it("intersects search with the installed filter and preserves that filter when search is cleared", async () => {
    await render();
    await search("办公文档");
    expect(container.querySelectorAll("article")).toHaveLength(1);
    await click("已安装 (1)");
    expect(container.querySelectorAll("article")).toHaveLength(0);
    expect(container.textContent).toContain("没有找到匹配的插件");
    expect(container.textContent).not.toContain("还没有安装插件");
    expect(button("已安装 (1)").getAttribute("aria-pressed")).toBe("true");
    await search("");
    expect(Array.from(container.querySelectorAll("article")).map((item) => item.getAttribute("aria-label"))).toEqual(["文献综述"]);
    await click("全部");
    expect(container.querySelectorAll("article")).toHaveLength(2);
  });

  it("filters installed plugins without changing the supplied catalog", async () => {
    await render();
    expect(container.querySelectorAll("article")).toHaveLength(2);
    await click("已安装 (1)");
    expect(container.querySelectorAll("article")).toHaveLength(1);
    expect(container.textContent).not.toContain("Office");
    await click("全部");
    expect(container.querySelectorAll("article")).toHaveLength(2);
    expect(props.onInstall).not.toHaveBeenCalled();
  });

  it("counts and filters only active installations", async () => {
    const failed = installed(office, "failed");
    const disabled = installed({ ...office, id: "disabled", name: "停用插件" }, "disabled");
    const pending = installed({ ...office, id: "pending", name: "待授权插件" }, "pending_approval");
    await render({ plugins: [installed(literature), failed, disabled, pending] });
    expect(button("已安装 (1)")).toBeDefined();
    await click("已安装 (1)");
    expect(Array.from(container.querySelectorAll("article")).map((item) => item.getAttribute("aria-label"))).toEqual(["文献综述"]);
  });

  it("keeps uninstall in the detail overflow, requires confirmation, and waits for installation state", async () => {
    await render();
    expect(container.querySelector('article [aria-haspopup="menu"]')).toBeNull();
    await click("查看文献综述详情");
    await click("文献综述更多操作", document.querySelector("[role=dialog]")!);
    expect(button("卸载", document.querySelector('[role="dialog"] [role="menu"]')!).querySelector(".lucide-trash-2")).not.toBeNull();
    await click("卸载", document.querySelector('[role="dialog"] [role="menu"]')!);
    expect(props.onUninstall).not.toHaveBeenCalled();
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("新任务将无法使用此插件");
    await click("取消", document.querySelector("[role=dialog]")!);
    expect(props.onUninstall).not.toHaveBeenCalled();
    await click("查看文献综述详情");
    await click("文献综述更多操作", document.querySelector("[role=dialog]")!);
    await click("卸载", document.querySelector('[role="dialog"] [role="menu"]')!);
    await click("卸载", document.querySelector("[role=dialog]")!);
    expect(props.onUninstall).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
    expect(container.querySelector('article [aria-label="将文献综述加入对话"]')).not.toBeNull();
    await render({ plugins: [literature, office] });
    expect(container.querySelector('article [aria-label="将文献综述加入对话"]')).toBeNull();
    expect(button("安装文献综述").disabled).toBe(false);
  });

  it("shows a forthcoming release honestly and never calls install", async () => {
    await render({ plugins: [{ ...office, installable: false }] });
    const cardStatus = container.querySelector('article[aria-label="Office"] [role="status"]')!;
    expect(cardStatus.textContent).toBe("即将上线");
    expect(cardStatus.tagName).toBe("SPAN");
    await click("查看Office详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain("当前尚未提供可安装版本");
    expect(button("即将上线", dialog).disabled).toBe(true);
    await click("即将上线", dialog);
    expect(props.onInstall).not.toHaveBeenCalled();
  });

  it("introduces Teach Mode with its own copy instead of the generic category placeholder", async () => {
    const teach: MarketplacePlugin = {
      id: "teach-mode", name: "Teach Mode", category: "other", installable: true,
      description: "在当前对话中录制你演示的电脑操作，并默认把这段操作整理成可复用技能。"
    };
    await render({ plugins: [teach] });
    expect(container.querySelector('.plugin-marketplace-description')?.textContent).toBe(teach.description);
    await click("查看Teach Mode详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.querySelector(".plugin-marketplace-detail-description")?.textContent)
      .toBe("在当前对话中录制你演示的电脑操作，并默认把这段操作整理成可复用技能。");
    expect(dialog.textContent).not.toContain("按照你的任务要求提供相应功能");
    expect(dialog.textContent).toContain("录制我正在做的操作，整理成可复用的技能");
    expect(dialog.textContent).not.toContain("整理这份材料，列出关键要点");
  });

  it("shows literature review model guidance without blocking custom models", async () => {
    await render({ officialModelReady: false });
    const reviewCard = container.querySelector('article[aria-label="文献综述"]')!;
    expect(reviewCard.textContent).not.toContain("需配置模型");
    expect(reviewCard.querySelector('[aria-label="将文献综述加入对话"]')).not.toBeNull();
    await click("查看文献综述详情");
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("只建议使用自行配置且性能较强的模型");
    await click("在对话中使用", document.querySelector("[role=dialog]")!);
    expect(props.onConfigureModel).not.toHaveBeenCalled();
    expect(props.onAddToChat).toHaveBeenCalledOnce();
    expect(props.onInstall).not.toHaveBeenCalled();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(button("安装Office", container.querySelector('article[aria-label="Office"]')!).disabled).toBe(false);
  });

  it("installs from a catalog card with one click and no confirmation dialog", async () => {
    await render({ plugins: [office] });
    await click("安装Office");
    expect(props.onInstall).toHaveBeenCalledExactlyOnceWith(office);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(button("安装Office").disabled).toBe(false);
    expect(container.querySelector('article [aria-label="将Office加入对话"]')).toBeNull();
  });

  it("installs from details with one click without fabricating an installed state", async () => {
    await render({ plugins: [literature], officialModelReady: false });
    await click("查看文献综述详情");
    await click("安装文献综述", document.querySelector("[role=dialog]")!);
    expect(props.onInstall).toHaveBeenCalledExactlyOnceWith(literature);
    expect(container.querySelector(".confirm-dialog")).toBeNull();
    expect(button("安装文献综述").disabled).toBe(false);
    expect(container.querySelector('article [aria-label="将文献综述加入对话"]')).toBeNull();
  });

  it.each(["pending_approval", "disabled", "failed"] as const)("continues a %s installation from the card without another install request", async (state) => {
    const plugin = installed(literature, state);
    await render({ plugins: [plugin] });
    expect(button("安装文献综述").textContent).toBe("安装");
    expect(container.textContent).not.toContain("授权");
    expect(container.querySelector('article [aria-label="将文献综述加入对话"]')).toBeNull();
    await click("安装文献综述");
    expect(props.onEnable).toHaveBeenCalledExactlyOnceWith(plugin);
    expect(props.onInstall).not.toHaveBeenCalled();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(container.querySelector('article [aria-label="将文献综述加入对话"]')).toBeNull();
  });

  it("keeps requirements and capability explanations in details without exposing a permission approval flow", async () => {
    await render({ plugins: [installed(literature, "pending_approval")] });
    expect(container.querySelector("article")?.textContent).not.toContain("默认提供");
    expect(container.querySelector("article")?.textContent).not.toContain("需官方模型");
    await click("查看文献综述详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.querySelector("figure")).not.toBeNull();
    // An incomplete installation is not usable yet, so its examples stay read-only.
    expect(dialog.querySelector("figure button")).toBeNull();
    expect(dialog.textContent).toContain("只建议使用自行配置且性能较强的模型");
    expect(dialog.textContent).not.toContain("能力说明");
    expect(dialog.textContent).toContain("根据研究主题检索论文");
    expect(dialog.querySelector(".plugin-marketplace-detail-status")).toBeNull();
    expect(dialog.textContent).not.toContain("arxiv.org");
    expect(dialog.textContent).not.toContain("host-service");
    expect(dialog.textContent).not.toContain("授权");
    await click("安装文献综述", dialog);
    expect(props.onEnable).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("disables lifecycle actions while the parent is processing a mutation", async () => {
    await render({ busyId: literature.id });
    expect(button("安装Office").disabled).toBe(true);
    expect(container.querySelector('article [aria-haspopup="menu"]')).toBeNull();
    expect(button("刷新").disabled).toBe(true);
    await click("安装Office");
    expect(props.onInstall).not.toHaveBeenCalled();
  });

  it("disables installation, activation and an already-open confirmation while refreshing", async () => {
    await render();
    await click("查看文献综述详情");
    await click("文献综述更多操作", document.querySelector("[role=dialog]")!);
    await click("卸载", document.querySelector('[role="dialog"] [role="menu"]')!);
    await render({ loading: true });
    expect(button("卸载", document.querySelector("[role=dialog]")!).disabled).toBe(true);
    await click("卸载", document.querySelector("[role=dialog]")!);
    expect(props.onUninstall).not.toHaveBeenCalled();
    await click("取消", document.querySelector("[role=dialog]")!);
    expect(button("安装Office").disabled).toBe(true);
    expect(container.querySelector('article [aria-haspopup="menu"]')).toBeNull();
    await render({ plugins: [installed(literature, "pending_approval"), office] });
    expect(button("安装文献综述").disabled).toBe(true);
    await click("安装文献综述");
    expect(props.onEnable).not.toHaveBeenCalled();
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("renders a localized installed empty state and supports refresh", async () => {
    await render({ plugins: [office] }, "en-US");
    expect(container.querySelector("h2")?.textContent).toBe("Plugins");
    await search("no match", "Search plugins");
    expect(container.textContent).toContain("No plugins match your search");
    await search("", "Search plugins");
    await click("Installed (0)");
    expect(container.textContent).toContain("No plugins installed");
    await click("Refresh");
    expect(props.onRefresh).toHaveBeenCalledOnce();
  });

  it("blocks mutations after a list error while allowing refresh", async () => {
    await render();
    await click("查看文献综述详情");
    await click("文献综述更多操作", document.querySelector("[role=dialog]")!);
    await click("卸载", document.querySelector('[role="dialog"] [role="menu"]')!);
    await render({ actionsDisabled: true, error: "插件列表加载失败，请重试。" });
    expect(button("卸载", document.querySelector("[role=dialog]")!).disabled).toBe(true);
    await click("卸载", document.querySelector("[role=dialog]")!);
    expect(props.onUninstall).not.toHaveBeenCalled();
    await click("取消", document.querySelector("[role=dialog]")!);
    expect(button("安装Office").disabled).toBe(true);
    await click("查看文献综述详情");
    await click("文献综述更多操作", document.querySelector("[role=dialog]")!);
    expect(button("检查更新", document.querySelector('[role="dialog"] [role="menu"]')!).disabled).toBe(true);
    expect(button("卸载", document.querySelector('[role="dialog"] [role="menu"]')!).disabled).toBe(true);
    await click("关闭", document.querySelector("[role=dialog]")!);
    expect(button("刷新").disabled).toBe(false);
    await click("刷新");
    expect(props.onRefresh).toHaveBeenCalledOnce();
    await render({ plugins: [installed(literature, "pending_approval")] });
    expect(button("安装文献综述").disabled).toBe(true);
  });

  it("does not mistake an unknown model state for missing configuration or block uninstall", async () => {
    await render({ officialModelReady: undefined });
    expect(container.querySelector('article[aria-label="文献综述"] [aria-label="将文献综述加入对话"]')).not.toBeNull();
    expect(container.textContent).not.toContain("需配置模型");
    expect(container.textContent).not.toContain("配置官方模型");
    await click("查看文献综述详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).not.toContain("暂未获取模型状态");
    await click("文献综述更多操作", dialog);
    expect(button("卸载", dialog.querySelector('[role="menu"]')!).disabled).toBe(false);
    await click("卸载", dialog.querySelector('[role="menu"]')!);
    await click("卸载", document.querySelector("[role=dialog]")!);
    expect(props.onUninstall).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
    expect(props.onConfigureModel).not.toHaveBeenCalled();
  });

  it("adds an installed plugin to chat from the catalog and from details", async () => {
    await render();
    await click("将文献综述加入对话");
    expect(props.onAddToChat).toHaveBeenCalledExactlyOnceWith(props.plugins[0]);
    await click("查看文献综述详情");
    await click("在对话中使用", document.querySelector("[role=dialog]")!);
    expect(props.onAddToChat).toHaveBeenCalledTimes(2);
    expect(props.onAddToChat).toHaveBeenLastCalledWith(props.plugins[0]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("gates only login-required plugins when signed out and leaves others installable", async () => {
    await render({ signedIn: false });
    // The catalog stays browsable; there is no section-wide login wall.
    expect(container.textContent).not.toContain("请先登录");
    expect(container.querySelectorAll("article")).toHaveLength(2);
    // Office declares no login requirement, so it installs without signing in.
    const officeCard = container.querySelector('article[aria-label="Office"]')!;
    await click("安装Office", officeCard);
    expect(props.onInstall).toHaveBeenCalledExactlyOnceWith(office);
    // Literature explicitly requires login; its model recommendation is independent.
    const reviewCard = container.querySelector('article[aria-label="文献综述"]')!;
    expect(button("将文献综述加入对话", reviewCard).textContent).toBe("");
    await click("将文献综述加入对话", reviewCard);
    expect(props.onSignIn).toHaveBeenCalledOnce();
  });

  it("prompts sign-in from details for a login-required plugin without offering add-to-chat", async () => {
    await render({ signedIn: false });
    await click("查看文献综述详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain("需登录");
    expect(button("去登录", dialog)).toBeDefined();
    expect(Array.from(dialog.querySelectorAll("button")).some((item) => item.textContent === "加入对话")).toBe(false);
    await click("去登录", dialog);
    expect(props.onSignIn).toHaveBeenCalledOnce();
    expect(props.onInstall).not.toHaveBeenCalled();
  });

  it.each([
    ["zh-CN", { install: "安装", useInChat: "在对话中使用", comingSoon: "即将上线", denied: "暂无使用资格", installLabel: "安装新插件", useLabel: "将Office加入对话", updateMenu: "更新至 v2.0.0" }],
    ["en-US", { install: "Install", useInChat: "Use in chat", comingSoon: "Coming soon", denied: "Access unavailable", installLabel: "Install 新插件", useLabel: "Add Office to chat", updateMenu: "Update to v2.0.0" }]
  ] as const)("keeps one card action and localizes its accessible label in %s", async (language, labels) => {
    const installable: MarketplacePlugin = { id: "fresh", name: "新插件", description: "等待安装。", category: "other", installable: true };
    const updatable = { ...installed(literature), version: "2.0.0" };
    const retryable = installed({ ...installable, id: "retry", name: "重试插件" }, "failed");
    const unavailable = { ...installable, id: "soon", name: "待上线插件", installable: false };
    const denied: MarketplacePlugin = {
      ...installable, id: "denied", name: "受限插件",
      eligibility: { visible: true, canInstall: false, canUse: false, reason: "entitlement_required" }
    };
    await render({ plugins: [installable, updatable, installed(office), retryable, unavailable, denied] }, language);
    const card = (name: string) => container.querySelector(`article[aria-label="${name}"]`)!;
    const action = (name: string) => card(name).querySelector<HTMLElement>(".plugin-marketplace-action, .plugin-marketplace-card-try")!;
    expect(action("新插件").textContent).toBe(labels.install);
    expect(action("新插件").className).toContain("plugin-marketplace-action--install");
    expect(action("文献综述").textContent).toBe("");
    expect(action("Office").textContent).toBe("");
    expect(action("Office").className).toContain("plugin-marketplace-card-try");
    expect(action("Office").querySelector(".lucide-message-square")).not.toBeNull();
    expect(action("重试插件").textContent).toBe(labels.install);
    expect(action("待上线插件").textContent).toBe(labels.comingSoon);
    expect(action("待上线插件").tagName).toBe("SPAN");
    expect(action("受限插件").textContent).toBe(labels.denied);
    expect(action("受限插件").tagName).toBe("SPAN");
    // Readable labels survive the shorter visible text.
    expect(action("新插件").getAttribute("aria-label")).toBe(labels.installLabel);
    expect(action("Office").getAttribute("aria-label")).toBe(labels.useLabel);
    await act(async () => action("Office").focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(labels.useInChat);
    await act(async () => action("Office").blur());
    expect(card("文献综述").querySelector('[aria-haspopup="menu"]')).toBeNull();
    await act(async () => card("文献综述").querySelector<HTMLButtonElement>(".plugin-marketplace-summary")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector(".plugin-marketplace-detail-primary")?.textContent).toBe(labels.useInChat);
    await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
    expect(dialog.querySelector('[role="menu"]')?.textContent).toContain(labels.updateMenu);
    expect(dialog.querySelector('[role="menu"]')?.textContent).toContain(language === "zh-CN" ? "卸载" : "Uninstall");
    // The hover-only check / try-it swap is gone; installed cards have one stable primary action.
    expect(card("Office").querySelector(".plugin-marketplace-installed-check")).toBeNull();
    expect(card("Office").querySelector(".plugin-marketplace-try")).toBeNull();
    expect(card("Office").querySelector("[aria-label*=\"更多操作\"], [aria-label*=\"options\"]")).toBeNull();
  });

  it("keeps the install label for a login-required plugin and navigates to sign-in when clicked", async () => {
    const signInOnly: MarketplacePlugin = { id: "account", name: "账号插件", description: "需登录使用。", category: "other", installable: true, requiresLogin: true };
    await render({ plugins: [signInOnly], signedIn: false });
    const action = container.querySelector<HTMLButtonElement>("article .plugin-marketplace-action")!;
    expect(action.textContent).toBe("安装");
    expect(action.className).toContain("plugin-marketplace-action--install");
    expect(action.getAttribute("aria-label")).toBe("安装账号插件");
    expect(action.title).toBe("登录后使用");
    await click("安装账号插件");
    expect(props.onSignIn).toHaveBeenCalledOnce();
    expect(props.onInstall).not.toHaveBeenCalled();
  });

  it("prefers the icon declared by the plugin and keeps the category color", async () => {
    await render({ plugins: [{ ...office, icon: "disc" }, { ...literature, id: "plain", name: "普通插件", icon: "not-a-plugin-icon" }] });
    const officeCard = container.querySelector('article[aria-label="Office"]')!;
    expect(officeCard.querySelector(".lucide-disc")).not.toBeNull();
    expect(officeCard.querySelector(".plugin-marketplace-icon--office")).not.toBeNull();
    expect(container.querySelector('article[aria-label="普通插件"] .lucide-book-open')).not.toBeNull();
    await click("查看Office详情");
    expect(document.querySelector("[role=dialog] .lucide-disc")).not.toBeNull();
  });

  it("shows load errors as danger banners and reminders as warnings", async () => {
    await render({
      plugins: [office],
      error: "插件列表加载失败，请重试。",
      notices: ["远程插件目录暂不可用，已安装的插件仍可使用。", "无法读取模型配置，请刷新后查看模型状态。"]
    });
    const banners = Array.from(container.querySelectorAll<HTMLElement>(".banner"));
    expect(banners).toHaveLength(3);
    expect(banners[0]!.className).toContain("banner-danger");
    expect(banners[0]!.textContent).toBe("插件列表加载失败，请重试。");
    expect(banners.slice(1).every((banner) => banner.className.includes("banner-warning"))).toBe(true);
    expect(banners[1]!.textContent).toContain("远程插件目录暂不可用");
    expect(banners[2]!.textContent).toContain("无法读取模型配置");
  });

  it("reports an action failure once above the grid and only marks the affected card", async () => {
    await render({
      plugins: [installed(literature), installed(office)],
      actionError: "文献综述安装失败，请重试。", actionErrorPluginId: literature.id
    });
    const banner = container.querySelector<HTMLElement>(".banner-danger")!;
    expect(banner.textContent).toBe("文献综述安装失败，请重试。");
    expect(container.querySelector(".plugin-marketplace-row-error")).toBeNull();
    expect(container.querySelector('article[aria-label="文献综述"]')!.className).toContain("plugin-marketplace-row--error");
    expect(container.querySelector('article[aria-label="Office"]')!.className).not.toContain("plugin-marketplace-row--error");
  });

  it("shows in-progress work in the same button shape as the other card states", async () => {
    await render({ plugins: [installed(literature), installed(office)], busyId: literature.id });
    const status = container.querySelector<HTMLElement>(".plugin-marketplace-action--status")!;
    expect(status.tagName).toBe("SPAN");
    expect(status.textContent).toBe("处理中");
    expect(status.getAttribute("aria-label")).toBe("正在处理文献综述");
    expect(status.getAttribute("data-update-state")).toBeNull();
    expect(status.className).toContain("plugin-marketplace-action--disabled");
    expect(status.querySelector(".animate-spin")).not.toBeNull();
  });

  it("shows one failure banner in the detail while preserving the failed state and distinct load errors", async () => {
    await render({
      plugins: [installed(literature, "failed")],
      actionError: "文献综述安装失败，请重试。", actionErrorPluginId: literature.id
    });
    await click("查看文献综述详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.querySelectorAll(".banner-danger")).toHaveLength(1);
    expect(dialog.querySelector(".banner-danger")!.textContent).toBe("文献综述安装失败，请重试。");
    await act(async () => dialog.querySelector<HTMLButtonElement>(".banner-danger .banner__dismiss")!.click());
    expect(dialog.querySelectorAll(".banner-danger")).toHaveLength(1);
    expect(dialog.querySelector(".banner-danger")!.textContent).toContain("安装失败，请重试");
    expect(button("安装文献综述", dialog)).toBeDefined();
    await render({ error: "插件列表加载失败，请重试。" });
    const banners = Array.from(dialog.querySelectorAll<HTMLElement>(".banner-danger"));
    expect(banners).toHaveLength(2);
    expect(banners.map((banner) => banner.textContent)).toEqual([
      "插件列表加载失败，请重试。",
      expect.stringContaining("安装失败，请重试")
    ]);
    expect(dialog.querySelector(".plugin-marketplace-detail-error")).toBeNull();
  });
});

describe("plugin use draft", () => {
  const zhTranslator = (key: MessageKey, values?: MessageValues) => formatMessage(messageCatalogs["zh-CN"][key], values);
  const agentCommand: PluginCommandContribution = {
    command: "/review", name: "Review", description: "Create a review", capabilityId: "review", agentSkillId: "review"
  };
  const capabilityCommand: PluginCommandContribution = {
    command: "/review", name: "Review", description: "Create a review", capabilityId: "review"
  };

  function withCommands(plugin: MarketplacePlugin, commands: PluginCommandContribution[], state: "active" | "disabled" = "active"): MarketplacePlugin {
    const base = installed(plugin, state);
    return { ...base, installed: { ...base.installed!, manifest: { ...base.installed!.manifest, commands } } };
  }

  it("starts an Agent command with the plugin sentence when the draft is empty", () => {
    expect(pluginUseDraft(withCommands(literature, [agentCommand]), "", zhTranslator)).toBe("/review  使用文献综述帮我完成：");
  });

  it("keeps an Agent command in front of a draft the user already wrote", () => {
    expect(pluginUseDraft(withCommands(literature, [agentCommand]), "比较两篇论文", zhTranslator)).toBe("/review  比较两篇论文");
  });

  it("only prepends a capability command and never adds a sentence", () => {
    expect(pluginUseDraft(withCommands(literature, [capabilityCommand]), "", zhTranslator)).toBe("/review  ");
    expect(pluginUseDraft(withCommands(literature, [capabilityCommand]), "arxiv", zhTranslator)).toBe("/review  arxiv");
  });

  it("fills Office with its own prompt and never invents a command", () => {
    const officePlugin = withCommands(office, []);
    expect(pluginUseDraft(officePlugin, "", zhTranslator)).toBe(messageCatalogs["zh-CN"]["plugins.ui.officeTryItPrompt"]);
    expect(pluginUseDraft(officePlugin, "已有的草稿", zhTranslator)).toBe("已有的草稿");
  });

  it("does not treat the plugin id as a command", () => {
    expect(pluginUseDraft(installed(literature), "", zhTranslator)).toBe("使用文献综述帮我完成：");
    expect(pluginUseDraft(installed(literature), "比较两篇论文", zhTranslator)).toBe("比较两篇论文");
  });

  it("falls back to the generic sentence for an unknown plugin without a command", () => {
    const custom: MarketplacePlugin = { id: "custom", name: "自定义插件", description: "", category: "other", installable: true };
    expect(pluginUseDraft(custom, "", zhTranslator)).toBe("使用自定义插件帮我完成：");
  });

  it("uses the Teach Mode sentence instead of the generic one", () => {
    const teach = withCommands({ id: "teach-mode", name: "录制教学并生成技能", description: "", category: "other", installable: true },
      [{ command: "/teach-mode", name: "录制教学", description: "", capabilityId: "recording", agentSkillId: "teach-mode" }]);
    expect(pluginUseDraft(teach, "", zhTranslator)).toBe("/teach-mode  录制我接下来的电脑操作，结束后整理成可复用的技能。");
  });

  it("prepends a plugin command without duplicating it or replacing the draft", () => {
    expect(addPluginCommandToDraft("/literature-review", "")).toBe("/literature-review  ");
    expect(addPluginCommandToDraft("/literature-review", "比较两篇论文")).toBe("/literature-review  比较两篇论文");
    expect(addPluginCommandToDraft("/literature-review", "/literature-review")).toBe("/literature-review  ");
    expect(addPluginCommandToDraft("/literature-review", "/literature-review  比较两篇论文")).toBe("/literature-review  比较两篇论文");
  });
});
