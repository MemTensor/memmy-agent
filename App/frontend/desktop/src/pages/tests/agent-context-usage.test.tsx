import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { enUSMessages, formatMessage, zhCNMessages, type MessageKey, type MessageValues } from "../../i18n/messages.js";
import {
  AgentContextUsageCard,
  contextUsageSlashCommand,
  formatTokenCount,
  parseAgentContextUsage
} from "../agent-context-usage.js";
import { AgentStatusPopover } from "../home-page.js";

const zh = (key: MessageKey, values?: MessageValues) => formatMessage(zhCNMessages[key], values);
const en = (key: MessageKey, values?: MessageValues) => formatMessage(enUSMessages[key], values);

// The exact reply `buildStatusContent` produces (memmy-agent tests/build-status.test.ts).
const STATUS = [
  "memmy v1.0.5",
  "Model: openai / gpt-5.5",
  "Last run tokens: 19124 in / 820 out (62% cached)",
  "Context: ~19k / 200k",
  "Conversation: 7 user turns",
  "Agent uptime: 11m 3s",
  "🔍 Web Search: duckduckgo",
  "   Usage tracking: not available for this provider"
].join("\n");

describe("agent context usage", () => {
  it("reads the agent's status reply", () => {
    const usage = parseAgentContextUsage(STATUS);

    expect(usage).toEqual({
      context: { usedTokens: 19_000, windowTokens: 200_000, percent: 9.5 },
      model: "gpt-5.5",
      lastRun: { inputTokens: 19124, outputTokens: 820, cachedPercent: 62 },
      userTurns: 7
    });
  });

  it("keeps the rest of the reply when the agent cannot estimate the context", () => {
    const usage = parseAgentContextUsage([
      "memmy v1.0.5",
      "Model: error (session model selection cannot be resolved)",
      "Last run tokens: unavailable",
      "Context: error (token estimation failed)",
      "Conversation: 1 user turn"
    ].join("\n"));

    expect(usage).toEqual({ context: null, model: null, lastRun: null, userTurns: 1 });
  });

  it("caps an over-full context at 100% and reads small counts without a unit", () => {
    expect(parseAgentContextUsage("Context: ~205k / 200k")?.context).toMatchObject({ usedTokens: 205_000, percent: 100 });
    expect(parseAgentContextUsage("Context: ~860 / 128k")?.context).toMatchObject({ usedTokens: 860, windowTokens: 128_000 });
    expect(parseAgentContextUsage("Context: ~0 / 0")?.context).toBeNull();
  });

  it("leaves replies it does not recognise to the raw text view", () => {
    expect(parseAgentContextUsage("")).toBeNull();
    expect(parseAgentContextUsage("Model: openai / gpt-5.5\nAgent uptime: 1m 0s")).toBeNull();
    expect(parseAgentContextUsage("上下文：19k / 200k")).toBeNull();
  });

  it("writes token counts compactly", () => {
    expect([860, 19_000, 68_400, 200_000, 1_050_000, 1_000_000].map(formatTokenCount))
      .toEqual(["860", "19k", "68k", "200k", "1.05M", "1M"]);
  });

  it("names the status entry after context usage and shows the share once it is known", () => {
    const status = { command: "/status", title: "Show status", description: "Display runtime status", icon: "activity", argHint: "" };

    expect(contextUsageSlashCommand(status, null, zh)).toMatchObject({ title: "上下文用量", description: "查看这段对话已经用了多少上下文。" });
    expect(contextUsageSlashCommand(status, parseAgentContextUsage(STATUS), zh)).toMatchObject({
      command: "/status", title: "上下文用量", description: "已用 10%，约 19k / 200k"
    });
    expect(contextUsageSlashCommand(status, parseAgentContextUsage("Context: ~1 / 200k"), en))
      .toMatchObject({ title: "Context usage", description: "<1% used, about 1 of 200k" });
  });

  it("shows the share as a bar with the model and last run below it", () => {
    const html = renderToString(<AgentContextUsageCard usage={parseAgentContextUsage(STATUS)!} raw={STATUS} t={zh} onClose={() => undefined} />);

    expect(html).toContain("上下文用量");
    expect(html).toContain("10%");
    expect(html).toContain("约 19k / 200k tokens");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="10"');
    expect(html).toContain("width:9.5%");
    expect(html).toContain("gpt-5.5");
    expect(html).toContain("输入 19k · 输出 820 · 62% 命中缓存");
    expect(html).toContain("7 轮");
    expect(html).not.toContain("快满了");
    expect(html).toContain("<summary");
  });

  it("warns when the context is nearly full", () => {
    const html = renderToString(<AgentContextUsageCard usage={parseAgentContextUsage("Context: ~180k / 200k")!} raw="" t={zh} onClose={() => undefined} />);

    expect(html).toContain("90%");
    expect(html).toContain("快满了");
    expect(html).toContain("var(--color-status-error)");
  });

  it("opens the card for a readable reply and the plain text for anything else", () => {
    const card = renderToString(<AgentStatusPopover state={{ open: true, loading: false, content: STATUS, error: null }} t={zh} onClose={() => undefined} />);
    const text = renderToString(<AgentStatusPopover state={{ open: true, loading: false, content: "memmy v1.0.5", error: null }} t={zh} onClose={() => undefined} />);
    const loading = renderToString(<AgentStatusPopover state={{ open: true, loading: true, content: "", error: null }} t={zh} onClose={() => undefined} />);

    expect(card).toContain('role="progressbar"');
    expect(text).not.toContain('role="progressbar"');
    expect(text).toContain("memmy v1.0.5");
    expect(loading).toContain("正在读取上下文用量…");
  });
});
