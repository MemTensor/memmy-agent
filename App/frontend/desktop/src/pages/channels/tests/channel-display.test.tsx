import { readFileSync } from "node:fs";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AGENT_CHANNEL_DISPLAY_BY_SLUG,
  AgentQueueChannelIcon,
  ImChannelTitleIcon,
  agentChannelDisplay,
  imChannelTitleDisplay
} from "../components/channel-display.js";

describe("IM channel display", () => {
  it("只拆分桌面端支持的 7 个 IM 渠道标题后缀", () => {
    expect([
      "安排发布 · Telegram",
      "安排发布 · 微信",
      "安排发布 · Discord",
      "安排发布 · iMessage",
      "安排发布 · 飞书",
      "安排发布 · DingTalk",
      "安排发布 · 企业微信"
    ].map((title) => imChannelTitleDisplay(title)?.slug)).toEqual([
      "telegram",
      "wechat",
      "discord",
      "imessage",
      "feishu",
      "dingtalk",
      "wecom"
    ]);
    expect(imChannelTitleDisplay("安排发布 · Slack")).toBeNull();
    expect(imChannelTitleDisplay("普通 GUI 任务")).toBeNull();
  });

  it("IM 标题图标复用渠道 logo，并使用紧凑尺寸", () => {
    const html = renderToString(<ImChannelTitleIcon slug="wechat" name="微信" />);

    expect(html).toContain("im-channel-title-icon");
    expect(html).toContain('aria-label="微信 logo"');
    expect(html).toContain("h-4 w-4");
    expect(html).toContain("integration-logo-image");
  });

  it.each([
    ["wecom", "企业微信"],
    ["telegram", "Telegram"]
  ])("uses a local SVG for %s in task titles and the queue", (slug, name) => {
    const title = renderToString(<ImChannelTitleIcon slug={slug} name={name} />);
    const queue = renderToString(<AgentQueueChannelIcon channel={slug} />);
    for (const html of [title, queue]) {
      expect(html).toMatch(new RegExp(slug + "[.]svg|data:image/svg[+]xml"));
      expect(html).not.toContain("logos.composio.dev");
    }
  });

  it("centers compact channel marks on the title independently of the text line height", () => {
    const css = readFileSync(new URL("../components/channel-display.css", import.meta.url), "utf8");
    const [iconBlock, conversationIconBlock] = css.split(".agent-conversation-title > .im-channel-title-icon {");
    expect(iconBlock).toContain("--im-channel-title-icon-size: 16px;");
    expect(iconBlock).toContain("width: var(--im-channel-title-icon-size);");
    expect(iconBlock).toContain("height: var(--im-channel-title-icon-size);");
    expect(iconBlock).toContain(":is(.integration-logo-slot, .channel-integration-icon, .generic-integration-icon)");
    expect(iconBlock).toContain("width: 100%;");
    expect(iconBlock).toContain("height: 100%;");
    expect(iconBlock).toContain("background: transparent;");
    expect(iconBlock).toMatch(/\.app-frame-task-row__title-row > \.im-channel-title-icon\s*\{\s*margin-top: 1px;/);
    expect(conversationIconBlock).not.toContain("margin-top:");
    expect(conversationIconBlock).toContain("--im-channel-title-icon-size: 1em;");
    expect(conversationIconBlock).toContain("align-self: center;");
    expect(conversationIconBlock).toContain("margin-right: 6px;");
    expect(css).toMatch(/@media \(min-resolution: 2dppx\)\s*\{\s*\.agent-conversation-title > \.im-channel-title-icon\s*\{\s*translate: 0 0\.5px;/);
    expect(iconBlock).toMatch(/\.channel-integration-icon-imessage svg\s*\{\s*width: 75%;\s*height: 75%;/);
  });

  it("为共享队列覆盖 14 个固定 IM 渠道及别名", () => {
    expect(Object.keys(AGENT_CHANNEL_DISPLAY_BY_SLUG)).toEqual([
      "dingtalk",
      "discord",
      "feishu",
      "imessage",
      "matrix",
      "mochat",
      "msteams",
      "qq",
      "signal",
      "slack",
      "telegram",
      "wecom",
      "weixin",
      "whatsapp"
    ]);
    expect(agentChannelDisplay("weixin")).toMatchObject({ logoSlug: "wechat" });
    expect(agentChannelDisplay("msteams")).toMatchObject({ logoSlug: "microsoft_teams" });
    expect(agentChannelDisplay("unknown")).toBeNull();
    expect(renderToString(<AgentQueueChannelIcon channel="weixin" />)).not.toContain("logos.composio.dev");
    expect(renderToString(<AgentQueueChannelIcon channel="msteams" />)).toContain("microsoft_teams");
    expect(renderToString(<AgentQueueChannelIcon channel="imessage" />)).toContain("channel-integration-icon-imessage");
    expect(renderToString(<AgentQueueChannelIcon channel="unknown" />)).toContain("lucide-message-circle");
  });
});
