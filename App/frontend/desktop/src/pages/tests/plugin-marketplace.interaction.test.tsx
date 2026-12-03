// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstalledPluginSchema, type PluginPermission } from "@memmy/local-api-contracts";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { marketplacePlugins, PluginMarketplace } from "../plugin-marketplace.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const context = vi.hoisted(() => ({
  clients: null as unknown,
  dispatch: vi.fn(),
  state: {
    account: { userId: "account-a" as string | null },
    agent: { currentChatId: null as string | null, newChatRequestId: 0, composerDraftsByScope: {} as Record<string, string> }
  }
}));
vi.mock("../../app/providers.js", () => ({ useApiClients: () => ({ clients: context.clients }) }));
vi.mock("../../state/app-state.js", () => ({ useAppState: () => ({ state: context.state, dispatch: context.dispatch }) }));

const pending = InstalledPluginSchema.parse({
  id: "literature-review", version: "0.5.18", state: "pending_approval", config: {},
  approvedPermissions: [], lastError: null, createdAt: "2026-09-14T00:00:00Z", updatedAt: "2026-09-14T00:00:00Z",
  manifest: { apiVersion: "memmy/v1", id: "literature-review", name: "文献综述", version: "0.5.18",
    runtime: { adapter: "command" }, permissions: [{ type: "network", hosts: ["arxiv.org"] }],
    capabilities: [{ id: "review", name: "Review", description: "Review", inputSchema: {}, outputSchema: {}, execution: "job" }] }
});

const legal = InstalledPluginSchema.parse({
  id: "legal-labor", version: "0.1.0-test.1", state: "active", config: {},
  approvedPermissions: [], lastError: null, createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z",
  manifest: { apiVersion: "memmy/v1", id: "legal-labor", name: "用工合规诊断", version: "0.1.0-test.1",
    requiredEntitlement: "plugin:legal-labor", runtime: { adapter: "command" }, permissions: [],
    capabilities: [{ id: "session-start", name: "开始诊断", description: "收集材料并生成用工合规诊断报告。", inputSchema: {}, outputSchema: {}, execution: "request" }] }
});

