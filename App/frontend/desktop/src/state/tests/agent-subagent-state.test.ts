import { expect, it } from "vitest";
import { agentReducer, initialAgentState } from "../agent-chat-slice.js";

it("keeps child state scoped to each parent and replaces it with the reconnect snapshot", () => {
  const task = { taskId: "child", parentTurnId: "turn", label: "Inspect", state: "running" as const,
    startedAt: "2026-12-15T08:00:00Z", updatedAt: "2026-12-15T08:00:00Z" };
  let state = agentReducer(initialAgentState, { type: "agent/wsEvent", event: {
    event: "subagent_state", chat_id: "a", subagent_tasks: [task],
  } });
  state = agentReducer(state, { type: "agent/wsEvent", event: {
    event: "subagent_state", chat_id: "b", subagent_tasks: [],
  } });
  expect(state.subagentTasksByChatId.a).toEqual([task]);
  expect(state.subagentTasksByChatId.b).toEqual([]);
  state = agentReducer(state, { type: "agent/wsEvent", event: {
    event: "subagent_state", chat_id: "a", subagent_tasks: [{ ...task, state: "complete", pendingResult: false, resultTurnId: "result-turn" }],
  } });
  expect(state.subagentTasksByChatId.a[0]).toMatchObject({ state: "complete", pendingResult: false, resultTurnId: "result-turn" });
  expect(agentReducer(state, { type: "agent/wsEvent", event: {
    event: "subagent_state", chat_id: "a", subagent_tasks: [{}] as any,
  } })).toBe(state);
});
