// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentSubagentBar } from "../agent-subagent-bar/agent-subagent-bar.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("shows running children and only resumes the selected interrupted child after a click", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onResume = vi.fn();
  const base = { parentTurnId: "turn", startedAt: "now", updatedAt: "now" };
  const tasks = [{ ...base, taskId: "a", label: "Analyze", state: "running" as const },
    { ...base, taskId: "b", label: "Test", state: "interrupted" as const }];
  try {
    act(() => root.render(<I18nProvider language="en-US"><AgentSubagentBar tasks={tasks} disabled={false} onResume={onResume} /></I18nProvider>));
    expect(container.textContent).toContain("Active subagents: 1");
    expect(container.textContent).toContain("Interrupted");
    expect(container.querySelector("details")?.open).toBe(true);
    expect(onResume).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(onResume).toHaveBeenCalledExactlyOnceWith(tasks[1]);
  } finally { act(() => root.unmount()); }
});