describe("live marketplace controller", () => {
  let root: Root;
  let container: HTMLDivElement;
  let records: typeof pending[];
  let clients: ReturnType<typeof createClients>;

  function createClients() {
    return {
      account: { getSession: vi.fn(async () => undefined) },
      plugins: {
        list: vi.fn(async () => [...records]),
        catalog: vi.fn(async () => [{ manifest: { ...pending.manifest, name: "文献综述", version: "0.5.18",
          rules: { requiresLogin: true, recommendsOfficialModel: true } },
          eligibility: { visible: true, canInstall: Boolean(context.state.account.userId), canUse: Boolean(context.state.account.userId), reason: context.state.account.userId ? null : "login_required" } }]),
        install: vi.fn(async () => { records = [pending]; return pending; }),
        update: vi.fn(async (_id: string, version: string) => {
          records = [{ ...records[0], version, manifest: { ...records[0].manifest, version } }];
          return records[0];
        }),
        approvePermissions: vi.fn(async (_pluginId: string, permissions: PluginPermission[]) => {
          records = [{ ...records[0], approvedPermissions: permissions, state: "installed" }];
          return records[0];
        }),
        enable: vi.fn(async () => { records = [{ ...records[0], state: "active" }]; return records[0]; }),
        uninstall: vi.fn(async () => { records = []; })
      },
      config: { getModelConfig: vi.fn(async () => ({ catalog: { effectiveCandidates: { account: [
        { source: "account", ownerAccountId: "account-a", available: true, capabilities: ["agent"] }
      ] } } })) }
    };
  }

  beforeEach(() => {
    records = [];
    clients = createClients(); context.clients = clients;
    context.dispatch.mockReset();
    context.state.account.userId = "account-a";
    context.state.agent = { currentChatId: null, newChatRequestId: 0, composerDraftsByScope: {} };
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); });
  async function render(language: "zh-CN" | "en-US" = "zh-CN") {
    await act(async () => root.render(<I18nProvider language={language}><PluginMarketplace /></I18nProvider>));
  }
  function button(label: string, scope: ParentNode = container) {
    const found = [...scope.querySelectorAll("button")].find((item) => item.textContent === label || item.getAttribute("aria-label") === label);
    if (!found) throw new Error(`Missing button ${label}`);
    return found;
  }
  async function click(label: string, scope?: ParentNode) { await act(async () => button(label, scope).click()); }
  async function openDetails(name = "文献综述") {
    if (!document.querySelector("[role=dialog]")) await click(`查看${name}详情`);
    return document.querySelector("[role=dialog]")!;
  }
  async function openDetailOptions(name = "文献综述") {
    const detail = await openDetails(name);
    await click(`${name}更多操作`, detail);
    return detail;
  }

  function addToChatButton() {
    return container.querySelector('article[aria-label="文献综述"] [aria-label="将文献综述加入对话"]');
  }

  it("prefers the plugin-declared description over an interface-only capability entry", () => {
    const teach = InstalledPluginSchema.parse({
      id: "teach-mode", version: "0.5.18-local.8", state: "active", config: {},
      approvedPermissions: [], lastError: null, createdAt: "2026-11-30T00:00:00Z", updatedAt: "2026-11-30T00:00:00Z",
      manifest: { apiVersion: "memmy/v1", id: "teach-mode", name: "Teach Mode", version: "0.5.18-local.8",
        description: "在当前对话中录制你演示的电脑操作，并默认把这段操作整理成可复用技能。",
        runtime: { adapter: "command" }, permissions: [],
        capabilities: [
          { id: "recording", name: "录制控制", description: "对话录制状态条与悬浮控制使用的内部入口，由界面调用。",
            inputSchema: {}, outputSchema: {}, execution: "request", agentVisible: false },
          { id: "recording_start", name: "开始录制", description: "开始录制用户接下来的电脑操作。",
            inputSchema: {}, outputSchema: {}, execution: "request" }
        ] }
    });
    const eligibility = { visible: true, canInstall: true, canUse: true, reason: null };
    const expectedCopy = {
      "zh-CN": "在当前对话中录制你演示的电脑操作，并默认把这段操作整理成可复用技能。",
      "en-US": "Record the computer actions you demonstrate in this conversation and, by default, turn them into a reusable skill."
    } as const;
    for (const language of ["zh-CN", "en-US"] as const) {
      const fromCatalog = marketplacePlugins([{ manifest: teach.manifest, eligibility }], [], language)[0]!;
      const fromRecord = marketplacePlugins(null, [{ ...teach, eligibility }], language)[0]!;
      expect(fromCatalog.description).toBe(expectedCopy[language]);
      expect(fromRecord.description).toBe(fromCatalog.description);
    }
  });

  it.each(["catalog", "installed"])("localizes official names and descriptions from %s without changing host records", (source) => {
    const review = { ...pending, manifest: { ...pending.manifest, name: "Literature Review" } };
    const office = { ...pending, id: "office", manifest: { ...pending.manifest, id: "office", name: "Office" } };
    const custom = { ...pending, id: "custom", manifest: { ...pending.manifest, id: "custom", name: "Custom plugin" } };
    const records = [review, office, custom];
    const catalog = source === "catalog" ? records.map(({ manifest }) => ({ manifest, eligibility: { visible: true, canInstall: true, canUse: true, reason: null } })) : null;
    const installed = source === "installed" ? records : [];
    const chinese = marketplacePlugins(catalog, installed, "zh-CN");
    expect(chinese.map(({ name }) => name)).toEqual(["文献综述", "Office", "Custom plugin"]);
    expect(chinese[0].description).toBe("检索论文、整理证据，生成带参考文献的综述初稿。");
    expect(chinese[1].description).toBe("创建和编辑 Word、Excel、PPT 文档，并处理 PDF 文件。");
    expect(chinese[2].description).toBe("Review");
    const english = marketplacePlugins(catalog, installed, "en-US");
    expect(english.map(({ name }) => name)).toEqual(["Literature Review", "Office", "Custom plugin"]);
    expect(english.map(({ description }) => description)).toEqual(["Review", "Review", "Review"]);
    expect(records.map(({ manifest }) => manifest.name)).toEqual(["Literature Review", "Office", "Custom plugin"]);
    if (source === "installed") expect(chinese[0].installed).toBe(review);
  });

  it("updates from detail options and reads back the host version", async () => {
    records = [{ ...pending, version: "0.5.17", manifest: { ...pending.manifest, version: "0.5.17" }, state: "active" }];
    await render();
    const detail = await openDetailOptions();
    await click("更新至 v0.5.18", detail);
    expect(clients.plugins.update).toHaveBeenCalledExactlyOnceWith("literature-review", "0.5.18");
    expect(clients.plugins.install).not.toHaveBeenCalled();
    expect(clients.plugins.enable).not.toHaveBeenCalled();
    expect(records[0].state).toBe("active");
    expect(container.querySelector('[aria-label="更新文献综述"]')).toBeNull();
    expect(addToChatButton()).not.toBeNull();
    const updatedDetail = await openDetailOptions();
    expect(button("检查更新", updatedDetail).querySelector(".plugin-marketplace-menu-version")?.textContent).toBe("当前版本：0.5.18");
  });

  it("checks one plugin for updates without installing the discovered release", async () => {
    records = [{ ...pending, version: "0.5.17", manifest: { ...pending.manifest, version: "0.5.17" }, state: "active" }];
    clients.plugins.catalog.mockResolvedValueOnce([{ manifest: { ...pending.manifest, version: "0.5.17" },
      eligibility: { visible: true, canInstall: true, canUse: true, reason: null } }]);
    await render();
    expect(container.querySelector('[role="menuitem"]')).toBeNull();
    const detail = await openDetailOptions();
    await click("检查更新", detail);
    expect(clients.account.getSession).toHaveBeenCalledTimes(2);
    expect(clients.plugins.catalog).toHaveBeenCalledTimes(2);
    expect(clients.plugins.list).toHaveBeenCalled();
    expect(clients.plugins.update).not.toHaveBeenCalled();
    expect(records[0].version).toBe("0.5.17");
    expect(detail.querySelector("[role=menu]")).toBeNull();
    expect(document.querySelector<HTMLElement>(".plugin-marketplace-floating-toast")?.textContent).toContain("发现新版本 v0.5.18");
    expect(detail.querySelector(".plugin-marketplace-floating-toast")).toBeNull();
    await openDetailOptions();
    expect(button("检查更新", detail).querySelector(".plugin-marketplace-menu-version")?.textContent).toBe("当前版本：0.5.17");
    expect(button("更新至 v0.5.18", detail)).toBeTruthy();
  });

  it("reports a failed manual update check instead of treating it as no update", async () => {
    records = [{ ...pending, state: "active" }];
    await render();
    clients.plugins.catalog.mockRejectedValueOnce(new Error("catalog offline"));
    const detail = await openDetailOptions();
    await click("检查更新", detail);
    expect(document.querySelector<HTMLElement>(".plugin-marketplace-floating-toast .banner-danger")?.textContent).toContain("文献综述");
    expect(detail.querySelector(".banner-danger")).toBeNull();
    expect(clients.plugins.update).not.toHaveBeenCalled();
  });

  it("closes the menu and briefly confirms when the installed version is current", async () => {
    records = [{ ...pending, state: "active" }];
    await render();
    const detail = await openDetailOptions();
    await click("检查更新", detail);
    expect(detail.querySelector("[role=menu]")).toBeNull();
    expect(document.querySelector<HTMLElement>(".plugin-marketplace-floating-toast")?.textContent).toContain("已是最新版本");
    expect(detail.querySelector(".plugin-marketplace-floating-toast")).toBeNull();
    expect(detail.querySelector(".banner-danger")).toBeNull();
    expect(clients.plugins.update).not.toHaveBeenCalled();
  });

  it.each(["missing", "ineligible"] as const)("does not call a %s catalog release the latest version", async (availability) => {
    records = [{ ...pending, version: "0.5.17", manifest: { ...pending.manifest, version: "0.5.17" }, state: "active" }];
    await render();
    clients.plugins.catalog.mockResolvedValueOnce(availability === "missing" ? [] : [{
      manifest: pending.manifest,
      eligibility: { visible: true, canInstall: false, canUse: false, reason: "entitlement_required" }
    }]);
    const detail = await openDetailOptions();
    await click("检查更新", detail);
    expect(document.querySelector<HTMLElement>(".plugin-marketplace-floating-toast .banner-danger")?.textContent).toContain("暂时无法确认是否为最新版本");
    expect(detail.querySelector(".banner-danger")).toBeNull();
    await openDetailOptions();
    expect(Array.from(detail.querySelectorAll("[role=menuitem]")).some((item) => item.textContent?.includes("更新至"))).toBe(false);
    expect(clients.plugins.update).not.toHaveBeenCalled();
  });

  it("only updates after a click and displays the queued update until running tasks finish", async () => {
    vi.useFakeTimers();
    try {
      records = [{ ...pending, version: "0.5.17", state: "active", activeCallCount: 0 }];
      let finish!: (plugin: typeof pending) => void;
      clients.plugins.update.mockImplementationOnce(() => {
        records = [{ ...records[0], update: { status: "waiting", version: "0.5.18" } }];
        return new Promise(resolve => { finish = resolve; });
      });
      await render();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(clients.plugins.update).not.toHaveBeenCalled();
      expect(clients.plugins.install).not.toHaveBeenCalled();
      const detail = await openDetailOptions();
      await click("更新至 v0.5.18", detail);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(container.textContent).toContain("等待更新");
      expect(container.querySelector('[role="status"][aria-label="等待任务完成后更新"]')).not.toBeNull();
      const busyDetail = await openDetails();
      expect(button("文献综述更多操作", busyDetail).disabled).toBe(true);
      await act(async () => {
        records = [{ ...records[0], activeCallCount: 0, update: { status: "installing", version: "0.5.18" } }];
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(container.textContent).toContain("更新中");
      await act(async () => {
        records = [{ ...records[0], version: "0.5.18", update: undefined }];
        finish(records[0]);
      });
      expect(clients.plugins.update).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain("等待任务完成后更新");
      expect(container.querySelector('[aria-label="更新文献综述"]')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each(["active", "disabled"] as const)("handles new update permissions and preserves the previous %s state", async (state) => {
    records = [{ ...pending, version: "0.5.17", state }];
    clients.plugins.update.mockImplementationOnce(async () => { records = [pending]; return pending; });
    await render();
    const detail = await openDetailOptions();
    await click("更新至 v0.5.18", detail);
    expect(clients.plugins.approvePermissions).toHaveBeenCalledExactlyOnceWith(pending.id, pending.manifest.permissions);
    expect(clients.plugins.enable).toHaveBeenCalledTimes(state === "active" ? 1 : 0);
  });

  it("blocks duplicate updates and refreshes the old version after a failed download", async () => {
    records = [{ ...pending, version: "0.5.17", state: "active" }];
    let rejectUpdate!: (error: Error) => void;
    clients.plugins.update.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectUpdate = reject; }));
    await render();
    const initialDialog = await openDetailOptions();
    const updateOption = button("更新至 v0.5.18", initialDialog);
    await act(async () => { updateOption.click(); updateOption.click(); });
    expect(clients.plugins.update).toHaveBeenCalledTimes(1);
    const dialog = await openDetails();
    expect(button("文献综述更多操作", dialog).disabled).toBe(true);
    expect(button("刷新").disabled).toBe(true);
    await act(async () => rejectUpdate(new Error("download failed")));
    expect(dialog.querySelector(".banner-danger")?.textContent).toContain("文献综述更新失败，请重试");
    expect(button("文献综述更多操作", dialog).disabled).toBe(false);
    await openDetailOptions();
    expect(button("检查更新", dialog).querySelector(".plugin-marketplace-menu-version")?.textContent).toBe("当前版本：0.5.17");
    await click("更新至 v0.5.18", dialog);
    expect(records[0].version).toBe("0.5.18");
    expect(document.querySelector("[role=alert]")).toBeNull();
  });

  it("finishes installation from Host state while the enable response remains pending", async () => {
    vi.useFakeTimers();
    let rejectResponse!: (error: Error) => void;
    try {
      clients.plugins.enable.mockImplementationOnce(() => {
        records = [{ ...records[0], state: "enabling" }];
        return new Promise((_resolve, reject) => { rejectResponse = reject; });
      });
      await render();
      await click("安装文献综述");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(addToChatButton()).toBeNull();
      expect(button("刷新").disabled).toBe(true);
      records = [{ ...records[0], state: "active" }];
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(addToChatButton()).not.toBeNull();
      expect(button("刷新").disabled).toBe(false);
      // A lost response must not overwrite the successful polled result later.
      await act(async () => rejectResponse(new Error("connection closed")));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(addToChatButton()).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("shows a failed Host activation even when the enable response is lost", async () => {
    vi.useFakeTimers();
    try {
      clients.plugins.enable.mockImplementationOnce(() => new Promise(() => {}));
      await render();
      await click("安装文献综述");
      records = [{ ...records[0], state: "failed", lastError: "renderer preparation failed" }];
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(button("刷新").disabled).toBe(false);
      expect(container.querySelector(".banner-danger")?.textContent).toContain("文献综述安装失败，请重试");
      expect(addToChatButton()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("continues polling a Host activation after the marketplace is reopened", async () => {
    vi.useFakeTimers();
    try {
      records = [{ ...pending, state: "enabling" }];
      await render();
      records = [{ ...pending, state: "active" }];
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(addToChatButton()).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("refreshes immediately when another lifecycle operation publishes a plugin change", async () => {
    records = [{ ...pending, state: "enabling" }];
    await render();
    records = [{ ...records[0], state: "active" }];
    await act(async () => window.dispatchEvent(new Event("memmy:plugin-change")));
    expect(addToChatButton()).not.toBeNull();
    expect(container.textContent).not.toContain("正在处理");
  });

  it("shows installed plugins when the remote catalog is empty", async () => {
    records = [{ ...pending, state: "active" }, legal];
    clients.plugins.catalog.mockResolvedValueOnce([]);
    await render();
    expect(container.textContent).toContain("已安装 (2)");
    expect(container.querySelector('article[aria-label="文献综述"]')).not.toBeNull();
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).not.toBeNull();
    expect(addToChatButton()).not.toBeNull();
  });

  it("counts and filters only active plugins as installed", async () => {
    records = [{ ...pending, state: "failed" }, legal];
    await render();
    expect(container.textContent).toContain("已安装 (1)");
    await click("已安装 (1)");
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).not.toBeNull();
    expect(container.querySelector('article[aria-label="文献综述"]')).toBeNull();
  });

  it("refreshes installed eligibility after account revocation even when the catalog fails", async () => {
    records = [legal];
    let finishSession!: () => void;
    clients.account.getSession.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      finishSession = () => {
        records = [{ ...legal, eligibility: {
          visible: false, canInstall: false, canUse: false, reason: "entitlement_required"
        } }];
        resolve(undefined);
      };
    }));
    clients.plugins.catalog.mockRejectedValueOnce(new Error("catalog unavailable"));
    await render();
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).not.toBeNull();
    await act(async () => finishSession());
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).toBeNull();
    expect(container.textContent).toContain("已安装 (0)");
    await click("已安装 (0)");
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).toBeNull();
    expect(records).toHaveLength(1);
    expect(clients.plugins.uninstall).not.toHaveBeenCalled();
  });

  it("does not reintroduce hidden plugins when catalog and installed eligibility disagree", () => {
    const denied = { visible: false, canInstall: false, canUse: false, reason: "entitlement_required" as const };
    const allowed = { visible: true, canInstall: true, canUse: true, reason: null };
    expect(marketplacePlugins([{ manifest: legal.manifest, eligibility: denied }], [legal])).toEqual([]);
    expect(marketplacePlugins([{ manifest: legal.manifest, eligibility: allowed }], [{ ...legal, eligibility: denied }])).toEqual([]);
  });

  it("ignores an older installation read that finishes after refreshed eligibility", async () => {
    let finishOldRead!: (plugins: typeof records) => void;
    clients.plugins.list.mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }));
    records = [{ ...legal, eligibility: {
      visible: false, canInstall: false, canUse: false, reason: "entitlement_required"
    } }];
    await render();
    expect(clients.plugins.list).toHaveBeenCalledTimes(2);
    await act(async () => finishOldRead([legal]));
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).toBeNull();
    expect(container.textContent).toContain("已安装 (0)");
  });

  it("loads local plugins while account refresh and remote catalog are unavailable", async () => {
    records = [legal];
    clients.account.getSession.mockImplementationOnce(() => new Promise<undefined>(() => undefined));
    await render();
    expect(container.textContent).toContain("已安装 (1)");
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).not.toBeNull();
    expect(container.textContent).not.toContain("正在加载插件");
    clients.plugins.catalog.mockRejectedValueOnce(new Error("catalog unavailable"));
    await click("刷新");
    expect(container.textContent).toContain("远程插件目录暂不可用");
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).not.toBeNull();
  });

  it("makes the catalog usable while the model configuration request is still pending", async () => {
    let resolveModel!: (value: Awaited<ReturnType<typeof clients.config.getModelConfig>>) => void;
    clients.config.getModelConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveModel = resolve; }));
    await render();
    expect(clients.plugins.list).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("正在加载插件");
    expect(button("安装文献综述").disabled).toBe(false);
    await act(async () => resolveModel({ catalog: { effectiveCandidates: { account: [] } } }));
    expect(button("安装文献综述").disabled).toBe(false);
  });

  it.each(["list", "details"])("installs and activates an official plugin with one click from %s", async (source) => {
    const hostPermissions: PluginPermission[] = [{ type: "network", hosts: ["arxiv.org", "api.crossref.org"] }];
    const hostPlugin = { ...pending, manifest: { ...pending.manifest, permissions: hostPermissions } };
    clients.plugins.install.mockImplementationOnce(async () => { records = [hostPlugin]; return hostPlugin; });
    await render();
    if (source === "details") await click("查看文献综述详情");
    await click("安装文献综述", source === "details" ? document.querySelector("[role=dialog]")! : container);
    expect(clients.plugins.install).toHaveBeenCalledExactlyOnceWith("literature-review", "0.5.18");
    expect(container.querySelector(".confirm-dialog")).toBeNull();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(clients.plugins.approvePermissions).toHaveBeenCalledExactlyOnceWith("literature-review", hostPermissions);
    expect(clients.plugins.enable).toHaveBeenCalledExactlyOnceWith("literature-review");
    expect(clients.plugins.install.mock.invocationCallOrder[0]).toBeLessThan(clients.plugins.approvePermissions.mock.invocationCallOrder[0]);
    expect(clients.plugins.approvePermissions.mock.invocationCallOrder[0]).toBeLessThan(clients.plugins.enable.mock.invocationCallOrder[0]);
    expect(clients.plugins.enable.mock.invocationCallOrder[0]).toBeLessThan(clients.plugins.list.mock.invocationCallOrder.at(-1)!);
    expect(records[0].state).toBe("active");
    expect(addToChatButton()).not.toBeNull();
    expect(container.textContent).not.toContain("需授权");
  });

  it.each(["approvePermissions", "enable"] as const)("reads back partial state after %s fails and retries without reinstalling", async (stage) => {
    if (stage === "approvePermissions") {
      clients.plugins.approvePermissions.mockRejectedValueOnce(new Error("approval failed"));
    } else {
      clients.plugins.enable.mockImplementationOnce(async () => {
        records = [{ ...records[0], state: "failed", lastError: "activation failed" }];
        throw new Error("activation failed");
      });
    }
    await render();
    await click("安装文献综述");
    expect(records[0].state).toBe(stage === "approvePermissions" ? "pending_approval" : "failed");
    expect(addToChatButton()).toBeNull();
    expect(container.textContent).toContain("文献综述安装失败，请重试");
    expect(button("安装文献综述").disabled).toBe(false);
    if (stage === "approvePermissions") expect(clients.plugins.enable).not.toHaveBeenCalled();

    await click("安装文献综述");
    expect(clients.plugins.install).toHaveBeenCalledTimes(1);
    expect(clients.plugins.approvePermissions).toHaveBeenCalledTimes(2);
    expect(records[0].state).toBe("active");
    expect(addToChatButton()).not.toBeNull();
    expect(container.textContent).not.toContain("安装失败");
  });

  it("completes a historical pending installation without another install request", async () => {
    records = [pending];
    await render();
    await click("安装文献综述");
    expect(clients.plugins.install).not.toHaveBeenCalled();
    expect(clients.plugins.approvePermissions).toHaveBeenCalledExactlyOnceWith("literature-review", pending.manifest.permissions);
    expect(clients.plugins.enable).toHaveBeenCalledExactlyOnceWith("literature-review");
    expect(addToChatButton()).not.toBeNull();
  });

  it("holds one busy transaction through installation and activation", async () => {
    let finishInstall!: (plugin: typeof pending) => void;
    let finishEnable!: (plugin: typeof pending) => void;
    clients.plugins.install.mockImplementationOnce(() => new Promise((resolve) => { finishInstall = resolve; }));
    clients.plugins.enable.mockImplementationOnce(() => new Promise((resolve) => { finishEnable = resolve; }));
    await render();
    const installButton = button("安装文献综述");
    await act(async () => { installButton.click(); installButton.click(); });
    expect(clients.plugins.install).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[aria-label="安装文献综述"]')).toBeNull();
    expect(button("刷新").disabled).toBe(true);
    expect(clients.plugins.approvePermissions).not.toHaveBeenCalled();
    await act(async () => { records = [pending]; finishInstall(pending); });
    expect(clients.plugins.approvePermissions).toHaveBeenCalledTimes(1);
    expect(clients.plugins.enable).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[aria-label="正在处理文献综述"]')).not.toBeNull();
    expect(button("刷新").disabled).toBe(true);
    await act(async () => { records = [{ ...records[0], state: "active" }]; finishEnable(records[0]); });
    expect(addToChatButton()).not.toBeNull();
  });

  it("does not publish active state when final readback fails", async () => {
    await render();
    clients.plugins.list.mockRejectedValue(new Error("readback failed"));
    await click("安装文献综述");
    expect(clients.plugins.enable).toHaveBeenCalledTimes(1);
    expect(addToChatButton()).toBeNull();
    expect(container.textContent).toContain("插件列表加载失败");
    expect(button("安装文献综述").disabled).toBe(true);
    clients.plugins.list.mockImplementation(async () => [...records]);
    await click("刷新");
    expect(clients.plugins.install).toHaveBeenCalledTimes(1);
    expect(addToChatButton()).not.toBeNull();
  });

  it("does not turn an API failure into a forthcoming release and refresh recovers", async () => {
    clients.plugins.list.mockRejectedValue(new Error("offline"));
    await render();
    expect(container.textContent).toContain("插件列表加载失败");
    expect(button("安装文献综述").disabled).toBe(true);
    expect(container.querySelector('article[aria-label="文献综述"]')?.textContent).not.toContain("即将上线");
    // The server catalog remains visible when reading installation state fails.
    expect(container.textContent).not.toContain("即将上线");
    clients.plugins.list.mockImplementation(async () => [...records]);
    await click("刷新");
    expect(button("安装文献综述").disabled).toBe(false);
    expect(container.textContent).not.toContain("插件列表加载失败");
  });

  it("keeps uninstall available when model settings cannot be read", async () => {
    records = [{ ...pending, state: "active" }];
    clients.config.getModelConfig.mockRejectedValue(new Error("offline"));
    await render();
    expect(container.textContent).toContain("无法读取模型配置");
    expect(container.textContent).not.toContain("配置官方模型");
    const detail = await openDetailOptions();
    await click("卸载", detail);
    await click("卸载", document.querySelector("[role=dialog]")!);
    expect(clients.plugins.uninstall).toHaveBeenCalledWith("literature-review");
    expect(button("安装文献综述").disabled).toBe(false);
    expect(addToChatButton()).toBeNull();
  });

  it("keeps an entitled legal plugin visible after uninstall and allows reinstall", async () => {
    records = [legal];
    clients.plugins.catalog.mockResolvedValue([{
      manifest: legal.manifest,
      eligibility: { visible: true, canInstall: true, canUse: true, reason: null }
    }]);
    clients.plugins.install.mockImplementationOnce(async () => {
      records = [{ ...legal, state: "installed" }];
      return records[0];
    });
    await render();

    const legalCard = container.querySelector('article[aria-label="用工合规诊断"]')!;
    expect(legalCard).not.toBeNull();
    expect(legalCard.querySelector(".plugin-marketplace-icon--legal")).not.toBeNull();
    const detail = await openDetailOptions("用工合规诊断");
    await click("卸载", detail);
    await click("卸载", document.querySelector("[role=dialog]")!);

    expect(clients.plugins.uninstall).toHaveBeenCalledWith("legal-labor");
    expect(container.querySelector('article[aria-label="用工合规诊断"]')).not.toBeNull();
    expect(button("安装用工合规诊断").disabled).toBe(false);

    await click("安装用工合规诊断");
    expect(clients.plugins.install).toHaveBeenCalledWith("legal-labor", "0.1.0-test.1");
    expect(clients.plugins.enable).toHaveBeenCalledWith("legal-labor");
    expect(container.querySelector('article[aria-label="用工合规诊断"] [aria-label="将用工合规诊断加入对话"]')).not.toBeNull();
  });

  it("prepends the declared capability command to the current chat composer and opens the chat", async () => {
    records = [{
      ...pending, state: "active",
      manifest: {
        ...pending.manifest,
        commands: [{ command: "/review", name: "Review", description: "Create a review", capabilityId: "review" }]
      }
    }];
    context.state.agent = {
      currentChatId: "chat-1",
      newChatRequestId: 3,
      composerDraftsByScope: { "chat-1": "比较两篇论文" }
    };
    await render();
    await click("将文献综述加入对话");
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "agent/composerDraftUpdated",
      scopeKey: "chat-1",
      // A capability command takes arguments, so the draft is kept and never gets a sentence.
      value: "/review  比较两篇论文"
    });
    expect(context.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/main" });
  });

  it("starts the request with the plugin's own sentence when the composer is empty", async () => {
    records = [{
      ...pending, state: "active",
      manifest: {
        ...pending.manifest,
        commands: [{ command: "/review", name: "Review", description: "Create a review", capabilityId: "review", agentSkillId: "review" }]
      }
    }];
    context.state.agent = { currentChatId: "chat-empty", newChatRequestId: 0, composerDraftsByScope: {} };
    await render();
    await click("将文献综述加入对话");
    expect(context.dispatch).toHaveBeenCalledWith({
      type: "agent/composerDraftUpdated",
      scopeKey: "chat-empty",
      value: "/review  使用文献综述帮我完成："
    });
    expect(context.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/main" });
  });

  it.each([
    ["zh-CN", "将Office加入对话", "使用 Office 插件帮我制作办公文档。先根据我的需求确定文件格式，再生成、检查并交付文件。"],
    ["en-US", "Add Office to chat", "Use the Office plugin to help me create office documents. First determine the file format from my requirements, then generate, check, and deliver the files."]
  ] as const)("adds the localized Office prompt to the current chat in %s", async (language, label, draft) => {
    records = [{ ...pending, id: "office", state: "active", manifest: { ...pending.manifest, id: "office", name: "Office" } }];
    context.state.agent = { currentChatId: "chat-office", newChatRequestId: 3, composerDraftsByScope: {} };
    await render(language);
    await click(label);

    expect(context.dispatch).toHaveBeenCalledWith({
      type: "agent/composerDraftUpdated",
      scopeKey: "chat-office",
      value: draft
    });
    expect(context.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/main" });
  });

  it("shows per-plugin sign-in prompts instead of a catalog-wide wall when signed out", async () => {
    context.state.account.userId = null;
    await render();
    // No section-wide login wall: the catalog stays visible and gating is per plugin.
    expect(container.textContent).not.toContain("请先登录");
    expect(container.querySelector("article")).not.toBeNull();
    expect(button("安装文献综述")).toBeTruthy();
    await click("安装文献综述");
    expect(context.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/welcome" });
    expect(clients.plugins.install).not.toHaveBeenCalled();
  });

  it("shows a plugin list failure as a danger banner", async () => {
    clients.plugins.list.mockRejectedValue(new Error("offline"));
    await render();
    const banner = container.querySelector<HTMLElement>(".banner-danger")!;
    expect(banner.textContent).toContain("插件列表加载失败");
  });

  it("shows catalog and model reminders as warnings instead of errors", async () => {
    clients.plugins.catalog.mockRejectedValue(new Error("catalog unavailable"));
    clients.config.getModelConfig.mockRejectedValue(new Error("offline"));
    await render();
    const banners = Array.from(container.querySelectorAll<HTMLElement>(".banner"));
    expect(banners).toHaveLength(2);
    expect(banners.every((banner) => banner.className.includes("banner-warning"))).toBe(true);
    expect(container.querySelector(".banner-danger")).toBeNull();
    expect(container.textContent).toContain("远程插件目录暂不可用");
    expect(container.textContent).toContain("无法读取模型配置");
  });

  it("keeps the catalog reminder out of the plugin detail", async () => {
    records = [{ ...pending, state: "active" }];
    clients.plugins.catalog.mockRejectedValueOnce(new Error("catalog unavailable"));
    await render();
    await click("刷新");
    await click("查看文献综述详情");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.querySelector(".banner")).toBeNull();
    expect(dialog.textContent).not.toContain("远程插件目录暂不可用");
  });

  it("names a failed uninstall as an uninstall", async () => {
    records = [{ ...pending, state: "active" }];
    clients.plugins.uninstall.mockRejectedValueOnce(new Error("uninstall failed"));
    await render();
    const detail = await openDetailOptions();
    await click("卸载", detail);
    await click("卸载", document.querySelector("[role=dialog]")!);
    expect(container.querySelector<HTMLElement>(".banner-danger")?.textContent).toContain("文献综述卸载失败，请重试");
    expect(container.textContent).not.toContain("安装失败");
    expect(container.textContent).not.toContain("更新失败");
  });

  it("carries the declared icon from the manifest into the catalog model", () => {
    const manifest = {
      ...pending.manifest,
      commands: [
        { command: "/review", name: "Review", description: "Create a review", capabilityId: "review" },
        { command: "/digest", name: "Digest", description: "Digest papers", capabilityId: "review", icon: "book-open" }
      ]
    };
    const eligibility = { visible: true, canInstall: true, canUse: true, reason: null };
    const fromCatalog = marketplacePlugins([{ manifest, eligibility }], [], "zh-CN")[0]!;
    const record = InstalledPluginSchema.parse({ ...pending, manifest });
    const fromRecord = marketplacePlugins(null, [{ ...record, eligibility }], "zh-CN")[0]!;
    for (const plugin of [fromCatalog, fromRecord]) {
      // The first command that declares an icon wins, not the first command overall.
      expect(plugin.icon).toBe("book-open");
    }
    expect(marketplacePlugins([{ manifest: pending.manifest, eligibility }], [], "zh-CN")[0]!.icon).toBeUndefined();
  });
});
