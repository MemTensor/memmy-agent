// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { AgentThreadMessages } from "../agent-thread-messages.js";
import type { AgentChatMessage } from "../../state/agent-chat-slice.js";
import { parseSubagentTasks, type AgentSubagentTask } from "../../api/memmy-agent-client.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps launches outside step folding, uses their labels and follows child state independently of the tool result", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const turnId = "turn";
  const events = [
    ...["before-a", "before-b"].map(call_id => ({ phase: "end", call_id, name: "exec", arguments: { command: `echo ${call_id}` }, result: "done" })),
    ...["a", "b"].map(call_id => ({ phase: "end", call_id, name: "spawn", arguments: { label: `zebra-${call_id}`, task: "Do the task" },
      result: `Subagent [zebra-${call_id}] started (id: child-${call_id}). I'll notify you when it completes.` })),
    ...["after-a", "after-b"].map(call_id => ({ phase: "end", call_id, name: "exec", arguments: { command: `echo ${call_id}` }, result: "done" })),
  ];
  const messages: AgentChatMessage[] = [
    { id: "user", role: "user", content: "Start two tasks", turnId },
    { id: "tools", role: "tool", kind: "trace", content: "", toolEvents: events, turnId, activitySegmentId: "activity", isStreaming: true },
    { id: "thought", role: "assistant", content: "", reasoning: "Waiting for results", turnId, activitySegmentId: "activity", reasoningStreaming: true },
  ];
  const tasks: AgentSubagentTask[] = ["a", "b"].map(id => ({ taskId: `child-${id}`, parentTurnId: turnId,
    label: `zebra-${id}`, state: "running", startedAt: "now", updatedAt: "now" }));
  const render = (children: AgentSubagentTask[]) => act(() => root.render(<I18nProvider language="zh-CN">
    <AgentThreadMessages chatScopeKey="subagents" messages={messages} isSending subagentTasks={children} />
  </I18nProvider>));
  const launchRows = () => Array.from(container.querySelectorAll<HTMLDetailsElement>("details.agent-activity-tool-details"))
    .filter(row => row.querySelector("summary")?.textContent?.includes("Launched"));
  try {
    render(tasks);
    const groups = Array.from(container.querySelectorAll<HTMLDetailsElement>("details.agent-activity-tool-group-details"));
    expect(groups).toHaveLength(2);
    expect(groups.map(group => group.querySelector("summary")?.textContent)).toEqual(["执行了 2 步", "执行了 2 步"]);
    expect(groups.every(group => !group.open)).toBe(true);
    const rows = launchRows();
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.querySelector("summary")?.textContent)).toEqual(["Launchedzebra-a", "Launchedzebra-b"]);
    for (const row of rows) {
      expect(row.parentElement?.closest("details.agent-activity-tool-group-details")).toBeNull();
      expect(row.querySelector(".agent-subagent-icon")).not.toBeNull();
      expect(row.getAttribute("aria-busy")).toBe("true");
      expect(row.open).toBe(false);
    }
    expect(groups[0]!.compareDocumentPosition(rows[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(rows[1]!.compareDocumentPosition(groups[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    act(() => rows[0]!.querySelector<HTMLElement>("summary")!.click());
    expect(rows[0]!.open).toBe(true);
    expect(rows[0]!.textContent).toContain("Do the task");
    expect(rows[1]!.open).toBe(false);
    render([{ ...tasks[0]!, state: "complete" }, tasks[1]!]);
    expect(launchRows()[0]!.getAttribute("aria-busy")).toBeNull();
    expect(launchRows()[0]!.querySelector("summary")?.textContent).toContain("已完成");
    expect(launchRows()[1]!.getAttribute("aria-busy")).toBe("true");
    render([{ ...tasks[0]!, state: "complete" }, { ...tasks[1]!, state: "interrupted" }]);
    expect(launchRows()[0]!.querySelector("summary")?.textContent).toContain("已完成");
    expect(launchRows()[1]!.querySelector("summary")?.textContent).toContain("已暂停");
    expect(launchRows()[1]!.getAttribute("aria-busy")).toBeNull();
    render([{ ...tasks[0]!, taskId: "different-child" }]);
    expect(launchRows().every(row => row.getAttribute("aria-busy") !== "true")).toBe(true);
    const renderPaused = (reason: "taskPaused" | "delegationInterrupted") => {
      const pausedTasks = parseSubagentTasks(tasks.map(task => ({
        ...task, state: "interrupted", pausedByTurnId: reason === "taskPaused" ? turnId : null,
      })));
      act(() => root.render(
        <I18nProvider language="zh-CN">
          <AgentThreadMessages chatScopeKey="subagents" messages={messages} isSending={false}
            pausedTurn={{ turnId, reason }} subagentTasks={pausedTasks ?? []} />
        </I18nProvider>
      ));
    };
    renderPaused("taskPaused");
    const header = container.querySelector(".agent-activity-cluster__toggle");
    expect(header?.textContent).toBe("已停止，保留活动");
    expect(header?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".agent-activity-cluster--running")).toBeNull();
    expect(container.querySelector(".agent-narration-block__label")?.textContent).toBe("思考一下");
    expect(launchRows()).toHaveLength(2);
    for (const row of launchRows()) {
      expect(row.getAttribute("aria-busy")).toBeNull();
      expect(row.querySelector(".agent-activity-timeline-item__detail")?.textContent).toMatch(/^zebra-[ab]$/);
      expect(row.querySelector('.agent-activity-timeline-item__status[role="status"]')?.textContent).toBe("已停止");
    }
    renderPaused("delegationInterrupted");
    expect(container.querySelector(".agent-activity-cluster__toggle")?.textContent).toBe("已暂停");
    expect(launchRows()[0]?.querySelector('[role="status"]')?.textContent).toBe("已暂停");
  } finally { act(() => root.unmount()); container.remove(); }
});
