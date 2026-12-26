// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentSubagentBar } from "../agent-subagent-bar/agent-subagent-bar.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import type { AgentSubagentTask } from "../../api/memmy-agent-client.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("shows running children and only resumes the selected interrupted child after a click", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onResume = vi.fn();
  const base = { parentTurnId: "turn", startedAt: "now", updatedAt: "now" };
  const tasks = [{ ...base, taskId: "a", label: "Analyze", state: "running" as const },
    { ...base, taskId: "b", label: "Test", state: "interrupted" as const }];
  try {
    act(() => root.render(<I18nProvider language="en-US"><AgentSubagentBar tasks={tasks} activeTurnId="turn" disabled={false} onResume={onResume} /></I18nProvider>));
    expect(container.textContent).toContain("Active subagents: 1");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>(".agent-subagent-bar__trigger")!.click());
    expect(container.textContent).toContain("Interrupted");
    expect(container.textContent).toContain("Subagents this turn");
    expect(container.querySelectorAll(".agent-subagent-bar__avatar")).toHaveLength(2);
    expect(container.querySelector(".agent-subagent-bar__copy strong")?.textContent).toBe("Default Agent");
    expect(onResume).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLButtonElement>(".agent-subagent-bar__resume")!.click());
    expect(onResume).toHaveBeenCalledExactlyOnceWith(tasks[1]);
  } finally { act(() => root.unmount()); }
});

it("keeps result handoff visible, hides after the result turn ends and does not revive old tasks", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const task: AgentSubagentTask = { taskId: "child", parentTurnId: "spawn-turn", label: "Analyze",
    state: "running", startedAt: "now", updatedAt: "now" };
  const render = (tasks: AgentSubagentTask[], activeTurnId: string | null) => act(() => root.render(
    <I18nProvider language="en-US"><AgentSubagentBar tasks={tasks} activeTurnId={activeTurnId} disabled={false} onResume={vi.fn()} /></I18nProvider>
  ));
  try {
    render([task], "spawn-turn");
    expect(container.textContent).toContain("Active subagents: 1");
    const completed = { ...task, state: "complete" as const, pendingResult: true };
    render([completed], null);
    expect(container.textContent).toContain("Returning subagent results");
    expect(container.textContent).not.toContain("Analyze");
    render([completed], "result-turn");
    expect(container.textContent).toContain("Main agent is summarizing results");
    const consumed = { ...completed, pendingResult: false, resultTurnId: "result-turn" };
    render([consumed], "result-turn");
    expect(container.textContent).toContain("Main agent is summarizing results");
    render([consumed], null);
    expect(container.querySelector(".agent-subagent-bar")).toBeNull();
    render([consumed], "unrelated-next-turn");
    expect(container.querySelector(".agent-subagent-bar")).toBeNull();
    render([consumed, { ...task, taskId: "other" }], "result-turn");
    expect(container.querySelector(".agent-subagent-bar__trigger")?.textContent).toBe("Active subagents: 1");
    act(() => container.querySelector<HTMLButtonElement>(".agent-subagent-bar__trigger")!.click());
    expect(container.querySelectorAll("li")).toHaveLength(1);
  } finally { act(() => root.unmount()); }
});

it("dismisses the popover with Escape or an outside click and keeps disabled resume inactive", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onResume = vi.fn();
  try {
    act(() => root.render(<I18nProvider language="zh-CN"><AgentSubagentBar
      tasks={[{ taskId: "a", parentTurnId: "turn", label: "zebra-A", state: "interrupted", startedAt: "now", updatedAt: "now" }]}
      activeTurnId={null} disabled onResume={onResume} /></I18nProvider>));
    const trigger = container.querySelector<HTMLButtonElement>(".agent-subagent-bar__trigger")!;
    act(() => trigger.click());
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("默认Agent");
    act(() => container.querySelector<HTMLButtonElement>(".agent-subagent-bar__resume")!.click());
    expect(onResume).not.toHaveBeenCalled();
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    act(() => trigger.click());
    act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  } finally { act(() => root.unmount()); container.remove(); }
});

it.each(["complete", "failed", "cancelled"] as const)("hides retained %s records without pending results", state => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<I18nProvider language="en-US"><AgentSubagentBar
      tasks={[{ taskId: "old", parentTurnId: null, label: "Old", state, startedAt: "now", updatedAt: "now" }]}
      activeTurnId="new-turn" disabled={false} onResume={vi.fn()} /></I18nProvider>));
    expect(container.textContent).toBe("");
  } finally { act(() => root.unmount()); }
});
