import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { OutboundMessage } from "../../../src/core/runtime-messages/events.js";
import { Session, SessionManager } from "../../../src/core/session/manager.js";
import { ProjectStore } from "../../../src/entrypoints/frontend-bridge/projects.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";
import { AssistRunRecorder, TRANSCRIPT_PART_BYTES, describeToolEvent } from "../../../src/integrations/channels/providers/websocket/assist-run.js";
import { EMPTY_FINAL_RESPONSE_MESSAGE } from "../../../src/utils/runtime.js";
import { SystemPromptBuildContext } from "../../../src/core/agent-runtime/hook.js";
import { createAssistRequestHook } from "../../../src/assist-request/index.js";

const tmpDirs: string[] = [];
const localConnection = { remoteAddress: "127.0.0.1" };

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-assist-run-"));
  tmpDirs.push(root);
  return root;
}

function responseJson(response: { body: Buffer | string } | null): Record<string, any> {
  if (!response) throw new Error("no response");
  return JSON.parse(Buffer.isBuffer(response.body) ? response.body.toString("utf8") : String(response.body));
}

function setup() {
  const root = tmpRoot();
  const workspace = path.join(root, "project");
  fs.mkdirSync(workspace, { recursive: true });
  const sessions = new SessionManager(path.join(root, "sessions"));
  const projectStore = new ProjectStore({ filePath: path.join(root, "projects.json") });
  const project = projectStore.add(workspace, "existing", "Memmy 内测反馈");
  const bus = new MessageBus();
  const channel = new WebSocketChannel(
    { enabled: true, allowFrom: ["*"], host: "127.0.0.1", port: 0, path: "/", websocketRequiresToken: false },
    bus,
    { sessionManager: sessions, projectStore, workspacePath: root, standaloneTaskRoot: path.join(root, "tasks") },
  );
  channel.apiTokens.set("admin-token", Date.now() / 1000 + 60);
  const headers = { Authorization: "Bearer admin-token", "Content-Type": "application/json" };
  const request = (method: string, url: string, body?: unknown) => channel.dispatchHttp(localConnection, {
    method,
    path: url,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { root, workspace, sessions, project, bus, channel, request };
}

describe("AssistRunRecorder", () => {
  it("ignores events before its own message is accepted, then records steps and the reply", () => {
    const recorder = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    // Old content pushed in when subscribing does not belong to this turn.
    recorder.consume({ event: "message", text: "上一轮的回答" });
    recorder.consume({ event: "turn_end" });
    expect(recorder.status).toBe("starting");

    recorder.consume({ event: "message_accepted", client_request_id: "r1" });
    recorder.consume({ event: "run_status", status: "running", turn_id: "t1" });
    recorder.consume({
      event: "message",
      kind: "progress",
      turn_id: "t1",
      tool_events: [{ phase: "start", ui_tool_call_id: "u1", name: "exec", arguments: { command: "sw_vers" } }],
    });
    expect(recorder.snapshot().steps).toEqual([{ text: "运行命令 sw_vers", status: "running" }]);

    recorder.consume({
      event: "message",
      kind: "progress",
      turn_id: "t1",
      tool_events: [{ phase: "end", ui_tool_call_id: "u1", name: "exec", arguments: { command: "sw_vers" }, result: "ProductVersion:\t15.6\n" }],
    });
    recorder.consume({ event: "message", turn_id: "t1", text: "macOS 15.6。\n\n结果：\n- 系统：macOS 15.6" });
    recorder.consume({ event: "turn_end", turn_id: "t1" });

    const snapshot = recorder.snapshot();
    expect(snapshot.status).toBe("done");
    expect(snapshot.steps).toEqual([{ text: "运行命令 sw_vers", output: "ProductVersion: 15.6", status: "done" }]);
    expect(snapshot.reply).toContain("结果：");
    expect(snapshot.finished_at).not.toBeNull();
  });

  it("fails when dispatch is rejected and when the model errors without an answer", () => {
    const rejected = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    rejected.consume({ event: "error", detail: "session_binding_rejected", reason: "project_removed" });
    expect(rejected.snapshot()).toMatchObject({ status: "failed", error: "project_removed" });

    const failed = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    failed.consume({ event: "message_accepted", client_request_id: "r1" });
    failed.consume({ event: "message", text: "", model_error: { category: "quota_exhausted" } });
    failed.consume({ event: "turn_end" });
    expect(failed.snapshot()).toMatchObject({ status: "failed", error: "quota_exhausted" });
  });

  it("fails a turn that ended without having finished the work, whatever text it wrote", () => {
    // A tool threw a fatal error: the runtime writes it as the final reply and the turn still ends normally.
    const toolError = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    toolError.consume({ event: "message_accepted", client_request_id: "r1" });
    toolError.consume({ event: "run_status", status: "running", turn_id: "t1" });
    toolError.consume({
      event: "message",
      turn_id: "t1",
      text: "Error: TypeError: cannot read properties of undefined",
      metadata: { stopReason: "toolError" },
    });
    toolError.consume({ event: "turn_end", turn_id: "t1" });
    expect(toolError.snapshot()).toMatchObject({ status: "failed", reply: "" });
    expect(toolError.snapshot().transcript).toEqual([
      { kind: "text", text: "Error: TypeError: cannot read properties of undefined" },
    ]);

    // The model produced no final answer at all.
    const empty = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    empty.consume({ event: "message_accepted", client_request_id: "r1" });
    empty.consume({ event: "message", turn_id: "t1", text: EMPTY_FINAL_RESPONSE_MESSAGE, metadata: { stopReason: "emptyFinalResponse" } });
    empty.consume({ event: "turn_end", turn_id: "t1" });
    expect(empty.snapshot()).toMatchObject({ status: "failed", reply: "", error: "empty_final_response" });

    // Out of steps, with only a partial answer.
    const capped = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    capped.consume({ event: "message_accepted", client_request_id: "r1" });
    capped.consume({ event: "message", turn_id: "t1", text: "已经看了日志的前半段。", metadata: { stopReason: "maxIterations" } });
    capped.consume({ event: "turn_end", turn_id: "t1" });
    expect(capped.snapshot()).toMatchObject({ status: "failed", reply: "" });

    // Stopped during the turn even though no stop_result arrived: stopped, not failed.
    const cancelled = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    cancelled.consume({ event: "message_accepted", client_request_id: "r1" });
    cancelled.consume({ event: "message", turn_id: "t1", text: "", metadata: { stopReason: "cancelled" } });
    expect(cancelled.snapshot()).toMatchObject({ status: "stopped", reply: "" });
  });

  it("keeps a completed turn as done", () => {
    const recorder = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    recorder.consume({ event: "message_accepted", client_request_id: "r1" });
    recorder.consume({ event: "message", turn_id: "t1", text: "系统是 macOS 15.6。", metadata: { stopReason: "completed" } });
    recorder.consume({ event: "turn_end", turn_id: "t1" });
    expect(recorder.snapshot()).toMatchObject({ status: "done", reply: "系统是 macOS 15.6。" });
  });

  it("settles running steps when the turn is stopped", () => {
    const recorder = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    recorder.consume({ event: "message_accepted", client_request_id: "r1" });
    recorder.consume({ event: "message", kind: "progress", tool_events: [{ phase: "start", call_id: "a", name: "read_file", arguments: { path: "/tmp/a.log" } }] });
    recorder.consume({ event: "stop_result", stopped: 1 });
    expect(recorder.snapshot()).toMatchObject({ status: "stopped", steps: [{ text: "读取 /tmp/a.log", status: "failed" }] });
  });

  it("records the model's thinking from reasoning deltas, one item per reasoning block", () => {
    const recorder = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    recorder.consume({ event: "reasoning_delta", turn_id: "t0", text: "上一轮的思考" });
    recorder.consume({ event: "message_accepted", client_request_id: "r1" });
    recorder.consume({ event: "run_status", status: "running", turn_id: "t1" });
    recorder.consume({ event: "reasoning_delta", turn_id: "t1", text: "先确认" });
    recorder.consume({ event: "reasoning_delta", turn_id: "t1", text: "系统版本。" });
    recorder.consume({ event: "reasoning_end", turn_id: "t1" });
    recorder.consume({ event: "message", kind: "progress", turn_id: "t1", tool_events: [{ phase: "start", ui_tool_call_id: "u1", name: "exec", arguments: { command: "sw_vers" } }] });
    recorder.consume({ event: "message", kind: "progress", turn_id: "t1", tool_events: [{ phase: "end", ui_tool_call_id: "u1", name: "exec", result: "15.6" }] });
    recorder.consume({ event: "reasoning_delta", turn_id: "t1", text: "版本已知。" });
    recorder.consume({ event: "stream_end", turn_id: "t1", text: "macOS 15.6。" });
    recorder.consume({ event: "turn_end", turn_id: "t1" });

    const kinds = recorder.snapshot().transcript.map((item) => item.kind);
    expect(kinds).toEqual(["thinking", "tool", "thinking", "text"]);
    expect(recorder.snapshot().transcript[0]).toEqual({ kind: "thinking", text: "先确认系统版本。" });
    expect(recorder.snapshot().transcript[2]).toEqual({ kind: "thinking", text: "版本已知。" });
    expect(recorder.reply).toBe("macOS 15.6。");
  });

  it("keeps the full transcript: explanations in order and multi-line tool output", () => {
    const recorder = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    recorder.consume({ event: "message_accepted", client_request_id: "r1" });
    recorder.consume({ event: "run_status", status: "running", turn_id: "t1" });
    recorder.consume({ event: "stream_end", turn_id: "t1", text: "先看一下系统版本。" });
    recorder.consume({ event: "message", kind: "tool_hint", turn_id: "t1", text: "sw_vers", tool_events: [{ phase: "start", ui_tool_call_id: "u1", name: "exec", arguments: { command: "sw_vers" } }] });
    recorder.consume({ event: "message", kind: "progress", turn_id: "t1", tool_events: [{ phase: "end", ui_tool_call_id: "u1", name: "exec", result: "ProductName:\tmacOS\nProductVersion:\t15.6\n" }] });
    recorder.consume({ event: "stream_end", turn_id: "t1", text: "macOS 15.6。" });
    // The same reply arrives again through message: it is not recorded twice.
    recorder.consume({ event: "message", turn_id: "t1", text: "macOS 15.6。" });
    recorder.consume({ event: "turn_end", turn_id: "t1" });

    expect(recorder.snapshot().transcript).toEqual([
      { kind: "text", text: "先看一下系统版本。" },
      { kind: "tool", name: "运行命令 sw_vers", input: "sw_vers", output: "ProductName:\tmacOS\nProductVersion:\t15.6\n", status: "done" },
      { kind: "text", text: "macOS 15.6。" }
    ]);
    // The summary still keeps a single line.
    expect(recorder.snapshot().steps[0]).toMatchObject({ output: "ProductName: macOS ProductVersion: 15.6" });
  });

  it("cuts a long tool output at 16KB and says so", () => {
    const recorder = new AssistRunRecorder({ chatId: "c1", clientRequestId: "r1" });
    recorder.consume({ event: "message_accepted", client_request_id: "r1" });
    recorder.consume({ event: "message", kind: "progress", tool_events: [{ phase: "start", call_id: "a", name: "exec", arguments: { command: "cat big.log" } }] });
    recorder.consume({ event: "message", kind: "progress", tool_events: [{ phase: "end", call_id: "a", name: "exec", result: "行\n".repeat(20_000) }] });
    const tool = recorder.snapshot().transcript[0] as { output: string; truncated?: boolean };
    expect(new TextEncoder().encode(tool.output).length).toBeLessThanOrEqual(TRANSCRIPT_PART_BYTES);
    expect(tool.output.endsWith("（已截断）")).toBe(true);
    expect(tool.truncated).toBe(true);
  });

  it("describes tool calls in plain words", () => {
    expect(describeToolEvent({ name: "list_dir", arguments: '{"path":"~/.memmy"}' })).toBe("查看目录 ~/.memmy");
    expect(describeToolEvent({ name: "web_fetch", arguments: { url: "https://example.com" } })).toBe("打开 https://example.com");
    expect(describeToolEvent({ name: "custom_tool", arguments: {} })).toBe("custom_tool");
    expect(describeToolEvent({ name: "exec", display_text: "运行 python3 hello.py" })).toBe("运行 python3 hello.py");
  });
});

describe("WebUI assist runs", () => {
  it("creates a titled project task, dispatches the request like the WebUI and reports the turn", async () => {
    const { workspace, sessions, project, bus, channel, request } = setup();

    const started = await request("POST", "/api/webui/assist/runs", {
      project_id: project.id,
      title: "收集 Memmy 与系统的版本信息",
      content: "孙起正在排查一个问题，需要这台电脑上的信息。",
      assist: { requestId: "req-1", threadId: "th-1", requesterName: "孙起", via: "Claude Code", attempt: 1, ignored: "x" },
    });
    expect(started?.status).toBe(202);
    const run = responseJson(started);
    expect(run.status).toBe("starting");
    const chatId = run.chat_id as string;

    // The task is already under the project, and the title comes from the request title, so the model does not pick
    // another.
    const session = sessions.get(`websocket:${chatId}`)!;
    expect(session.metadata).toMatchObject({
      webui: true,
      webuiProjectId: project.id,
      webuiWorkspaceCwd: fs.realpathSync(workspace),
      title: "收集 Memmy 与系统的版本信息",
      titleUserEdited: true,
      assistRequest: { requestId: "req-1", threadId: "th-1", requesterName: "孙起", via: "Claude Code", attempt: 1 },
    });
    expect(session.metadata.assistRequest).not.toHaveProperty("ignored");

    // What goes out is an ordinary WebUI message.
    const inbound = await bus.consumeInbound();
    expect(inbound.chatId).toBe(chatId);
    expect(inbound.content).toBe("孙起正在排查一个问题，需要这台电脑上的信息。");
    expect(inbound.metadata).toMatchObject({ webui: true });
    const clientRequestId = inbound.metadata.client_request_id as string;
    expect(clientRequestId).toMatch(/^[0-9a-f-]{36}$/u);

    // The runtime pushes events in the normal order: accepted, started, one tool step, reply, end.
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId,
      content: "",
      metadata: { webuiMessageAccepted: true, clientRequestId, webuiRequestSessionKey: `websocket:${chatId}` },
    }));
    await channel.sendRunStatus(chatId, "running", { startedAt: Date.now() / 1000, turnId: "turn-1" });
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId,
      content: "",
      metadata: {
        agentProgress: true,
        turn_id: "turn-1",
        toolEvents: [{ phase: "end", ui_tool_call_id: "u1", name: "exec", arguments: { command: "sw_vers" }, result: "15.6" }],
      },
    }));
    const midway = responseJson(await request("GET", `/api/webui/assist/runs/${chatId}`));
    expect(midway).toMatchObject({ status: "running", steps: [{ text: "运行命令 sw_vers", output: "15.6", status: "done" }] });

    await channel.send(new OutboundMessage({ channel: "websocket", chatId, content: "系统是 macOS 15.6。", metadata: { turn_id: "turn-1" } }));
    await channel.sendTurnEnd(chatId, { turnId: "turn-1" });
    const finished = responseJson(await request("GET", `/api/webui/assist/runs/${chatId}`));
    expect(finished).toMatchObject({ status: "done", reply: "系统是 macOS 15.6。", turn_id: "turn-1" });

    // Once this turn ends the server connection unsubscribes and no longer holds onto the task.
    expect([...(channel.subscriptions.get(chatId) ?? [])]).toHaveLength(0);
  });

  it.each([false, true])("reports a model 409 as a failed assist (partial output: %s)", async (partial) => {
    const { project, bus, channel, request, sessions } = setup();
    const started = await request("POST", "/api/webui/assist/runs", {
      project_id: project.id,
      content: "查看系统版本",
      assist: { requestId: "req-409", threadId: "th-409", via: "Memmy", attempt: 1 },
    });
    expect(started?.status).toBe(202);
    const { chat_id: chatId } = responseJson(started);
    const inbound = await bus.consumeInbound();
    const turnId = "turn-409";
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId,
      content: "",
      metadata: {
        webuiMessageAccepted: true,
        clientRequestId: inbound.metadata.client_request_id,
        webuiRequestSessionKey: `websocket:${chatId}`,
      },
    }));
    await channel.sendRunStatus(chatId, "running", { startedAt: Date.now() / 1000, turnId });
    if (partial) {
      await channel.sendDelta(chatId, "已读取版本，正在核对。", { turn_id: turnId, streamId: "1" });
      await channel.sendDelta(chatId, "", { turn_id: turnId, streamId: "1", streamEnd: true, resuming: true });
    }
    const error = "Error: 409 积分暂被其他调用占用，请稍后重试";
    const session = sessions.get(`websocket:${chatId}`)!;
    session.addMessage("user", inbound.content);
    session.addMessage("assistant", error, { model_error: { category: "model_failed", detail: error } });
    sessions.save(session);
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId,
      content: "模型请求失败，请稍后重试",
      metadata: { turn_id: turnId, modelErrorCategory: "model_failed", modelErrorDetail: error, stopReason: "error" },
    }));
    await channel.sendTurnEnd(chatId, { turnId });

    const finished = responseJson(await request("GET", `/api/webui/assist/runs/${chatId}`));
    expect(finished).toMatchObject({ status: "failed", reply: "", error, turn_id: turnId });
    expect(finished.transcript).toEqual(partial ? [{ kind: "text", text: "已读取版本，正在核对。" }] : []);
  });

  it("reports a turn as failed when the task itself recorded the error", async () => {
    const { sessions, project, bus, channel, request } = setup();

    const errored = responseJson(await request("POST", "/api/webui/assist/runs", { project_id: project.id, content: "看一下" }));
    const first = await bus.consumeInbound();
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId: errored.chat_id,
      content: "",
      metadata: {
        webuiMessageAccepted: true,
        clientRequestId: first.metadata.client_request_id,
        webuiRequestSessionKey: `websocket:${errored.chat_id}`,
      },
    }));
    const error = "Error: provider returned 500";
    const errorSession = sessions.get(`websocket:${errored.chat_id}`) as Session;
    errorSession.addMessage("user", "看一下");
    // The runtime saves a failed turn as an ordinary assistant message, and the final message event may be missing
    // (for example when the reply went out through the message tool).
    errorSession.addMessage("assistant", error, { model_error: { category: "model_failed", detail: error } });
    sessions.save(errorSession);
    await channel.sendTurnEnd(errored.chat_id);
    expect(responseJson(await request("GET", `/api/webui/assist/runs/${errored.chat_id}`)))
      .toMatchObject({ status: "failed", reply: "", error });

    const empty = responseJson(await request("POST", "/api/webui/assist/runs", { project_id: project.id, content: "看一下" }));
    const second = await bus.consumeInbound();
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId: empty.chat_id,
      content: "",
      metadata: {
        webuiMessageAccepted: true,
        clientRequestId: second.metadata.client_request_id,
        webuiRequestSessionKey: `websocket:${empty.chat_id}`,
      },
    }));
    const emptySession = sessions.get(`websocket:${empty.chat_id}`) as Session;
    emptySession.addMessage("user", "看一下");
    emptySession.addMessage("assistant", EMPTY_FINAL_RESPONSE_MESSAGE);
    sessions.save(emptySession);
    await channel.sendTurnEnd(empty.chat_id);
    expect(responseJson(await request("GET", `/api/webui/assist/runs/${empty.chat_id}`)))
      .toMatchObject({ status: "failed", reply: "", error: "empty_final_response" });
  });

  it("continues the same task for a follow-up request and refuses while a turn is still running", async () => {
    const { sessions, project, bus, request } = setup();
    const first = responseJson(await request("POST", "/api/webui/assist/runs", {
      project_id: project.id,
      title: "第一次",
      content: "先看版本",
      assist: { requestId: "req-1", attempt: 1 },
    }));
    await bus.consumeInbound();

    const busy = await request("POST", "/api/webui/assist/runs", {
      chat_id: first.chat_id,
      content: "再看日志",
      assist: { requestId: "req-2", attempt: 2 },
    });
    expect(busy?.status).toBe(409);

    await request("POST", `/api/webui/assist/runs/${first.chat_id}/stop`);
    const next = await request("POST", "/api/webui/assist/runs", {
      chat_id: first.chat_id,
      content: "再看日志",
      assist: { requestId: "req-2", attempt: 2 },
    });
    expect(next?.status).toBe(202);
    expect(responseJson(next).chat_id).toBe(first.chat_id);
    expect((await bus.consumeInbound()).content).toBe("再看日志");
    // The title stays from the first request, and the assist marker switches to this request.
    const session = sessions.get(`websocket:${first.chat_id}`)!;
    expect(session.metadata.title).toBe("第一次");
    expect(session.metadata.assistRequest).toMatchObject({ requestId: "req-2", attempt: 2 });
  });

  it("stops a run that has not started and reports a missing project", async () => {
    const { project, bus, request } = setup();
    const run = responseJson(await request("POST", "/api/webui/assist/runs", {
      project_id: project.id,
      content: "看一下",
    }));
    await bus.consumeInbound();
    const stopped = responseJson(await request("POST", `/api/webui/assist/runs/${run.chat_id}/stop`));
    expect(stopped.status).toBe("stopped");

    const missing = await request("POST", "/api/webui/assist/runs", {
      project_id: "6f0b0c3e-1111-4222-8333-444455556666",
      content: "看一下",
    });
    expect(missing?.status).toBe(404);
    expect(responseJson(missing)).toEqual({ error: "project_not_found" });

    expect((await request("GET", "/api/webui/assist/runs/6f0b0c3e-1111-4222-8333-444455556666"))?.status).toBe(404);
  });

  it("keeps the result format out of the task and hands it to the model through the assist hook", async () => {
    const { sessions, project, bus, request } = setup();
    const run = responseJson(await request("POST", "/api/webui/assist/runs", {
      project_id: project.id,
      content: "<memmy_assist_request request=\"req-1\">看一下版本</memmy_assist_request>",
      assist: { requestId: "req-1", attempt: 1, context: "最后另起一段，以「结果：」开头。" },
    }));
    expect((await bus.consumeInbound()).content).not.toContain("结果：");
    const key = `websocket:${run.chat_id}`;
    expect(sessions.get(key)!.metadata.assistRequest.context).toBe("最后另起一段，以「结果：」开头。");
    // The part actually injected into the system prompt comes back with the start response, and assist sessions
    // display it separately from the prompt.
    expect(run.prompt_context).toContain("# 成员协助");
    expect(run.prompt_context).toContain("最后另起一段，以「结果：」开头。");

    const ctx = new SystemPromptBuildContext({ sessionKey: key });
    createAssistRequestHook(() => sessions).onBuildSystemPrompt(ctx);
    expect(ctx.render()).toContain("最后另起一段，以「结果：」开头。");
    const other = new SystemPromptBuildContext({ sessionKey: "websocket:other" });
    createAssistRequestHook(() => sessions).onBuildSystemPrompt(other);
    expect(other.render()).not.toContain("成员协助");
  });

  it("delivers a result into an existing task without touching its assist mark, and never creates one", async () => {
    const { sessions, project, bus, request } = setup();
    const source = new Session({ key: "websocket:6f0b0c3e-aaaa-4222-8333-444455556666" });
    source.metadata.webui = true;
    source.metadata.webuiProjectId = project.id;
    source.metadata.webuiWorkspaceCwd = fs.realpathSync(path.dirname(sessions.sessionsDir));
    source.metadata.title = "排查分享弹窗";
    sessions.save(source);

    const delivered = await request("POST", "/api/webui/assist/runs", {
      chat_id: "6f0b0c3e-aaaa-4222-8333-444455556666",
      content: "<memmy_assist_result request=\"req-1\">结果</memmy_assist_result>",
      mode: "deliver",
    });
    expect(delivered?.status).toBe(202);
    const inbound = await bus.consumeInbound();
    expect(inbound.chatId).toBe("6f0b0c3e-aaaa-4222-8333-444455556666");
    expect(inbound.content).toContain("memmy_assist_result");
    expect(sessions.get(source.key)!.metadata.assistRequest).toBeUndefined();
    expect(sessions.get(source.key)!.metadata.title).toBe("排查分享弹窗");

    const missing = await request("POST", "/api/webui/assist/runs", {
      chat_id: "6f0b0c3e-bbbb-4222-8333-444455556666",
      content: "结果",
      mode: "deliver",
    });
    expect(missing?.status).toBe(404);
    expect(responseJson(missing)).toEqual({ error: "chat_not_found" });
  });

  it("pushes the delivered result to the task's UI as a user message", async () => {
    // When the UI does not have this message, the turn looks like "a reply written from nothing with no input", and
    // the renderer can only guess which turn is an assist one; so a delivered result is pushed to the UI exactly like
    // a user sentence.
    const { sessions, project, channel, request } = setup();
    const chatId = "6f0b0c3e-cccc-4222-8333-444455556666";
    const source = new Session({ key: `websocket:${chatId}` });
    source.metadata.webui = true;
    source.metadata.webuiProjectId = project.id;
    sessions.save(source);
    const sent: Record<string, any>[] = [];
    const ws = { send: (payload: string) => sent.push(JSON.parse(payload)), readyState: 1, remoteAddress: "127.0.0.1" };
    channel.attachConnection(ws as any, chatId);

    await request("POST", "/api/webui/assist/runs", {
      chat_id: chatId,
      content: "<memmy_assist_result request=\"req-1\">结果</memmy_assist_result>",
      mode: "deliver",
    });

    const user = sent.find((payload) => payload.event === "user");
    expect(user?.chat_id).toBe(chatId);
    expect(user?.text).toContain("memmy_assist_result");
    expect(typeof user?.client_request_id).toBe("string");
    // The copy written into the session stays as before: this UI copy only makes the turn's input visible there.
    expect(sessions.get(source.key)).toBeTruthy();
  });

  it("requires the API token", async () => {
    const { channel } = setup();
    const response = await channel.dispatchHttp(localConnection, {
      method: "POST",
      path: "/api/webui/assist/runs",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "x" }),
    });
    expect(response?.status).toBe(401);
  });

  it("falls back to the last answer saved in the task when no message event carried it", async () => {
    const { sessions, project, bus, channel, request } = setup();
    const run = responseJson(await request("POST", "/api/webui/assist/runs", { project_id: project.id, content: "看一下" }));
    const inbound = await bus.consumeInbound();
    const clientRequestId = inbound.metadata.client_request_id as string;
    await channel.send(new OutboundMessage({
      channel: "websocket",
      chatId: run.chat_id,
      content: "",
      metadata: { webuiMessageAccepted: true, clientRequestId, webuiRequestSessionKey: `websocket:${run.chat_id}` },
    }));
    const session = sessions.get(`websocket:${run.chat_id}`) as Session;
    session.addMessage("user", "看一下");
    session.addMessage("assistant", "已经看过了。");
    sessions.save(session);
    await channel.sendTurnEnd(run.chat_id);
    expect(responseJson(await request("GET", `/api/webui/assist/runs/${run.chat_id}`))).toMatchObject({ status: "done", reply: "已经看过了。" });
  });
});
