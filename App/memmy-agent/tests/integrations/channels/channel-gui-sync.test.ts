import { billingScope, savedBillingTurn, type BillingTurn } from "../../../src/providers/billing-turn.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Config } from "../../../src/config/schema.js";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { AgentRunResult } from "../../../src/core/agent-runtime/runner.js";
import { InboundMessage } from "../../../src/core/runtime-messages/events.js";
import { MessageBus } from "../../../src/core/runtime-messages/queue.js";
import { SessionManager } from "../../../src/core/session/manager.js";
import { GUI_IM_CHANNELS, GuiSessionProjection, toGuiChatId } from "../../../src/entrypoints/frontend-bridge/gui-session-projection.js";
import { GatewayTranscriptMonitor, GuiTranscriptMirror } from "../../../src/entrypoints/frontend-bridge/gui-transcript-sync.js";
import { readTranscriptLines, replayTranscriptToUiMessages } from "../../../src/entrypoints/frontend-bridge/transcript.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";
import { LLMResponse } from "../../../src/providers/base.js";

const originalDataDir = process.env.MEMMY_AGENT_DATA_DIR;
const roots: string[] = [];

function expectedAnswer(content: string): string {
  if (content.includes("IM C")) return "answer C";
  if (content.includes("GUI B")) return "answer B";
  return "answer A";
}

async function nextOutboundBefore(bus: MessageBus, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      bus.nextOutbound(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out waiting for final outbound")),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function nextFinalOutbound(
  bus: MessageBus,
  websocket: WebSocketChannel,
  observed: Record<string, any>[] = [],
): Promise<{ channel: string; chatId: string; content: string }> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const message = await nextOutboundBefore(bus, deadline);
    observed.push(message);
    if (message.channel === "websocket") await websocket.send(message);
    if (
      message.content
      && !message.metadata?.agentProgress
      && !message.metadata?.streamDelta
      && !message.metadata?.streamEnd
    ) {
      return message;
    }
  }
  throw new Error("timed out waiting for final outbound");
}

