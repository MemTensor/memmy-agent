import { MessageCircle } from "lucide-react";
import feishuLogoUrl from "../../assets/channel-logos/feishu.svg";
import wecomLogoUrl from "../../assets/channel-logos/wecom.svg";
import dingtalkLogoUrl from "../../assets/channel-logos/dingtalk.svg";
import telegramLogoUrl from "../../assets/channel-logos/telegram.svg";
import wechatLogoUrl from "../../assets/channel-logos/wechat.svg";

export const CHANNELS = Object.freeze([
  { slug: "telegram", name: "Telegram", authKind: "oauth", isChannel: true },
  { slug: "discord", name: "Discord", authKind: "oauth", isChannel: true },
  { slug: "imessage", name: "iMessage", authKind: "none", isChannel: true },
  { slug: "wechat", name: "WeChat", authKind: "qrCode", isChannel: true },
  { slug: "feishu", name: "Feishu", authKind: "apiKey", isChannel: true },
  { slug: "wecom", name: "WeCom", authKind: "qrCode", isChannel: true },
  { slug: "dingtalk", name: "DingTalk", authKind: "qrCode", isChannel: true }
] as const);

export interface ChannelIconDefinition {
  Icon: typeof MessageCircle;
  className: string;
}

export const channelIconBySlug: Record<string, ChannelIconDefinition> = {
  imessage: { Icon: MessageCircle, className: "channel-integration-icon-imessage" }
};

export const channelLogoBySlug: Record<string, string> = {
  feishu: feishuLogoUrl,
  dingtalk: dingtalkLogoUrl,
  wecom: wecomLogoUrl,
  telegram: telegramLogoUrl,
  wechat: wechatLogoUrl
};
