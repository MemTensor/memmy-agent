import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendTranscriptObject, buildWebuiThreadResponse, webuiTranscriptPath } from "../../../src/entrypoints/frontend-bridge/transcript.js";
import { SessionManager } from "../../../src/core/session/manager.js";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";

const key = "websocket:interrupted-test";
const oldDataDir = process.env.MEMMY_AGENT_DATA_DIR;
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "interrupted-thread-"));
  process.env.MEMMY_AGENT_DATA_DIR = root;
});
afterEach(() => {
  if (oldDataDir === undefined) delete process.env.MEMMY_AGENT_DATA_DIR;
  else process.env.MEMMY_AGENT_DATA_DIR = oldDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});

function openTurn() {
  for (const event of [
    { event: "user", text: "Compare the pages" },
    { event: "reasoning_delta", text: "Checking the next page" },
    { event: "delta", text: "Partial answer" },
    { event: "message", kind: "progress", tool_events: [{ call_id: "pending", name: "read_file", phase: "start" }] },
    { event: "context_compaction", compaction_id: "c", status: "running" },
  ]) appendTranscriptObject(key, { ...event, chat_id: "interrupted-test", turn_id: "old-turn" });
}

it("marks an orphaned turn interrupted without changing its transcript or declaring completion", () => {
  openTurn();
  const before = fs.readFileSync(webuiTranscriptPath(key), "utf8");
  const thread = buildWebuiThreadResponse(key, { runningTurn: null });
  expect(thread).toMatchObject({ last_turn_id: "old-turn", last_turn_closed: false, last_turn_interrupted: true });
  expect(thread!.messages.some((m: any) => m.isStreaming || m.reasoningStreaming)).toBe(false);
  expect(thread!.messages.find((m: any) => m.kind === "context_compaction").compactionStatus).toBe("error");
  expect(thread!.messages.flatMap((m: any) => m.toolEvents ?? []).find((event: any) => event.call_id === "pending")).toMatchObject({ phase: "error" });
  expect(fs.readFileSync(webuiTranscriptPath(key), "utf8")).toBe(before);
});

it("keeps a live turn running, but removes streaming flags from older orphaned turns", () => {
  openTurn();
  expect(buildWebuiThreadResponse(key, { runningTurn: { turnId: "old-turn" } })).toMatchObject({ last_turn_interrupted: false });
  appendTranscriptObject(key, { event: "user", text: "Continue", turn_id: "new-turn" });
  appendTranscriptObject(key, { event: "delta", text: "Continuing", turn_id: "new-turn" });
  const thread = buildWebuiThreadResponse(key, { runningTurn: { turnId: "new-turn" } });
  expect(thread!.messages.filter((m: any) => m.isStreaming || m.reasoningStreaming).every((m: any) => m.turnId === "new-turn")).toBe(true);
  expect(thread!.messages.some((m: any) => m.isStreaming)).toBe(true);
});

it("does not interrupt a closed turn or a proactive-only transcript", () => {
  appendTranscriptObject(key, { event: "message", text: "Notification" });
  expect(buildWebuiThreadResponse(key, { runningTurn: null })).toMatchObject({ last_turn_interrupted: false });
  openTurn();
  appendTranscriptObject(key, { event: "turn_end", turn_id: "old-turn" });
  expect(buildWebuiThreadResponse(key, { runningTurn: null })).toMatchObject({ last_turn_closed: true, last_turn_interrupted: false });
});

