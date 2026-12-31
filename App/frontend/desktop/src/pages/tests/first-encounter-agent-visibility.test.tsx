// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { OnboardingScanAnimation } from "../onboarding-scan-animation.js";
import { relayAgentOptions, resolveReportRelayAgents, type RelayAgentOption } from "../first-encounter-relay-challenge.js";
import type { DiscoveredAgent } from "../first-encounter-protocol.js";

const cursor = { sourceId: "cursor", name: "Cursor", conversations: 2 };
const empty = { sourceId: "codex", name: "Codex", conversations: 0 };

function source(sourceId: string, messageCount: number): RelayAgentOption {
  return { sourceId, available: true, builtin: true, messageCount, status: "not_connected" };
}

describe("first encounter Agent visibility", () => {
  it.each([
    ["zh-CN", "正在等待扫描结果..."],
    ["en-US", "Waiting for scan results..."]
  ])("reuses the empty scan state after visible rows disappear (%s)", (language, waiting) => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (agents: DiscoveredAgent[]) => {
      act(() => root.render(
        <I18nProvider language={language}>
          <OnboardingScanAnimation
            sources={[]}
            agents={agents}
            progress={null}
            isScanning={false}
            isPreparingReport
            onComplete={vi.fn()}
          />
        </I18nProvider>
      ));
    };
    try {
      render([cursor, empty]);
      act(() => { vi.advanceTimersByTime(1500); });
      act(() => { vi.advanceTimersByTime(1500); });
      expect(container.textContent).toContain("Cursor");
      expect(container.textContent).not.toContain("Codex");
      render([empty]);
      expect(container.textContent).toContain(waiting);
      expect(container.textContent).not.toContain("Cursor");
      const allZeroText = container.textContent;
      render([]);
      expect(container.textContent).toBe(allZeroText);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("only offers available, supported sources with conversations in the follow-up chat", () => {
    const options = relayAgentOptions([
      source("codex", 0), source("cursor", 2), source("Cursor", 3),
      source("pi", 1), { ...source("openclaw", 1), available: false }
    ]);
    expect(options.map((agent) => agent.sourceId)).toEqual(["cursor"]);
  });

  it("preserves zero counts when falling back to the report while sources load", () => {
    const sources = [source("codex", 0)];
    expect(resolveReportRelayAgents(sources, [empty])).toEqual([]);
    expect(resolveReportRelayAgents(sources, [empty, cursor])).toEqual([
      expect.objectContaining({ sourceId: "cursor", messageCount: 2 })
    ]);
    expect(resolveReportRelayAgents([{ ...source("cursor", 2), available: false }], [cursor])).toEqual([]);
  });
});