afterEach(() => {
  if (originalDataDir == null) delete process.env.MEMMY_AGENT_DATA_DIR;
  else process.env.MEMMY_AGENT_DATA_DIR = originalDataDir;
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function subagentFixture(channel: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memmy-im-subagent-")));
  roots.push(root);
  process.env.MEMMY_AGENT_DATA_DIR = root;
  const sessions = new SessionManager(path.join(root, "sessions"));
  const loop = new AgentLoop({
    workspace: root, sessionManager: sessions,
    provider: { generation: { maxTokens: 256 }, getDefaultModel: () => "test-model" },
    config: new Config({ fileMemory: { enabled: false }, memmyMemory: { enabled: false } }),
  });
  const parent = sessions.getOrCreate(`${channel}:canonical-session`);
  Object.assign(parent.metadata, { webui: true, webuiProjectId: null, webuiWorkspaceCwd: root });
  sessions.save(parent);
  const spawn = (label: string, originChannel = channel) => loop.subagents.spawn({
    sessionKey: parent.key, originChannel, originChatId: "external-recipient",
    parentTurnId: "parent-turn", task: "private task", label,
  });
  return { root, sessions, loop, parent, spawn };
}

it.each([...Object.keys(GUI_IM_CHANNELS), "websocket", "cli"])("projects %s child updates onto the parent desktop chat", async channel => {
  const { loop, spawn, parent } = subagentFixture(channel);
  const chatId = toGuiChatId(parent.key);
  loop.subagents.runner.run = async () => new AgentRunResult({ finalContent: "private result", stopReason: "completed" });
  await spawn("child");
  await Promise.all(loop.subagents.runningTasks.values());
  const report = loop.subagents.pendingResults(parent.key)[0].report!;
  loop.subagents.acknowledgeResults(parent.key, [{ role: "user", content: report }], "parent-turn");
  const updates = [];
  while (loop.bus.outboundSize) {
    const msg = loop.bus.outbound.getNowait()!;
    if (!msg.metadata.subagentStateSync) continue;
    expect(msg).toMatchObject({ channel: "websocket", chatId, content: "" });
    expect(JSON.stringify(msg.metadata)).not.toContain("private");
    updates.push(msg.metadata.subagentTasks);
  }
  expect(updates).toMatchObject([
    [{ state: "running", label: "child" }],
    [{ state: "complete", pendingResult: true }],
    [{ state: "complete", pendingResult: false, resultTurnId: "parent-turn" }],
  ]);
  expect(loop.bus.inbound.getNowait()).toMatchObject({ sessionKey: parent.key, chatId: `${channel}:external-recipient` });
});

it.each(["internal", "cli"])("keeps updates local for a %s parent without a desktop chat", async channel => {
  const { loop, parent, sessions, spawn } = subagentFixture(channel);
  if (channel === "cli") delete parent.metadata.webui;
  loop.subagents.runner.run = async () => new AgentRunResult({ finalContent: "done", stopReason: "completed" });
  await spawn("private", "websocket");
  await Promise.all(loop.subagents.runningTasks.values());
  expect(sessions.readSessionFile(parent.key)?.metadata.subagentTasks).toMatchObject([
    { state: "complete", pendingResult: true },
  ]);
  while (loop.bus.outboundSize) expect(loop.bus.outbound.getNowait()?.metadata.subagentStateSync).toBeFalsy();
});

it("keeps the latest child snapshot when an IM turn saves after transcript cache invalidation", async () => {
  const { loop, sessions, root, parent, spawn } = subagentFixture("dingtalk");
  const chatId = toGuiChatId(parent.key);
  const ws = new WebSocketChannel({}, loop.bus, { sessionManager: sessions, workspacePath: root });
  const received: Record<string, any>[] = [];
  const client = { send: async (raw: string) => { received.push(JSON.parse(raw)); } };
  const attach = () => ws.dispatchEnvelope(client, "desktop", { type: "attach", chat_id: chatId });
  const flushUpdates = async () => {
    while (loop.bus.outboundSize) await ws.send(loop.bus.outbound.getNowait()!);
    return received.filter(event => event.event === "subagent_state").at(-1)?.subagent_tasks;
  };
  await attach();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  loop.subagents.runner.run = async () => {
    await gate;
    return new AgentRunResult({ finalContent: "done", stopReason: "completed" });
  };
  await spawn("zebra-A");
  await spawn("zebra-B", "websocket");
  expect(await flushUpdates()).toMatchObject([{ state: "running" }, { state: "running" }]);
  const monitor = new GatewayTranscriptMonitor({
    projection: new GuiSessionProjection(sessions), onRecord: () => {}, onRefresh: () => {},
  });
  new GuiTranscriptMirror(sessions, root).sessionUpdated(parent.key);
  await monitor.scan();
  finish();
  await Promise.all(loop.subagents.runningTasks.values());
  const reports = loop.subagents.pendingResults(parent.key).map(task => ({ role: "user", content: task.report }));
  loop.subagents.acknowledgeResults(parent.key, reports, "parent-turn");
  parent.addMessage("assistant", "both finished");
  sessions.save(parent);
  const expected = expect.arrayContaining(["zebra-A", "zebra-B"].map(label => expect.objectContaining({
    label, state: "complete", pendingResult: false, resultTurnId: "parent-turn",
  })));
  const disk = sessions.readSessionFile(parent.key)!;
  expect(disk.messages.at(-1).content).toBe("both finished");
  expect(disk.metadata.subagentTasks).toEqual(expected);
  expect(await flushUpdates()).toEqual(expected);
  received.length = 0;
  await attach();
  expect(received).toContainEqual({ event: "subagent_state", chat_id: chatId, subagent_tasks: expected });
});

describe.each([
  ["telegram", "chat-telegram"],
  ["feishu", "chat-feishu"],
  ["slack", "chat-slack"],
  ["weixin", "chat-weixin"],
])("%s canonical GUI synchronization", (channelName, chatId) => {
  it("keeps IM messages and Goal prompts in one canonical GUI history", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-channel-gui-sync-"));
    roots.push(root);
    process.env.MEMMY_AGENT_DATA_DIR = root;
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const canonicalWorkspace = fs.realpathSync(workspace);
    const sessions = new SessionManager(path.join(workspace, "sessions"));
    const bus = new MessageBus();
    const billingTurns: (BillingTurn | undefined)[] = [];
    const modelCalls: string[] = [];
    const streamedModelCalls: string[] = [];
    const provider = {
      generation: { maxTokens: 256 },
      getDefaultModel: () => "test-model",
      chatWithRetry: vi.fn(async (args: any) => {
        const input = JSON.stringify(args.messages);
        if (input.includes("You write short, neutral chat titles")) {
          return new LLMResponse({ content: "Sync task" });
        }
        billingTurns.push(billingScope.getStore()?.turn);
        modelCalls.push(input);
        return new LLMResponse({ content: expectedAnswer(input) });
      }),
      chatStreamWithRetry: vi.fn(async (args: any) => {
        const input = JSON.stringify(args.messages);
        billingTurns.push(billingScope.getStore()?.turn);
        streamedModelCalls.push(input);
        const answer = expectedAnswer(input);
        await args.onContentDelta(answer.slice(0, 4));
        await args.onContentDelta(answer.slice(4));
        return new LLMResponse({ content: answer });
      }),
    };
    const loop = new AgentLoop({
      bus,
      config: new Config({
        fileMemory: { enabled: false },
        memmyMemory: { enabled: false },
      }),
      provider,
      workspace: canonicalWorkspace,
      sessionDir: sessions.root,
      sessionManager: sessions,
      model: "test-model",
      unifiedSession: true,
    });
    loop.guiTranscriptMirror = new GuiTranscriptMirror(sessions, canonicalWorkspace);
    const websocket = new WebSocketChannel(
      { allowFrom: ["*"] },
      bus,
      { sessionManager: sessions, workspacePath: canonicalWorkspace },
    );
    const sent: Record<string, any>[] = [];
    const connection = {
      remoteAddress: ["127.0.0.1"],
      send: async (raw: string) => {
        sent.push(JSON.parse(raw));
      },
    };
    const canonicalSessionKey = `${channelName}:${chatId}`;
    const guiChatId = toGuiChatId(canonicalSessionKey);
    const runTask = loop.run();

    await bus.publishInbound(new InboundMessage({
      channel: channelName,
      chatId,
      senderId: "user",
      content: "IM A",
    }));
    const answerA = await nextFinalOutbound(bus, websocket);
    expect(answerA).toMatchObject({ channel: channelName, chatId, content: "answer A" });

    await websocket.dispatchEnvelope(connection, "gui-client", {
      type: "message",
      chat_id: guiChatId,
      content: "GUI B",
      webui: true,
      client_request_id: "11111111-1111-4111-8111-111111111111",
    });
    const guiTurnOutbound: Record<string, any>[] = [];
    const answerB = await nextFinalOutbound(bus, websocket, guiTurnOutbound);
    expect(answerB).toMatchObject({
      channel: "websocket",
      chatId: guiChatId,
      content: "answer B",
    });

    await bus.publishInbound(new InboundMessage({
      channel: channelName,
      chatId,
      senderId: "user",
      content: "IM C",
    }));
    const answerC = await nextFinalOutbound(bus, websocket);
    expect(answerC).toMatchObject({ channel: channelName, chatId, content: "answer C" });

    const goalPrompt = "Use Computer Use to read the calculator";
    const goalCommand = `/goal ${goalPrompt}`;
    vi.spyOn(loop, "scheduleGoalWork").mockImplementation(() => undefined);
    await bus.publishInbound(new InboundMessage({
      channel: channelName, chatId, senderId: "user", content: goalCommand,
      metadata: { message_id: "goal-request" },
    }));
    const goalReply = await nextFinalOutbound(bus, websocket);
    expect(goalReply).toMatchObject({ channel: channelName, chatId, content: "Goal created." });

    loop.stop();
    await runTask;

    const session = sessions.reload(canonicalSessionKey);
    expect(session?.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "IM A"],
      ["assistant", "answer A"],
      ["user", "GUI B"],
      ["assistant", "answer B"],
      ["user", "IM C"],
      ["assistant", "answer C"],
      ["user", goalCommand],
      ["assistant", goalReply.content],
    ]);
    expect(billingTurns.map(turn => turn?.query)).toEqual(["IM A", "GUI B", "IM C"]);
    expect(new Set(billingTurns.map(turn => turn?.id)).size).toBe(3);
    expect(session?.messages.filter(m => m.role === "user").map(savedBillingTurn)).toEqual([
      ...billingTurns,
      { id: expect.stringMatching(/^[a-f0-9]{64}$/), query: goalCommand },
    ]);
    expect(modelCalls).toHaveLength(2);
    expect(modelCalls[1]).toContain("GUI B");
    expect(modelCalls[1]).toContain("answer B");
    expect(streamedModelCalls).toHaveLength(1);
    expect(streamedModelCalls[0]).toContain("GUI B");
    expect(new GuiSessionProjection(sessions).resolve(guiChatId).canonicalSessionKey)
      .toBe(canonicalSessionKey);
    expect(sessions.has(`websocket:${guiChatId}`)).toBe(false);

    const transcript = readTranscriptLines(`websocket:${guiChatId}`);
    expect(transcript.filter((record) => record.event === "user").map((record) => record.text))
      .toEqual(["IM A", "GUI B", "IM C", goalCommand]);
    const goalTurnId = transcript.find((record) => record.event === "user" && record.text === goalCommand)?.turn_id;
    expect(goalTurnId).toBeTruthy();
    const goalRecords = transcript.filter((record) => record.turn_id === goalTurnId);
    expect(replayTranscriptToUiMessages(goalRecords)).toMatchObject([
      { role: "user", content: goalCommand },
    ]);

    for (const record of goalRecords) {
      await websocket.consumeTranscriptRecord(record, canonicalSessionKey);
    }
    expect(sent.filter((event) => event.turn_id === goalTurnId && ["user", "message"].includes(event.event)))
      .toMatchObject([
        { event: "user", text: goalCommand, source: { kind: "im", channel: channelName } },
      ]);
    expect(sent).toContainEqual(expect.objectContaining({
      event: "goal_state", chat_id: guiChatId,
      goal_state: expect.objectContaining({ status: "active", objective: goalPrompt }),
    }));
    expect(transcript.filter((record) => record.event === "delta").map((record) => record.text))
      .toEqual([]);
    expect(
      guiTurnOutbound
        .filter((message) => message.metadata?.streamDelta)
        .map((message) => message.content),
    ).toEqual(["answ", "er B"]);
    expect(sent.some((event) => event.event === "message_accepted" && event.chat_id === guiChatId))
      .toBe(true);
  });
});
