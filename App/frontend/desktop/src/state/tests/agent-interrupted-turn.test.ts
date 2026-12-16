import { expect, it } from "vitest";
import { agentReducer, initialAgentState, type AgentState } from "../agent-chat-slice.js";

const thread = {
  schemaVersion: 3, sessionKey: "websocket:chat-1", last_turn_id: "old-turn",
  last_turn_closed: false, last_turn_interrupted: true,
  messages: [{ role: "user" as const, content: "Compare pages", turnId: "old-turn" },
    { role: "assistant" as const, content: "Partial answer", turnId: "old-turn" }],
};
const ready = () => agentReducer(initialAgentState, { type: "agent/wsEvent", event: { event: "ready", chat_id: "chat-1" } });

it.each([true, false])("keeps restart history idle regardless of snapshot order (idle first: %s)", (idleFirst) => {
  let state = ready();
  const idle = () => { state = agentReducer(state, { type: "agent/wsEvent", event: { event: "run_status_snapshot", chat_id: "chat-1", status: "idle" } }); };
  if (idleFirst) idle();
  state = agentReducer(state, { type: "agent/historyLoading", sessionKey: thread.sessionKey, chatId: "chat-1", requestId: "load" });
  state = agentReducer(state, { type: "agent/historyLoaded", requestId: "load", thread });
  if (!idleFirst) idle();
  expect(state.isSending).toBe(false);
  expect(state.interruptedByChatId["chat-1"]).toBe(true);
  expect(state.lastTaskCompletion).toBeNull();
  state = agentReducer(state, { type: "agent/wsEvent", event: { event: "run_status", chat_id: "chat-1", status: "running", started_at: 100, turn_id: "new-turn" } });
  expect(state.interruptedByChatId["chat-1"]).toBeUndefined();
});

it("settles stale live flags during hydration without marking the task completed", () => {
  let state = ready();
  state = { ...state, activeTurnIdByChatId: { "chat-1": "old-turn" }, runStartedAtByChatId: { "chat-1": 1 },
    messages: [{ id: "partial", role: "assistant", content: "Partial answer", turnId: "old-turn", isStreaming: true }],
    currentHistoryHydrateRequestIdByChatId: { "chat-1": "hydrate" } };
  state = agentReducer(state, { type: "agent/historyHydrateLoaded", requestId: "hydrate", thread });
  expect(state.isSending).toBe(false);
  expect(state.messages.some(m => m.isStreaming || m.reasoningStreaming)).toBe(false);
  expect(state.interruptedByChatId["chat-1"]).toBe(true);
  expect(state.completedUnseenByChatId["chat-1"]).toBeUndefined();
});

it.each([true, false])("does not let old interrupted history stop a new send (optimistic: %s)", optimistic => {
  let state = ready();
  state = { ...state, activeTurnIdByChatId: { "chat-1": optimistic ? null : "new-turn" },
    optimisticSendingByChatId: { "chat-1": optimistic }, runStartedAtByChatId: { "chat-1": optimistic ? null : 100 },
    currentHistoryHydrateRequestIdByChatId: { "chat-1": "hydrate" } };
  state = agentReducer(state, { type: "agent/historyHydrateLoaded", requestId: "hydrate", thread });
  expect(state.interruptedByChatId["chat-1"]).toBeUndefined();
  expect(state.isSending).toBe(true);
});


it.each(["idle", "running"] as const)("shows interruption after reconnect even with a stale %s snapshot", status => {
  let state: AgentState = { ...ready(), recoveringGeneration: 2, messages: thread.messages.map((message, i) => ({ ...message, id: String(i) })) };
  state = agentReducer(state, { type: "agent/recoveryChatLoading", request: {
    requestId: "recover", generation: 2, chatId: "chat-1", chatSelectionEpoch: state.chatSelectionEpoch,
    runStatusVersionAtStart: state.runStatusVersionByChatId["chat-1"] ?? 0,
  } });
  state = agentReducer(state, { type: "agent/recoveryChatSnapshotLoaded", requestId: "recover", generation: 2,
    chatId: "chat-1", chatSelectionEpoch: state.chatSelectionEpoch, noticeId: "interrupted", completedAt: 100,
    runSnapshot: { status, startedAt: status === "running" ? 1 : null, turnId: "old-turn", connectionGeneration: 2 },
    thread: { ...thread, messages: [...thread.messages, { role: "tool", kind: "trace", content: "Read",
      turnId: "old-turn", toolEvents: [{ call_id: "pending", name: "read_file", phase: "start" }] }] },
  });
  expect(state.interruptedByChatId["chat-1"]).toBe(true);
  expect(state.messages.at(-1)?.toolEvents?.[0]).toMatchObject({ phase: "error", error: expect.stringContaining("unknown") });
  expect(state.isSending).toBe(false);
  expect(state.lastTaskCompletion).toBeNull();
});
