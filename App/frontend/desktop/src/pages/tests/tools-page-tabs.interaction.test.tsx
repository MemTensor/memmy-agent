// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { initialToolsState } from "../../state/tools-slice.js";
import { ToolsPageView, type ToolsSection } from "../tools-page.js";
import type { PersonalTool, PersonalToolInput } from "@memmy/local-api-contracts";

vi.mock("../app-frame.js", () => ({ AppFrame: ({ children }: { children: ReactNode }) => <>{children}</> }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const loadMarketplace = vi.fn();
function MarketplaceFixture() {
  useEffect(() => { loadMarketplace(); }, []);
  return <input aria-label="Plugin filter fixture" defaultValue="" />;
}

beforeEach(() => {
  loadMarketplace.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
async function show(section: ToolsSection) {
  await act(async () => root.render(
    <I18nProvider language="zh-CN">
      <ToolsPageView tools={{ ...initialToolsState, status: "ready" }} section={section}
        searchBySection={{ connections: "github", channels: "telegram" }}
        filterBySection={{ connections: "all", channels: "all" }}
        marketplace={<MarketplaceFixture />}
        onSearchChange={() => {}} onOpenIntegration={() => {}}
        onModalClose={() => {}} onConnectionsChanged={() => {}} />
    </I18nProvider>
  ));
}

it("retains visited catalog nodes and keeps search criteria independent", async () => {
  await show("connections");
  const card = container.querySelector('[aria-label="GitHub · 应用工具"]');
  expect(card).not.toBeNull();
  expect(container.querySelector("#tools-panel-channels")).toBeNull();
  await show("channels");
  expect(container.querySelector<HTMLElement>("#tools-panel-connections")?.hidden).toBe(true);
  expect(container.querySelector('[aria-label="GitHub · 应用工具"]')).toBe(card);
  expect(container.querySelector<HTMLInputElement>('[aria-label="搜索聊天渠道"]')?.value).toBe("telegram");
  await show("connections");
  expect(container.querySelector('[aria-label="GitHub · 应用工具"]')).toBe(card);
  expect(container.querySelector<HTMLInputElement>('[aria-label="搜索应用工具"]')?.value).toBe("github");
  expect(container.querySelectorAll('[data-tour-anchor="product-tour-tools-content"]')).toHaveLength(1);
});

it("loads the marketplace only on its first visit and retains its filter on return", async () => {
  await show("connections");
  expect(loadMarketplace).not.toHaveBeenCalled();
  await show("plugins");
  const input = container.querySelector<HTMLInputElement>('[aria-label="Plugin filter fixture"]')!;
  input.value = "literature";
  await show("channels");
  expect(container.querySelector<HTMLElement>("#tools-panel-plugins")?.hidden).toBe(true);
  await show("plugins");
  expect(loadMarketplace).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[aria-label="Plugin filter fixture"]')).toBe(input);
  expect(input.value).toBe("literature");
});

it("opens only My tools as a subpage and keeps IM and plugin filters in the catalog", async () => {
  const changeConnectionFilter = vi.fn();
  const changePluginFilter = vi.fn();
  const renderSection = async (section: ToolsSection, filtered = false, hasItems = true) => act(async () => root.render(
    <I18nProvider language="zh-CN">
      <ToolsPageView tools={{ ...initialToolsState, status: "ready", connections: hasItems ? [
        { id: "discord-tool", toolkit: "discord", status: "ACTIVE", surface: "integration" },
        { id: "telegram", toolkit: "telegram", status: "connected", surface: "channel" }
      ] : [] }} section={section}
        filterBySection={{ connections: "all", channels: filtered ? "connected" : "all" }}
        pluginFilter={filtered ? "installed" : "all"} pluginInstalledCount={hasItems ? 2 : 0}
        marketplace={<MarketplaceFixture />}
        onPluginFilterChange={changePluginFilter} onConnectionFilterChange={changeConnectionFilter}
        onSearchChange={() => {}} onOpenIntegration={() => {}}
        onModalClose={() => {}} onConnectionsChanged={() => {}} />
    </I18nProvider>
  ));
  const filter = () => container.querySelector<HTMLButtonElement>(".tools-page-status-filter")!;
  await renderSection("connections", false, false);
  expect(Array.from(container.querySelectorAll('[role="tab"]')).map((tab) => tab.textContent)).toEqual(["应用工具", "IM 助理", "插件"]);
  expect(container.querySelector(".extension-catalog-toolbar, .my-tools, .personal-tools-add, .tools-page-status-filter")).toBeNull();
  expect(container.querySelector(".tools-page-navigation .extension-catalog-search")).not.toBeNull();
  expect(container.querySelector(".tools-page-navigation .extension-catalog-category")).toBeNull();
  expect(container.querySelector(".tools-page-navigation .tools-page-refresh")).toBeNull();
  const mine = container.querySelector<HTMLButtonElement>(".tools-page-navigation .tools-library-open")!;
  expect(mine.textContent).toBe("我的工具");
  await act(async () => mine.click());
  expect(changeConnectionFilter).toHaveBeenCalledWith("connected", "connections");

  for (const section of ["channels", "plugins"] as const) {
    await renderSection(section);
    expect(container.querySelector(".tools-library-open, .extension-catalog-category")).toBeNull();
    expect(filter().textContent).toBe(section === "channels" ? "已连接 (1)" : "已安装 (2)");
    await act(async () => filter().click());
    if (section === "channels") expect(changeConnectionFilter).toHaveBeenLastCalledWith("connected", "channels");
    else expect(changePluginFilter).toHaveBeenLastCalledWith("installed");

    await renderSection(section, true);
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(3);
    expect(container.querySelector(".tools-library-back, .personal-tools-add")).toBeNull();
    expect(filter().getAttribute("aria-pressed")).toBe("true");
    if (section === "channels") {
      expect(container.querySelectorAll("#tools-panel-channels article")).toHaveLength(1);
      expect(container.querySelector("#tools-panel-channels")?.textContent).toContain("Telegram");
    }

    await renderSection(section, true, false);
    expect(filter().disabled).toBe(false);
    await act(async () => filter().click());
    if (section === "channels") expect(changeConnectionFilter).toHaveBeenLastCalledWith("all", "channels");
    else expect(changePluginFilter).toHaveBeenLastCalledWith("all");
    await renderSection(section, false, false);
    expect(filter().disabled).toBe(true);
  }
});

it("saves personal tools above connected official tools and restores them on reentry", async () => {
  const onChange = vi.fn();
  let saved: PersonalTool[] = [];
  const personalTools = {
    list: vi.fn(async () => saved),
    save: vi.fn(async ({ credentials, ...input }: PersonalToolInput, id = crypto.randomUUID()) => {
      saved = [{ ...input, id }];
      return saved[0]!;
    }),
    remove: vi.fn(async () => { saved = []; return { ok: true as const }; })
  };
  const render = async (myTools: boolean, search = "") => act(async () => root.render(
    <I18nProvider language="zh-CN">
      <ToolsPageView tools={{ ...initialToolsState, status: "ready", connections: [
        { id: "official", toolkit: "github", status: "ACTIVE", surface: "integration" }
      ] }} personalTools={personalTools} section="connections" search={search} connectionFilter={myTools ? "connected" : "all"}
        onConnectionFilterChange={onChange} onSearchChange={() => {}}
        onOpenIntegration={() => {}} onModalClose={() => {}} onConnectionsChanged={() => {}} />
    </I18nProvider>
  ));
  const click = async (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
  const fill = async (selector: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await render(true);
  expect(container.querySelector('[role="tablist"]')).toBeNull();
  expect(container.querySelector(".tools-page-navigation .personal-tools-add")).not.toBeNull();
  expect(Array.from(container.querySelectorAll("h2"), h => h.textContent)).toEqual(["自定义工具", "官方工具"]);
  expect(container.querySelectorAll("article")).toHaveLength(1);
  expect(container.querySelectorAll("article button")).toHaveLength(1);
  expect(container.querySelector('article button[aria-label="管理GitHub应用工具"]')).not.toBeNull();
  expect(container.textContent).toContain("GitHub");

  await click(".personal-tools-add");
  expect(document.body.querySelector(":scope > .personal-tool-backdrop")).not.toBeNull();
  await fill(".personal-tool-form input[required]", "知识检索");
  await fill(".personal-tool-form input[type=url]", "file:///local");
  expect(document.querySelector<HTMLButtonElement>('.personal-tool-modal [type=submit]')?.disabled).toBe(true);
  await click('.personal-tool-types [value="mcp"]');
  expect(document.querySelector(".personal-tool-method")).toBeNull();
  expect(document.querySelector<HTMLInputElement>(".personal-tool-form input[type=url]")?.value).toBe("");
  await fill(".personal-tool-form input[type=url]", "https://example.com/mcp");
  await click(".personal-tool-auth button");
  await click('.personal-tool-auth [role=option][id$="-option-2"]');
  const submit = async () => act(async () => {
    document.querySelector("form.personal-tool-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await submit();
  expect(personalTools.save).not.toHaveBeenCalled();
  await fill(".personal-tool-credentials input[type=password]", "fixture-token");
  personalTools.save.mockRejectedValueOnce(new Error("offline"));
  await submit();
  expect(document.querySelector(".personal-tool-form [role=alert]")).not.toBeNull();
  expect(container.querySelector(".personal-tool-card")).toBeNull();
  await submit();
  expect(personalTools.save).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "mcp", auth: "bearer", credentials: { secret: "fixture-token" }
  }), undefined);
  expect(container.querySelector(".personal-tool-card")?.textContent).toContain("知识检索");
  expect(container.querySelector(".personal-tool-meta")?.textContent).toBe("MCP Server");
  expect(container.querySelector(".my-tools .lucide-pencil, .my-tools .lucide-ellipsis")).toBeNull();
  await render(true, "知识");
  expect(container.textContent).not.toContain("官方工具");
  await render(true, "github");
  expect(container.querySelector(".personal-tool-card")).toBeNull();
  await click(".tools-library-back");
  expect(onChange).toHaveBeenCalledWith("all", "connections");
  await render(false);
  expect(container.querySelector(".my-tools")).toBeNull();
  personalTools.list.mockClear();
  await render(true);
  expect(container.querySelector(".personal-tool-card")?.textContent).toContain("知识检索");
  expect(personalTools.list).toHaveBeenCalledOnce();
  await click(".personal-tool-card");
  expect(document.querySelector<HTMLInputElement>(".personal-tool-credentials input")?.value).toBe("");
  await fill(".personal-tool-form input[required]", "编辑后");
  await submit();
  expect(personalTools.save).toHaveBeenLastCalledWith(expect.objectContaining({ credentials: undefined }), saved[0]!.id);
  expect(container.querySelector(".personal-tool-card")?.textContent).toContain("编辑后");
  await click(".personal-tool-card");
  await click(".personal-tool-remove");
  await click(".personal-tool-confirm .button-danger");
  expect(personalTools.remove).toHaveBeenCalledOnce();
  expect(container.querySelector(".personal-tool-card")).toBeNull();
});
