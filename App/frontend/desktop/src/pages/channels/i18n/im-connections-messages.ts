import { useMemo } from "react";
import { formatMessage, type MessageValues } from "../../../i18n/messages.js";
import { useTranslation } from "../../../i18n/use-translation.js";

export const zhCNImConnectionsMessages = {
  title: "IM 助理",
  subtitle: "连接消息渠道，让 Agent 帮你处理消息与日常工作。",
  sectionChannels: "消息渠道",
  connectedCount: "已开通 {connected} / {total}",
  manageConnection: "管理",
  startConnection: "连接",
  viewProgress: "查看进度",
  viewDetails: "查看详情",
  cardConnected: "已开通",
  cardNotConnected: "未开通",
  cardConnecting: "开通中",
  cardExpired: "配置已失效",
  cardError: "开通失败",
  cardUnsupported: "暂未支持",
  cardAriaLabel: "{name}，{state}",
  cardStateManage: "已开通，管理配置",
  cardStateConnect: "未开通，填写配置",
  cardStateConnecting: "开通中，查看进度",
  cardStateExpired: "配置已失效，重新开通",
  cardStateError: "开通失败，查看原因",
  cardStateUnsupported: "暂未支持",
  modalTitleManage: "管理{name}",
  modalTitleConnect: "开通{name}",
  modalConnectedBody: "{name} 已在本机开通，Agent 引擎可使用该渠道配置。",
  modalWechatBody: "使用微信扫码连接 Memmy 消息渠道。连接后你可以通过微信控制 Memmy。",
  pendingQr: "等待 {name} 授权...",
  scanned: "我已完成扫码",
  qrAlt: "{name} 授权二维码",
  qrPending: "二维码加载中...",
  qrExpired: "二维码已失效",
  qrRefresh: "刷新二维码",
  modalDefaultBody: "填写 {name} 渠道配置并保存在本机。",
  modalFeishuBody: "填入飞书自建应用的 App ID 和 App Secret。",
  modalDingtalkBody: "填入钉钉自建应用的 Client ID 和 Client Secret。",
  modalTelegramBody: "填入 Telegram @BotFather 颁发的 Bot Token。",
  modalDiscordBody: "填入 Discord 自建机器人的 Bot Token。",
  modalImessageBody: "开通后，通过本机「信息」App 收发 iMessage（仅限本机 macOS）。",
  formRequired: "请填写完整的渠道配置。",
  tutorialFeishu: "如何创建飞书自建应用并获取 App ID / Secret？",
  tutorialDingtalk: "如何创建钉钉机器人并获取 Client ID / Secret？",
  tutorialTelegram: "如何创建 Telegram 机器人并获取 Bot Token？",
  tutorialDiscord: "如何创建 Discord 机器人并获取 Bot Token？",
  feishuPermissionIntro: "请先在飞书开放平台为应用开通以下权限，并【创建并发布版本】后才会生效：",
  feishuPermissionFooter: "仅开通不发布版本仍会报「权限不足」。",
  channelErrorTitle: "该渠道当前不可用",
  reconnect: "重新开通",
  close: "关闭",
  cancel: "取消",
  confirmConnect: "保存并开通",
  disconnect: "关闭渠道",
  loading: "正在加载消息渠道…",
  loadFailed: "无法加载消息渠道。",
  clientUnavailable: "消息渠道暂不可用，请稍后重试。",
  retry: "重试",
  empty: "暂无可开通的消息渠道",
  connecting: "正在保存…",
  disconnecting: "正在关闭…",
  connectFailed: "开通失败，请检查配置后重试。",
  disconnectFailed: "关闭失败，请稍后再试。",
  unsupportedBody: "该渠道依赖 macOS 本机能力，当前设备暂不支持开通。",
  channel: {
    feishu: { name: "飞书", description: "扫码连接飞书机器人" },
    dingtalk: { name: "钉钉", description: "扫码连接钉钉机器人" },
    wecom: { name: "企业微信", description: "扫码连接智能机器人" },
    wechat: { name: "微信", description: "扫码绑定个人微信" },
    telegram: { name: "Telegram", description: "填写 Telegram Bot Token" },
    discord: { name: "Discord", description: "填写 Discord Bot Token" },
    imessage: { name: "iMessage", description: "本机 iMessage 通道" }
  }
};

