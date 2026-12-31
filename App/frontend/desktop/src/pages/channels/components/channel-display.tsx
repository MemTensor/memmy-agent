import { useState } from "react";
import { MessageCircle } from "lucide-react";
import type { ResolvedLanguage } from "../../../i18n/messages.js";
import { composioLogoUrl, IntegrationLogoBadge } from "../../../integrations/integration-meta.js";
import { channelIconBySlug, channelLogoBySlug } from "../channel-catalog.js";
import { enUSImConnectionsMessages, zhCNImConnectionsMessages, localizedImChannelName } from "../i18n/im-connections-messages.js";
import "./channel-display.css";

export const AGENT_CHANNEL_DISPLAY_BY_SLUG = {
  dingtalk: { name: "DingTalk", logoSlug: "dingtalk" },
  discord: { name: "Discord", logoSlug: "discord" },
  feishu: { name: "\u98de\u4e66", logoSlug: "feishu" },
  imessage: { name: "iMessage", logoSlug: "imessage" },
  matrix: { name: "Matrix", logoSlug: "matrix" },
  mochat: { name: "Mochat", logoSlug: "mochat" },
  msteams: { name: "Microsoft Teams", logoSlug: "microsoft_teams" },
  qq: { name: "QQ", logoSlug: "qq" },
  signal: { name: "Signal", logoSlug: "signal" },
  slack: { name: "Slack", logoSlug: "slack" },
  telegram: { name: "Telegram", logoSlug: "telegram" },
  wecom: { name: "\u4f01\u4e1a\u5fae\u4fe1", logoSlug: "wecom" },
  weixin: { name: "\u5fae\u4fe1", logoSlug: "wechat" },
  whatsapp: { name: "WhatsApp", logoSlug: "whatsapp" }
} as const;

export function agentChannelDisplay(channel: string, language: ResolvedLanguage = "zh-CN"): {
  name: string;
  logoSlug: string;
} | null {
  const key = channel === "wechat" ? "weixin" : channel;
  if (!Object.prototype.hasOwnProperty.call(AGENT_CHANNEL_DISPLAY_BY_SLUG, key)) return null;
  const display = AGENT_CHANNEL_DISPLAY_BY_SLUG[key as keyof typeof AGENT_CHANNEL_DISPLAY_BY_SLUG];
  return { ...display, name: localizedImChannelName(language, key, display.name) };
}

/** Decorative compact channel icon used inside the Agent queue source slot. */
export function AgentQueueChannelIcon(props: { channel: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  const display = agentChannelDisplay(props.channel);
  if (!display || failed) {
    return <MessageCircle className={props.className} size={16} aria-hidden="true" />;
  }
  const iconDefinition = channelIconBySlug[display.logoSlug];
  if (iconDefinition) {
    const { Icon } = iconDefinition;
    return (
      <Icon
        className={[props.className, iconDefinition.className].filter(Boolean).join(" ")}
        size={16}
        aria-hidden="true"
      />
    );
  }
  const logoUrl = channelLogoBySlug[display.logoSlug] ?? composioLogoUrl(display.logoSlug);
  return (
    <img
      src={logoUrl}
      alt=""
      aria-hidden="true"
      className={props.className}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

const taskChannelByTitleSuffix = [
  { slug: "wecom", name: zhCNImConnectionsMessages.channel.wecom.name, suffixes: [zhCNImConnectionsMessages.channel.wecom.name, enUSImConnectionsMessages.channel.wecom.name] },
  { slug: "telegram", name: "Telegram", suffixes: ["Telegram"] },
  { slug: "wechat", name: "\u5fae\u4fe1", suffixes: ["\u5fae\u4fe1", "WeChat"] },
  { slug: "discord", name: "Discord", suffixes: ["Discord"] },
  { slug: "imessage", name: "iMessage", suffixes: ["iMessage"] },
  { slug: "feishu", name: "\u98de\u4e66", suffixes: ["\u98de\u4e66", "Feishu"] },
  { slug: "dingtalk", name: "\u9489\u9489", suffixes: ["\u9489\u9489", "DingTalk"] }
] as const;

export interface ImChannelTitleDisplay {
  title: string;
  slug: string;
  channelName: string;
}

/** Split desktop-supported IM channel suffixes from projected task titles. */
export function imChannelTitleDisplay(title: string, language: ResolvedLanguage = "zh-CN"): ImChannelTitleDisplay | null {
  for (const channel of taskChannelByTitleSuffix) {
    for (const suffixName of channel.suffixes) {
      const suffix = ` · ${suffixName}`;
      if (title.endsWith(suffix)) {
        return {
          title: title.slice(0, -suffix.length).trimEnd(),
          slug: channel.slug,
          channelName: localizedImChannelName(language, channel.slug, channel.name)
        };
      }
    }
  }
  return null;
}

/** Compact channel mark used beside IM task titles. */
export function ImChannelTitleIcon(props: { slug: string; name: string }) {
  return (
    <span className="im-channel-title-icon" aria-label={`${props.name} logo`}>
      <IntegrationLogoBadge slug={props.slug} name={props.name} surface="channel" sizeClassName="h-4 w-4" />
    </span>
  );
}