it("uses the fresh gateway runtime when serving history after restart", async () => {
  openTurn();
  const sessions = new SessionManager(root);
  const session = sessions.getOrCreate(key);
  session.metadata.webui = true;
  session.metadata.webuiProjectId = null;
  session.metadata.webuiWorkspaceCwd = fs.realpathSync(root);
  sessions.save(session);
  const channel = new WebSocketChannel({}, new MessageBus(), { sessionManager: sessions });
  channel.apiTokens.set("test", Date.now() / 1000 + 60);
  const request = { headers: { authorization: "Bearer test" }, path: "/" };
  const read = () => JSON.parse(String(channel.handleWebuiThreadGet(request, key).body));
  expect(read()).toMatchObject({ last_turn_interrupted: true });
  await channel.sendRunStatus("interrupted-test", "running", { startedAt: Date.now() / 1000, turnId: "old-turn" });
  try { expect(read()).toMatchObject({ last_turn_interrupted: false }); }
  finally { await channel.sendRunStatus("interrupted-test", "idle", { turnId: "old-turn" }); }
});

it("keeps the latest delegation paused after a sibling result turn, but not after new user input", () => {
  openTurn();
  appendTranscriptObject(key, { event: "turn_end", turn_id: "old-turn" });
  const options = { runningTurn: null, subagentTasks: [
    { state: "interrupted", parentTurnId: "old-turn" },
    { state: "complete", parentTurnId: "old-turn", resultTurnId: "summary" },
  ] };
  expect(buildWebuiThreadResponse(key, options)).toMatchObject({
    last_turn_closed: true, last_turn_interrupted: true, delegation_interrupted: true,
  });
  appendTranscriptObject(key, { event: "turn_end", turn_id: "summary" });
  expect(buildWebuiThreadResponse(key, options)).toMatchObject({
    last_turn_id: "summary", last_turn_interrupted: true, delegation_interrupted: true,
  });
  appendTranscriptObject(key, { event: "user", text: "Different task", turn_id: "new" });
  appendTranscriptObject(key, { event: "turn_end", turn_id: "new" });
  expect(buildWebuiThreadResponse(key, options)).toMatchObject({ last_turn_interrupted: false });
});

it.each([false, true])("binds continuation to the paused parent and rejects stale or duplicate clicks (delegated: %s)", async delegated => {
  openTurn();
  const sessions = new SessionManager(path.join(root, "sessions"));
  const session = sessions.getOrCreate(key);
  session.metadata.webui = true;
  session.metadata.webuiProjectId = null;
  session.metadata.webuiWorkspaceCwd = fs.realpathSync(root);
  if (delegated) {
    session.metadata.subagentTasks = [{ state: "interrupted", parentTurnId: "old-turn" }];
    appendTranscriptObject(key, { event: "turn_end", turn_id: "old-turn" });
  }
  sessions.save(session);
  const bus = new MessageBus();
  const channel = new WebSocketChannel({}, bus, { sessionManager: sessions, workspacePath: root });
  const ws = { send: vi.fn(async (_payload: string) => {}) };
  const frame = {
    type: "message", webui: true, chat_id: "interrupted-test", content: "", queue_surface: "chat_composer",
    continue_turn_id: "old-turn", client_request_id: "11111111-1111-4111-8111-111111111111",
  };
  const send = (changes = {}) => channel.dispatchEnvelope(ws, "client", { ...frame, ...changes });
  await send({ continue_turn_id: "stale" });
  await send({ content: "new task" });
  expect(bus.inboundSize).toBe(0);
  await send();
  await send();
  await send({ client_request_id: "22222222-2222-4222-8222-222222222222" });
  expect(bus.inboundSize).toBe(1);
  const inbound = await bus.nextInbound();
  expect(inbound.content).toBe("继续");
  expect(inbound.metadata.webui_continuation_prompt).toContain(delegated ? "Compare the pages" : "先检查当前状态");
  if (delegated) expect(inbound.metadata.webui_continuation_prompt).toContain("resume_task_id");
  expect(ws.send.mock.calls.map(([data]) => JSON.parse(data).reason).filter(Boolean)).toEqual([
    "turn_not_continuable", "invalid_continuation", "turn_not_continuable",
  ]);
});