export const enUSImConnectionsMessages: typeof zhCNImConnectionsMessages = {
  title: "IM Assistant",
  subtitle: "Connect your channels and let your Agent help with messages and everyday work.",
  sectionChannels: "Message channels",
  connectedCount: "Enabled {connected} / {total}",
  manageConnection: "Manage",
  startConnection: "Connect",
  viewProgress: "View progress",
  viewDetails: "View details",
  cardConnected: "Enabled",
  cardNotConnected: "Not enabled",
  cardConnecting: "Enabling",
  cardExpired: "Configuration expired",
  cardError: "Failed",
  cardUnsupported: "Unavailable",
  cardAriaLabel: "{name}, {state}",
  cardStateManage: "enabled, manage configuration",
  cardStateConnect: "not enabled, fill in configuration",
  cardStateConnecting: "enabling, review progress",
  cardStateExpired: "configuration expired, enable again",
  cardStateError: "failed, review the reason",
  cardStateUnsupported: "unavailable on this device",
  modalTitleManage: "Manage {name}",
  modalTitleConnect: "Enable {name}",
  modalConnectedBody: "{name} is enabled on this device, so the Agent engine can use this channel configuration.",
  modalWechatBody: "Scan with WeChat to connect the Memmy message channel.",
  pendingQr: "Waiting for {name} authorization...",
  scanned: "I've scanned",
  qrAlt: "{name} authorization QR code",
  qrPending: "Loading QR code...",
  qrExpired: "QR code expired",
  qrRefresh: "Refresh QR code",
  modalDefaultBody: "Fill in the {name} channel configuration and save it on this device.",
  modalFeishuBody: "Enter the App ID and App Secret from your Feishu custom app.",
  modalDingtalkBody: "Enter the Client ID and Client Secret from your DingTalk custom app.",
  modalTelegramBody: "Enter the Bot Token issued by Telegram @BotFather.",
  modalDiscordBody: "Enter the Bot Token from your Discord bot.",
  modalImessageBody: "After enabling, iMessage is sent and received through the local Messages app (macOS only).",
  formRequired: "Please fill in every required channel field.",
  tutorialFeishu: "How to create a Feishu custom app and get your App ID / Secret",
  tutorialDingtalk: "How to create a DingTalk robot and get your Client ID / Secret",
  tutorialTelegram: "How to create a Telegram bot and get your Bot Token",
  tutorialDiscord: "How to create a Discord bot and get your Bot Token",
  feishuPermissionIntro: "Grant these scopes to your app in the Feishu console, then create and publish a version for them to take effect:",
  feishuPermissionFooter: "Granting without publishing a version still returns a permission error.",
  channelErrorTitle: "This channel is currently unavailable",
  reconnect: "Enable again",
  close: "Close",
  cancel: "Cancel",
  confirmConnect: "Save and enable",
  disconnect: "Disable channel",
  loading: "Loading message channels…",
  loadFailed: "Unable to load message channels.",
  clientUnavailable: "Message channels are unavailable. Please try again later.",
  retry: "Retry",
  empty: "No message channel is available",
  connecting: "Saving…",
  disconnecting: "Disabling…",
  connectFailed: "Enabling failed. Check the configuration and try again.",
  disconnectFailed: "Disabling failed. Please try again later.",
  unsupportedBody: "This channel relies on local macOS capabilities and cannot be enabled on this device.",
  channel: {
    feishu: { name: "Feishu", description: "Connect a Feishu bot by QR code" },
    dingtalk: { name: "DingTalk", description: "Connect a DingTalk bot by QR code" },
    wecom: { name: "WeCom", description: "Connect a smart bot by QR code" },
    wechat: { name: "WeChat", description: "Bind a personal WeChat account by QR code" },
    telegram: { name: "Telegram", description: "Enter the Telegram bot token" },
    discord: { name: "Discord", description: "Enter the Discord bot token" },
    imessage: { name: "iMessage", description: "Local iMessage channel" }
  }
};

type ImConnectionsCatalog = typeof zhCNImConnectionsMessages;
type ImChannelKey = keyof ImConnectionsCatalog["channel"];

const imChannelAliases: Record<string, ImChannelKey> = {
  weixin: "wechat"
};

/** Channel names shared with the IM connections page, in the active client language. */
export function localizedImChannelName(
  language: "zh-CN" | "en-US",
  channel: string,
  fallback = ""
): string {
  const catalog = (language === "en-US" ? enUSImConnectionsMessages : zhCNImConnectionsMessages).channel;
  const key = (imChannelAliases[channel] ?? channel) as ImChannelKey;
  if (Object.prototype.hasOwnProperty.call(catalog, key)) return catalog[key].name;
  const label = fallback.trim();
  return label || channel;
}

export type ImConnectionsMessageKey = {
  [Key in keyof ImConnectionsCatalog]: ImConnectionsCatalog[Key] extends string ? Key : never;
}[keyof ImConnectionsCatalog];
export type ImConnectionsTranslate = (key: ImConnectionsMessageKey, values?: MessageValues) => string;

export function useImConnectionsTranslation(): {
  t: ImConnectionsTranslate;
  channel: ImConnectionsCatalog["channel"];
  language: "zh-CN" | "en-US";
} {
  const { language } = useTranslation();
  return useMemo(() => {
    const catalog = language === "en-US" ? enUSImConnectionsMessages : zhCNImConnectionsMessages;
    return {
      language,
      channel: catalog.channel,
      t: (key: ImConnectionsMessageKey, values?: MessageValues) => formatMessage(catalog[key], values)
    };
  }, [language]);
}
