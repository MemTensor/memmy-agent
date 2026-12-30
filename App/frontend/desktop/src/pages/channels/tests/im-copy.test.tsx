import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConnectChannelModal } from "../components/connect-channel-modal.js";
import { ImOfficePanel } from "../components/im-office-panel.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { enUSImConnectionsMessages, zhCNImConnectionsMessages, localizedImChannelName } from "../i18n/im-connections-messages.js";
import { formatMessage, messageCatalogs, type MessageKey, type ResolvedLanguage } from "../../../i18n/messages.js";
import { getIntegrationMeta } from "../../../integrations/integration-meta.js";
import { agentChannelDisplay, imChannelTitleDisplay } from "../components/channel-display.js";
import type { ChannelsClient } from "../api/channels-client.js";

const providers = ["wechat", "feishu", "dingtalk", "wecom", "telegram", "discord", "imessage"] as const;
const languages: ResolvedLanguage[] = ["zh-CN", "en-US"];
const client: ChannelsClient = {
  listDefinitions: vi.fn(), listConnections: vi.fn(), connect: vi.fn(), pollConnect: vi.fn(),
  disconnect: vi.fn(), reportConnectionEvent: vi.fn()
};

describe.each(languages)("IM copy in %s", language => {
  const catalog = language === "en-US" ? enUSImConnectionsMessages : zhCNImConnectionsMessages;
  it.each(providers)("renders %s's localized name, description and connected guidance", provider => {
    const channel = getIntegrationMeta(provider, "channel")!;
    const html = renderToStaticMarkup(<I18nProvider language={language}><ConnectChannelModal
      open channel={channel} client={client} onClose={vi.fn()} onChanged={vi.fn()}
      forcedPhase="connected" connection={{ id: "fixture", toolkit: provider, status: "connected" }}
    /></I18nProvider>);
    expect(html).toContain(catalog.channel[provider].name);
    expect(html).toContain(catalog.channel[provider].description);
    expect(html).toContain(formatMessage(messageCatalogs[language]["tools.channel.connected"], { name: catalog.channel[provider].name }));
    if (provider !== "wecom") expect(html).toContain(messageCatalogs[language][`tools.channel.${provider}ConnectedHint` as MessageKey]);
    else expect(html).toContain(language === "en-US" ? "Open the connected smart bot in WeCom" : "在企业微信中打开刚连接的智能机器人");
    if (language === "en-US") expect(html).not.toMatch(/\p{Script=Han}/u);
  });

  it("names Memmy in the WeChat setup instructions", () => {
    const html = renderToStaticMarkup(<I18nProvider language={language}><ConnectChannelModal
      open channel={getIntegrationMeta("wechat", "channel")!} client={client}
      onClose={vi.fn()} onChanged={vi.fn()} forcedPhase="idle"
    /></I18nProvider>);
    expect(html).toContain(language === "en-US" ? "Memmy checks the connection automatically." : "Memmy 会自动检测连接结果。");
  });

  it.each(["wechat", "feishu", "dingtalk", "wecom"] as const)("renders %s QR instructions and the manual check action", provider => {
    const channel = getIntegrationMeta(provider, "channel")!;
    const html = renderToStaticMarkup(<I18nProvider language={language}><ConnectChannelModal
      open channel={channel} client={client} onClose={vi.fn()} onChanged={vi.fn()}
      forcedPhase="pendingQr" forcedConnectResponse={{ status: "pendingQr", connectionId: "fixture", pollToken: "fixture", qrCodeDataUrl: "data:image/png;base64,fixture" }}
    /></I18nProvider>);
    expect(html).toContain(messageCatalogs[language]["tools.channel.scanned"]);
    expect(html).toContain(provider === "feishu" ? messageCatalogs[language]["tools.channel.feishuQrHint"] : formatMessage(messageCatalogs[language]["tools.channel.pendingQr"], { name: catalog.channel[provider].name }));
    expect(html).not.toMatch(/\{name\}/);
  });

  it("localizes IM task titles and queue labels without changing the stored title", () => {
    for (const provider of providers) {
      expect(agentChannelDisplay(provider, language)?.name).toBe(catalog.channel[provider].name);
      const title = `User task · ${zhCNImConnectionsMessages.channel[provider].name}`;
      expect(imChannelTitleDisplay(title, language)).toEqual({ title: "User task", slug: provider, channelName: catalog.channel[provider].name });
    }
    expect(localizedImChannelName(language, "weixin")).toBe(catalog.channel.wechat.name);
  });

  it("renders WeCom's platform-managed office permissions in the selected language", () => {
    const html = renderToStaticMarkup(<I18nProvider language={language}><ImOfficePanel
      provider="wecom" name={catalog.channel.wecom.name} connected checked busy={false}
      state={{ provider: "wecom", status: "ready", cliName: "wecom-cli", identity: "bot", capabilities: ["messages", "calendar", "documents"].map(id => ({ id, status: "unknown" })) }}
      onCheckedChange={vi.fn()} onStart={vi.fn()} onCancel={vi.fn()} onDisable={vi.fn()} onLater={vi.fn()}
    /></I18nProvider>);
    expect(html).toContain(language === "en-US" ? "Manage in WeCom" : "在企微中管理");
    expect(html).toContain(language === "en-US" ? "View authorization steps" : "查看授权步骤");
    if (language === "en-US") expect(html).not.toMatch(/\p{Script=Han}/u);
  });

  it.each(["state", "request"])("localizes the missing WeCom bot error from %s", source => {
    const error = "Connect a WeCom AI bot before enabling Office capabilities";
    const html = renderToStaticMarkup(<I18nProvider language={language}><ImOfficePanel
      provider="wecom" name={catalog.channel.wecom.name} connected checked busy={false}
      state={{ provider: "wecom", status: "error", cliName: "wecom-cli", lastError: source === "state" ? error : undefined }}
      error={source === "request" ? error : undefined}
      onCheckedChange={vi.fn()} onStart={vi.fn()} onCancel={vi.fn()} onDisable={vi.fn()} onLater={vi.fn()}
    /></I18nProvider>);
    const expected = language === "en-US" ? error : "请先连接企业微信智能机器人，再启用办公能力。";
    expect(html).toContain(`role="alert">${expected}</p>`);
    if (language === "zh-CN") expect(html).not.toContain(error);
  });

  it.each([
    ["officeUnavailable", "暂时无法准备办公能力，请稍后重试。", "Office setup is unavailable. Please try again later."],
    ["officeFailed", "办公能力准备失败，请重试。", "Office setup failed. Please try again."],
    ["Unexpected CLI failure", "Unexpected CLI failure", "Unexpected CLI failure"],
  ])("preserves request error priority and fallback for %s", (error, zh, en) => {
    const html = renderToStaticMarkup(<I18nProvider language={language}><ImOfficePanel
      provider="wecom" name={catalog.channel.wecom.name} connected checked busy={false}
      state={{ provider: "wecom", status: "error", cliName: "wecom-cli", lastError: "Connect a WeCom AI bot before enabling Office capabilities" }}
      error={error}
      onCheckedChange={vi.fn()} onStart={vi.fn()} onCancel={vi.fn()} onDisable={vi.fn()} onLater={vi.fn()}
    /></I18nProvider>);
    expect(html).toContain(`role="alert">${language === "en-US" ? en : zh}</p>`);
  });
});

it("keeps both IM catalogs complete with matching placeholders and English text", () => {
  function check(zh: Record<string, unknown>, en: Record<string, unknown>) {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    for (const [key, value] of Object.entries(zh)) {
      if (typeof value === "string") {
        expect(en[key]).toBeTypeOf("string");
        expect(String(en[key])).not.toMatch(/\p{Script=Han}/u);
        expect(value.match(/\{\w+\}/g) ?? []).toEqual(String(en[key]).match(/\{\w+\}/g) ?? []);
      } else check(value as Record<string, unknown>, en[key] as Record<string, unknown>);
    }
  }
  check(zhCNImConnectionsMessages, enUSImConnectionsMessages);
});