it.each([false, true])("keeps the recovery prompt model-only and shows one divider live and on replay (delegated: %s)", async delegated => {
  const { AgentLoop } = await import("../../../src/core/agent-runtime/loop.js");
  const { Config } = await import("../../../src/config/schema.js");
  const { LLMResponse } = await import("../../../src/providers/base.js");
  openTurn();
  const sessions = new SessionManager(path.join(root, "sessions"));
  const session = sessions.getOrCreate(key);
  session.metadata.webui = true;
  session.metadata.webuiProjectId = null;
  session.metadata.webuiWorkspaceCwd = fs.realpathSync(root);
  session.addMessage("user", "Compare the pages", { turn_id: "old-turn" });
  if (delegated) {
    session.metadata.subagentTasks = [{ state: "interrupted", parentTurnId: "old-turn" }];
    appendTranscriptObject(key, { event: "turn_end", turn_id: "old-turn" });
  }
  sessions.save(session);
  const bus = new MessageBus();
  const channel = new WebSocketChannel({}, bus, { sessionManager: sessions, workspacePath: root });
  const ws = { send: vi.fn(async (_payload: string) => {}) };
  const provider = { generation: { maxTokens: 256 }, getDefaultModel: () => "test-model",
    chat: vi.fn(async () => new LLMResponse({ content: "Done" })) };
  const loop = new AgentLoop({ workspace: root, sessionManager: sessions, bus, provider,
    config: new Config({ memmyMemory: { enabled: false } }), contextWindowTokens: 64000 });
  const frame = {
    type: "message", webui: true, chat_id: "interrupted-test", content: "", queue_surface: "chat_composer",
    continue_turn_id: "old-turn", client_request_id: "33333333-3333-4333-8333-333333333333",
  };
  await channel.dispatchEnvelope(ws, "client", frame);
  expect(bus.inboundSize).toBe(1);
  await loop.dispatchMessage(await bus.nextInbound());
  while (bus.outboundSize) await channel.send(await bus.nextOutbound());
  await channel.dispatchEnvelope(ws, "client", frame);
  expect(bus.inboundSize).toBe(0);
  const instruction = delegated ? "list_subagents" : "先检查当前状态";
  expect(JSON.stringify(provider.chat.mock.calls)).toContain(instruction);
  expect(JSON.stringify(provider.chat.mock.calls)).toContain("Compare the pages");
  const marker = "continuation:" + frame.client_request_id;
  const events = ws.send.mock.calls.map(([data]) => JSON.parse(data));
  expect(events.filter(item => item.compaction_id === marker)).toHaveLength(1);
  const history = buildWebuiThreadResponse(key, { runningTurn: null })!;
  expect(history.messages.filter((item: any) => item.compactionId === marker)).toHaveLength(1);
  expect(history.messages.filter((item: any) => item.role === "user")).toHaveLength(1);
  expect(JSON.stringify(history)).not.toContain(instruction);
  expect(history.last_turn_interrupted).toBe(false);
}, 30_000);

