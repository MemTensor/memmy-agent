export const GUI_IM_CHANNELS = {
  dingtalk: "DingTalk",
  discord: "Discord",
  feishu: "飞书",
  imessage: "iMessage",
  matrix: "Matrix",
  mochat: "Mochat",
  msteams: "Microsoft Teams",
  qq: "QQ",
  signal: "Signal",
  slack: "Slack",
  telegram: "Telegram",
  wecom: "企业微信",
  weixin: "微信",
  whatsapp: "WhatsApp",
} as const;

export type GuiImChannel = keyof typeof GUI_IM_CHANNELS;

export function isGuiImChannel(value: string): value is GuiImChannel {
  return Object.prototype.hasOwnProperty.call(GUI_IM_CHANNELS, value);
}