it("pauses four live children, rejects late reports and waits for a real Continue frame", async () => {
  const { AgentLoop } = await import("../../../src/core/agent-runtime/loop.js");
  const { AgentRunResult } = await import("../../../src/core/agent-runtime/runner.js");
  const { Config } = await import("../../../src/config/schema.js");
  const { LLMResponse, ToolCallRequest } = await import("../../../src/providers/base.js");
  const { InboundMessage } = await import("../../../src/core/runtime-messages/index.js");
  const sessions = new SessionManager(path.join(root, "sessions"));
  const session = sessions.getOrCreate(key);
  Object.assign(session.metadata, { webui: true, webuiProjectId: null, webuiWorkspaceCwd: fs.realpathSync(root) });
  sessions.save(session);
  const bus = new MessageBus();
  const chat = vi.fn(async () => new LLMResponse({ content: "explicitly resumed" }));
  chat.mockResolvedValueOnce(new LLMResponse({
    content: null, finishReason: "tool_calls",
    toolCalls: [1, 2, 3, 4].map(n => new ToolCallRequest({
      id: "call-" + n, name: "spawn", arguments: { task: "zebra-" + n },
    })),
  }));
  const provider = { generation: { maxTokens: 256 }, getDefaultModel: () => "test-model", chat };
  const loop = new AgentLoop({ workspace: root, sessionManager: sessions, bus, provider,
    config: new Config({ memmyMemory: { enabled: false } }), contextWindowTokens: 64000 });
  loop.initializeRuntimeTools = vi.fn(async () => {});
  loop.subagentPendingWaitMs = 5_000;
  const child = vi.spyOn(loop.subagents.runner, "run").mockImplementation(async spec => {
    if (!spec.abortSignal?.aborted) await new Promise<void>(resolve =>
      spec.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
    return new AgentRunResult({ finalContent: "late result", stopReason: "completed" });
  });
  const channel = new WebSocketChannel({}, bus, { sessionManager: sessions, workspacePath: root,
    stopCurrentTurn: (sessionKey, turnId) => loop.stopCurrentTurn(sessionKey, turnId) });
  const ws = { send: vi.fn(async (_payload: string) => {}) };
  const chatId = "interrupted-test";
  const frame = { type: "message", webui: true, chat_id: chatId, queue_surface: "chat_composer" };
  const flush = async () => { while (bus.outboundSize) await channel.send(await bus.nextOutbound()); };
  const run = loop.run();
  try {
    await channel.dispatchEnvelope(ws, "client", { ...frame, content: "Run four zebra tasks",
      client_request_id: "44444444-4444-4444-8444-444444444444" });
    await vi.waitFor(() => expect(child).toHaveBeenCalledTimes(4), { timeout: 5000 });
    await flush();
    const turnId = channel.activeTurnIdByChatId.get(chatId)!;
    expect(turnId).toBeTruthy();
    expect(loop.subagents.listTasks(key).every(record => record.parentTurnId === turnId)).toBe(true);
    const started = Date.now();
    await channel.dispatchEnvelope(ws, "client", { type: "stop", chat_id: chatId });
    expect(Date.now() - started).toBeLessThan(3000);
    await flush();
    expect(ws.send.mock.calls.map(([data]) => JSON.parse(data))).toContainEqual(expect.objectContaining({
      event: "stop_result", turn_id: turnId, stopped: 1, paused: true,
    }));
    const tasks = loop.subagents.listTasks(key);
    expect(tasks).toHaveLength(4);
    for (const task of tasks) {
      expect(task).toMatchObject({ state: "interrupted", pausedByTurnId: turnId, report: null });
      await bus.publishInbound(new InboundMessage({ channel: "system", senderId: "subagent",
        chatId: key, sessionKeyOverride: key, content: "late result",
        metadata: { injectedEvent: "subagentResult", subagentTaskId: task.taskId, subagentParentTurnId: turnId } }));
    }
    await vi.waitFor(() => expect(bus.inboundSize).toBe(0));
    await flush();
    expect(loop.isSessionBusy(key)).toBe(false);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(child).toHaveBeenCalledTimes(4);
    const history = buildWebuiThreadResponse(key, { runningTurn: null, subagentTasks: session.metadata.subagentTasks })!;
    expect(history).toMatchObject({ last_turn_interrupted: true, paused_by_user: true, delegation_interrupted: true });
    expect(JSON.stringify(history.messages)).not.toContain("late result");
    child.mockImplementation(async () => new AgentRunResult({ finalContent: "resumed report", stopReason: "completed" }));
    chat.mockResolvedValueOnce(new LLMResponse({
      content: null, finishReason: "tool_calls",
      toolCalls: tasks.map(({ taskId }, index) => new ToolCallRequest({
        id: "resume-" + index, name: "spawn", arguments: { resume_task_id: taskId },
      })),
    }));
    await channel.dispatchEnvelope(ws, "client", { ...frame, content: "", continue_turn_id: turnId,
      client_request_id: "55555555-5555-4555-8555-555555555555" });
    await vi.waitFor(() => expect(chat.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
    await vi.waitFor(() => expect(loop.isSessionBusy(key)).toBe(false));
    await flush();
    expect(JSON.stringify(chat.mock.calls[1])).toContain("resume_task_id");
    const resumed = loop.subagents.listTasks(key);
    expect(resumed.map(task => task.taskId)).toEqual(tasks.map(task => task.taskId));
    expect(resumed.every(record => !record.pausedByTurnId && record.state === "complete")).toBe(true);
    expect(child).toHaveBeenCalledTimes(8);
    expect(JSON.stringify(chat.mock.calls.slice(2))).toContain("resumed report");
  } finally {
    loop.stop();
    await loop.cancelActiveTasks(key);
    await run;
    await channel.sendRunStatus(chatId, "idle");
  }
}, 30_000);

it("pauses after the parent turn ended, even with a report already queued and no active GUI turn", async () => {
  const { AgentLoop } = await import("../../../src/core/agent-runtime/loop.js");
  const { AgentRunResult } = await import("../../../src/core/agent-runtime/runner.js");
  const { Config } = await import("../../../src/config/schema.js");
  openTurn();
  appendTranscriptObject(key, { event: "turn_end", turn_id: "old-turn" });
  const sessionDir = path.join(root, "sessions");
  const sessions = new SessionManager(sessionDir);
  const session = sessions.getOrCreate(key);
  Object.assign(session.metadata, { webui: true, webuiProjectId: null, webuiWorkspaceCwd: fs.realpathSync(root) });
  session.addMessage("user", "Compare the pages", { turn_id: "old-turn" });
  sessions.save(session);
  const provider = { generation: { maxTokens: 256 }, getDefaultModel: () => "test-model", chat: vi.fn() };
  const options = { workspace: root, provider, config: new Config({ memmyMemory: { enabled: false } }) };
  const loop = new AgentLoop({ ...options, sessionManager: sessions });
  const channel = new WebSocketChannel({}, loop.bus, { sessionManager: sessions, workspacePath: root,
    stopCurrentTurn: (sessionKey, turnId) => loop.stopCurrentTurn(sessionKey, turnId) });
  const ws = { send: vi.fn(async (_payload: string) => {}) };
  const parent = { sessionKey: key, parentTurnId: "old-turn", originChannel: "websocket", originChatId: "interrupted-test" };
  loop.subagents.runner.run = async () => new AgentRunResult({ finalContent: "done before pause", stopReason: "completed" });
  await loop.subagents.spawn({ task: "first", ...parent });
  await Promise.all(loop.subagents.runningTasks.values());
  const queued = loop.bus.inbound.getNowait()!;
  loop.subagents.runner.run = async spec => {
    if (!spec.abortSignal?.aborted) await new Promise<void>(resolve =>
      spec.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
    return new AgentRunResult({ finalContent: "late", stopReason: "completed" });
  };
  await loop.subagents.spawn({ task: "second", ...parent });
  await channel.dispatchEnvelope(ws, "client", { type: "stop", chat_id: "interrupted-test" });
  expect(ws.send.mock.calls.map(([data]) => JSON.parse(data))).toContainEqual(expect.objectContaining({
    event: "stop_result", turn_id: "old-turn", stopped: 1, paused: true,
  }));
  await loop.dispatchMessage(queued);
  const restarted = new AgentLoop({ ...options, sessionManager: new SessionManager(sessionDir) });
  await restarted.subagents.replayPendingResults(() => true);
  expect(restarted.bus.inboundSize).toBe(0);
  expect(restarted.subagents.pendingResults(key)).toEqual([]);
  expect(restarted.subagents.listTasks(key).map(record => record.state).sort()).toEqual(["complete", "interrupted"]);
  expect(provider.chat).not.toHaveBeenCalled();
  expect(buildWebuiThreadResponse(key, { runningTurn: null,
    subagentTasks: restarted.sessions.get(key)?.metadata.subagentTasks })).toMatchObject({
    last_turn_closed: true, paused_by_user: true, last_turn_interrupted: true, delegation_interrupted: true,
  });
});
