import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import {
  WEBUI_TRANSCRIPT_SCHEMA_VERSION,
  appendTranscriptObject,
  buildWebuiThreadResponse,
  lastTranscriptTurnState,
  readTranscriptChunk,
  readTranscriptLines,
  replayTranscriptToUiMessages,
  toolTraceLinesFromEvents,
  webuiTranscriptPath,
} from "../../../src/entrypoints/frontend-bridge/transcript.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";

const WINDOWS_COMMAND_ERROR = "'node' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。";

const roots: string[] = [];
const oldDataDir = process.env.MEMMY_AGENT_DATA_DIR;

function useDataDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-transcript-"));
  roots.push(root);
  process.env.MEMMY_AGENT_DATA_DIR = root;
  return root;
}

function appendAll(key: string, events: Record<string, any>[]): void {
  for (const event of events) appendTranscriptObject(key, event);
}

afterEach(() => {
  if (oldDataDir == null) delete process.env.MEMMY_AGENT_DATA_DIR;
  else process.env.MEMMY_AGENT_DATA_DIR = oldDataDir;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("webui transcript replay", () => {
  it("keeps trace lines for distinct UI calls with a repeated Provider id", () => {
    expect(toolTraceLinesFromEvents([
      { phase: "end", call_id: "provider-final", ui_tool_call_id: "ui-1", name: "write_file", arguments: { path: "a.ts" } },
      { phase: "end", call_id: "provider-final", ui_tool_call_id: "ui-2", name: "write_file", arguments: { path: "b.ts" } },
    ])).toHaveLength(2);
  });

  it("keeps context compaction activity scoped to its turn", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "context_compaction", turn_id: "turn-a", compaction_id: "compact", status: "done" },
      { event: "context_compaction", turn_id: "turn-b", compaction_id: "compact", status: "running" },
    ]);

    expect(messages.filter((message) => message.kind === "context_compaction")).toEqual([
      expect.objectContaining({ turnId: "turn-a", compactionStatus: "done" }),
      expect.objectContaining({ turnId: "turn-b", compactionStatus: "running" }),
    ]);
  });

  it("replays question cards and their direct responses", () => {
    const requestId = "11111111-1111-4111-8111-111111111111";
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        text: "请选择",
        agent_ui: {
          questionCard: {
            requestId,
            questions: [{
              id: "choice",
              prompt: "继续吗？",
              options: [{ id: "yes", label: "继续" }, { id: "no", label: "停止" }],
            }],
          },
        },
      },
      {
        event: "agent_question_response",
        request_id: requestId,
        answers: [{ questionId: "choice", selectedOptionIds: ["yes"] }],
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      content: "请选择",
      agent_ui: { questionCard: { requestId } },
      questionResponse: {
        requestId,
        answers: [{ questionId: "choice", selectedOptionIds: ["yes"] }],
      },
    });
  });

  it("preserves streaming state only for an identified turn without turn_end", () => {
    const openMessages = replayTranscriptToUiMessages([
      { event: "reasoning_delta", turn_id: "turn-open", text: "分析中" },
    ]);
    const closedMessages = replayTranscriptToUiMessages([
      { event: "reasoning_delta", turn_id: "turn-closed", text: "分析中" },
      { event: "turn_end", turn_id: "turn-closed" },
    ]);

    expect(openMessages[0]).toMatchObject({
      turnId: "turn-open",
      reasoningStreaming: true,
      isStreaming: true,
    });
    expect(closedMessages[0].reasoningStreaming).toBeUndefined();
    expect(closedMessages[0].isStreaming).toBeUndefined();
  });

  it("appends and reads JSONL records", () => {
    useDataDir();
    const key = "websocket:t1";

    appendTranscriptObject(key, { event: "user", chat_id: "t1", text: "hello" });
    const lines = readTranscriptLines(key);

    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe("hello");
  });

  it("accepts transcript records above the legacy 8 MiB limit", () => {
    useDataDir();
    const key = "websocket:t-large-record";
    const text = "x".repeat(8 * 1024 * 1024 + 1);

    appendTranscriptObject(key, { event: "message", chat_id: "t-large-record", text });

    expect(readTranscriptLines(key)).toEqual([
      { event: "message", chat_id: "t-large-record", text, transcript_offset: 0 },
    ]);
  });

  it("rejects transcript files above the 128 MiB limit", () => {
    useDataDir();
    const key = "websocket:t-oversized-file";
    const file = webuiTranscriptPath(key);
    fs.writeFileSync(file, "", "utf8");
    fs.truncateSync(file, 128 * 1024 * 1024 + 1);

    expect(readTranscriptLines(key)).toEqual([]);
    expect(readTranscriptChunk(key, 0)).toBeNull();
  });

  it("replays assistant deltas, reasoning, and turn-end latency", () => {
    useDataDir();
    const key = "websocket:t2";
    appendAll(key, [
      { event: "user", chat_id: "t2", text: "q" },
      { event: "reasoning_delta", chat_id: "t2", text: "think" },
      { event: "reasoning_end", chat_id: "t2" },
      { event: "delta", chat_id: "t2", text: "a" },
      { event: "stream_end", chat_id: "t2" },
      { event: "turn_end", chat_id: "t2", latency_ms: 42 },
    ]);

    const messages = replayTranscriptToUiMessages(readTranscriptLines(key));

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: "user", content: "q" });
    expect(messages[1]).toMatchObject({ role: "assistant", content: "", reasoning: "think" });
    expect(messages[1].isStreaming).not.toBe(true);
    expect(messages[2]).toMatchObject({ role: "assistant", content: "a", latencyMs: 42 });
    expect(messages[2]).not.toHaveProperty("reasoning");
  });

  it("replays structured quota errors under transcript schema version 3", () => {
    useDataDir();
    const key = "websocket:t-quota";
    appendTranscriptObject(key, {
      event: "message",
      chat_id: "t-quota",
      text: "当前模型额度已用完",
      model_error: {
        category: "quota_exhausted",
        detail: "Error: raw provider detail 40309",
        presetId: "byok-agent",
        source: "byok",
        provider: "openai",
        model: "gpt-4o",
        capability: "agent"
      },
    });

    const response = buildWebuiThreadResponse(key, { augmentUserMedia: null });

    expect(response?.schemaVersion).toBe(3);
    expect(response?.messages).toHaveLength(1);
    expect(response?.messages[0]).toMatchObject({
      role: "assistant",
      content: "当前模型额度已用完",
      model_error: {
        category: "quota_exhausted",
        detail: "Error: raw provider detail 40309",
        presetId: "byok-agent",
        source: "byok",
        provider: "openai",
        model: "gpt-4o",
        capability: "agent"
      },
    });
  });

  it("replays structured generic model errors with their raw detail", () => {
    const messages = replayTranscriptToUiMessages([{
      event: "message",
      chat_id: "t-model-failed",
      text: "The platform service returned an unexpected response.",
      model_error: { category: "model_failed", detail: "Error: raw provider failure" }
    }]);

    expect(messages[0]?.model_error).toEqual({
      category: "model_failed",
      detail: "Error: raw provider failure"
    });
  });

  it("replays image errors without losing the internal failure source", () => {
    const messages = replayTranscriptToUiMessages([{
      event: "message",
      chat_id: "t-image-failed",
      text: "图片解析失败，请稍后重试",
      model_error: {
        category: "image_analysis_failed",
        detail: "Error: internal vision failure",
        presetId: "account-agent",
        source: "account",
        provider: "memmy_account",
        model: "agent_chat",
        capability: "agent",
        failedProvider: "memmy_account",
        failedModel: "image2text"
      }
    }]);

    expect(messages[0]?.model_error).toEqual({
      category: "image_analysis_failed",
      detail: "Error: internal vision failure",
      presetId: "account-agent",
      source: "account",
      provider: "memmy_account",
      model: "agent_chat",
      capability: "agent",
      failedProvider: "memmy_account",
      failedModel: "image2text"
    });
  });

  it("preserves a partial answer and appends the image error card during replay", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "delta", chat_id: "t-image-partial", text: "partial answer", turn_id: "turn-1" },
      { event: "stream_end", chat_id: "t-image-partial", text: "partial answer", turn_id: "turn-1" },
      {
        event: "message",
        chat_id: "t-image-partial",
        text: "当前模型不支持图片输入，请切换到支持多模态能力的模型后重试",
        turn_id: "turn-1",
        model_error: { category: "image_input_unsupported", detail: "image_url is not supported" }
      },
      { event: "turn_end", chat_id: "t-image-partial", turn_id: "turn-1" }
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "assistant", content: "partial answer" });
    expect(messages[0]?.isStreaming).not.toBe(true);
    expect(messages[1]).toMatchObject({
      role: "assistant",
      model_error: { category: "image_input_unsupported" }
    });
  });

  it.each([
    null,
    "quota_exhausted",
    { category: "unknown" },
    { category: 1 },
  ])("ignores invalid transcript model_error value %j", (modelError) => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-invalid-quota",
        text: "ordinary model error",
        model_error: modelError,
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toHaveProperty("model_error");
  });

  it("does not upgrade legacy quota-like text into a structured category", () => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-legacy-quota",
        text: "Error calling LLM: insufficient quota",
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toHaveProperty("model_error");
  });

  it("replays resuming stream-end drafts as narration activity before the final answer", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-resuming", text: "q" },
      { event: "delta", chat_id: "t-resuming", text: "tool preface" },
      { event: "stream_end", chat_id: "t-resuming", text: "tool preface", resuming: true },
      { event: "message", chat_id: "t-resuming", kind: "progress", text: "running tool" },
      { event: "message", chat_id: "t-resuming", text: "final answer" },
      { event: "turn_end", chat_id: "t-resuming" },
    ]);

    expect(messages.map((message) => [message.role, message.kind ?? "message"])).toEqual([
      ["user", "message"],
      ["assistant", "narration"],
      ["tool", "trace"],
      ["assistant", "message"],
    ]);
    // The draft keeps its own verbatim narration message: never rewritten,
    // never merged into tool traces.
    expect(messages[1]).toMatchObject({ role: "assistant", kind: "narration", content: "tool preface" });
    expect(messages[2]).toMatchObject({ role: "tool", kind: "trace", traces: ["running tool"] });
    expect(messages[2].traces).not.toContain("tool preface");
    expect(messages[3]).toMatchObject({ role: "assistant", content: "final answer" });
    expect(messages[1].activitySegmentId).toBeTruthy();
    expect(messages[1].activitySegmentId).toBe(messages[2].activitySegmentId);
  });

  it("replays a draft interrupted by a same-turn steer as visible assistant text", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", turn_id: "turn-steer", text: "开始" },
      { event: "delta", turn_id: "turn-steer", text: "更早的过程说明" },
      { event: "stream_end", turn_id: "turn-steer", text: "更早的过程说明", resuming: true },
      { event: "delta", turn_id: "turn-steer", text: "已经生成的内容" },
      { event: "stream_end", turn_id: "turn-steer", text: "已经生成的内容", resuming: true },
      { event: "user", turn_id: "turn-steer", text: "调整主题" }
    ]);

    expect(messages.find((message) => message.content === "已经生成的内容")).toMatchObject({
      role: "assistant"
    });
    expect(messages.find((message) => message.content === "已经生成的内容")?.kind).toBeUndefined();
    expect(messages.find((message) => message.content === "更早的过程说明")?.kind).toBe("narration");
  });

  it("keeps the last draft visible when a stopped turn is followed by a new turn", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", turn_id: "turn-old", text: "开始" },
      { event: "delta", turn_id: "turn-old", text: "我立刻开工。先建目录和第一卷文件。" },
      {
        event: "stream_end",
        turn_id: "turn-old",
        text: "我立刻开工。先建目录和第一卷文件。",
        resuming: true
      },
      {
        event: "message",
        turn_id: "turn-old",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-mkdir", name: "exec", arguments: { command: "mkdir draft" } }]
      },
      { event: "turn_end", turn_id: "turn-old" },
      { event: "stop_result", turn_id: "turn-old", stopped: 1 },
      { event: "user", turn_id: "turn-new", text: "换一个主题" },
      { event: "turn_end", turn_id: "turn-new" }
    ]);

    expect(messages.find((message) => message.content === "我立刻开工。先建目录和第一卷文件。")).toMatchObject({
      role: "assistant",
      turnId: "turn-old"
    });
    expect(messages.find((message) => message.content === "我立刻开工。先建目录和第一卷文件。")?.kind).toBeUndefined();
    expect(messages.find((message) => message.content === "换一个主题")).toMatchObject({
      role: "user",
      turnId: "turn-new"
    });
  });

  it("does not strand an answer prefix when reasoning interleaves with content", () => {
    const draft = "The document is complete and consistent. Let me finalize the deliverable.";
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-interleaved", text: "q", turn_id: "turn-interleaved" },
      { event: "reasoning_delta", chat_id: "t-interleaved", text: "Let me final", turn_id: "turn-interleaved" },
      { event: "reasoning_end", chat_id: "t-interleaved", turn_id: "turn-interleaved" },
      { event: "delta", chat_id: "t-interleaved", text: "The", turn_id: "turn-interleaved" },
      { event: "reasoning_delta", chat_id: "t-interleaved", text: "ize.", turn_id: "turn-interleaved" },
      { event: "reasoning_end", chat_id: "t-interleaved", turn_id: "turn-interleaved" },
      { event: "delta", chat_id: "t-interleaved", text: " document is complete and consistent. Let me finalize the deliverable.", turn_id: "turn-interleaved" },
      { event: "stream_end", chat_id: "t-interleaved", text: draft, resuming: true, turn_id: "turn-interleaved" },
      {
        event: "message",
        chat_id: "t-interleaved",
        kind: "progress",
        turn_id: "turn-interleaved",
        tool_events: [{ phase: "end", call_id: "call-finalize", name: "exec", arguments: { command: "finalize" } }],
      },
      { event: "message", chat_id: "t-interleaved", text: "报告已完成。", turn_id: "turn-interleaved" },
      { event: "turn_end", chat_id: "t-interleaved", turn_id: "turn-interleaved" },
    ]);

    expect(messages.map((message) => [message.role, message.kind ?? "message"])).toEqual([
      ["user", "message"],
      ["assistant", "message"],
      ["assistant", "narration"],
      ["tool", "trace"],
      ["assistant", "message"],
    ]);
    expect(messages[1]).toMatchObject({ content: "", reasoning: "Let me finalize." });
    expect(messages[2]).toMatchObject({ kind: "narration", content: draft });
    expect(messages.filter((message) => message.role === "assistant" && message.kind !== "narration").map((message) => message.content))
      .toEqual(["", "报告已完成。"]);
    expect(messages.some((message) => message.content === "The")).toBe(false);
  });

  it("keeps every resuming draft verbatim as narration without duplicating answers", () => {
    const draft1 = "任务：**「Memmy 技能图鉴」**\n\n## 第 1 轮 — 扫描\n\n先读取技能。";
    const draft2 = "任务：**「Memmy 技能图鉴」**\n\n## 第 1 轮 — 扫描（完成）\n\n## 第 2 轮 — 设计\n\n开始生成图片。";
    const finalText = "完成！**「Memmy 技能图鉴」** 全部三轮结束。";
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-drafts", text: "q" },
      { event: "delta", chat_id: "t-drafts", text: draft1 },
      { event: "stream_end", chat_id: "t-drafts", text: draft1, resuming: true },
      {
        event: "message",
        chat_id: "t-drafts",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-read", name: "read_file", arguments: { path: "skills/cron/SKILL.md" } }],
      },
      { event: "delta", chat_id: "t-drafts", text: draft2 },
      { event: "stream_end", chat_id: "t-drafts", text: draft2, resuming: true },
      { event: "message", chat_id: "t-drafts", text: finalText },
      { event: "turn_end", chat_id: "t-drafts" },
    ]);

    const narrations = messages.filter((message) => message.kind === "narration");
    const answers = messages.filter((message) => message.role === "assistant" && message.kind !== "narration" && message.kind !== "trace");
    expect(narrations.map((message) => message.content)).toEqual([draft1, draft2]);
    expect(answers.map((message) => message.content)).toEqual([finalText]);
  });

  it("keeps non-resuming assistant text visible when later tool progress arrives", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-mid-answer", text: "q" },
      { event: "delta", chat_id: "t-mid-answer", text: "round 1 summary" },
      { event: "stream_end", chat_id: "t-mid-answer", text: "round 1 summary" },
      {
        event: "message",
        chat_id: "t-mid-answer",
        kind: "progress",
        text: "read_file({\"path\":\"README.md\"})",
        tool_events: [
          { phase: "end", call_id: "call-read", name: "read_file", arguments: { path: "README.md" } },
        ],
      },
      { event: "message", chat_id: "t-mid-answer", text: "final answer" },
      { event: "turn_end", chat_id: "t-mid-answer" },
    ]);

    expect(messages.map((message) => [message.role, message.kind ?? "message"])).toEqual([
      ["user", "message"],
      ["assistant", "message"],
      ["tool", "trace"],
      ["assistant", "message"],
    ]);
    expect(messages[1]).toMatchObject({ role: "assistant", content: "round 1 summary" });
    expect(messages[2]).toMatchObject({ role: "tool", kind: "trace" });
    expect(messages[2].traces).toEqual(['read_file({"path": "README.md"})']);
    expect(messages[2].traces).not.toContain("round 1 summary");
    expect(messages[3]).toMatchObject({ role: "assistant", content: "final answer" });
  });

  it("replays markdown-like progress without tool events as assistant text", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-narrative-progress", text: "q" },
      {
        event: "message",
        chat_id: "t-narrative-progress",
        kind: "progress",
        text: "好的！这次我设计的任务是：\n\n## Memmy 技能炼金术\n\n第 1 轮：扫描技能。",
      },
      { event: "turn_end", chat_id: "t-narrative-progress" },
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: "好的！这次我设计的任务是：\n\n## Memmy 技能炼金术\n\n第 1 轮：扫描技能。",
    });
    expect(messages[1]).not.toHaveProperty("kind", "trace");
    expect(messages[1]).not.toHaveProperty("traces");
  });

  it("does not replay empty complete assistant messages after activity-only turns", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-empty", text: "q" },
      {
        event: "message",
        chat_id: "t-empty",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-read", name: "read_file", arguments: { path: "/tmp/image.png" } }],
      },
      { event: "message", chat_id: "t-empty", text: "" },
      { event: "turn_end", chat_id: "t-empty" },
    ]);

    expect(messages.map((message) => [message.role, message.kind ?? "message"])).toEqual([
      ["user", "message"],
      ["tool", "trace"],
    ]);
    expect(messages.some((message) => message.role === "assistant" && message.kind !== "trace" && message.kind !== "narration")).toBe(false);
  });

  it("replays context compaction status updates as one divider message", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-context", text: "q" },
      {
        event: "context_compaction",
        chat_id: "t-context",
        compaction_id: "context-compaction:turn-1",
        status: "running",
        text: "会话压缩中",
      },
      {
        event: "context_compaction",
        chat_id: "t-context",
        compaction_id: "context-compaction:turn-1",
        status: "done",
        text: "压缩已完成",
      },
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      id: "context-compaction:context-compaction:turn-1",
      role: "tool",
      kind: "context_compaction",
      content: "压缩已完成",
      compactionId: "context-compaction:turn-1",
      compactionStatus: "done",
      isStreaming: false,
    });
    expect(messages[1]).not.toHaveProperty("traces");
    expect(messages[1]).not.toHaveProperty("activitySegmentId");
  });

  it("replays creation times from session messages when transcript records omit time", () => {
    const messages = replayTranscriptToUiMessages(
      [
        { event: "user", chat_id: "t-session-time", text: "q" },
        { event: "message", chat_id: "t-session-time", text: "a" },
      ],
      {
        sessionMessages: [
          { role: "user", content: "q", timestamp: "2026-06-19T08:07:00.000Z" },
          { role: "assistant", content: "a", timestamp: "2026-06-19T08:07:03.000Z" },
        ],
      },
    );

    expect(messages[0]).toMatchObject({ role: "user", content: "q", createdAt: Date.parse("2026-06-19T08:07:00.000Z") });
    expect(messages[1]).toMatchObject({ role: "assistant", content: "a", createdAt: Date.parse("2026-06-19T08:07:03.000Z") });
  });

  it("stamps the assistant reply with the turn end time", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-finished-at", text: "q", createdAt: "2026-09-24T02:20:00.000Z" },
      { event: "delta", chat_id: "t-finished-at", text: "答", createdAt: "2026-09-24T02:20:05.000Z" },
      { event: "stream_end", chat_id: "t-finished-at", text: "答案", createdAt: "2026-09-24T02:21:00.000Z" },
      { event: "turn_end", chat_id: "t-finished-at", createdAt: "2026-09-24T02:21:30.000Z" },
    ]);

    expect(messages[0]).toMatchObject({ role: "user", createdAt: Date.parse("2026-09-24T02:20:00.000Z") });
    expect(messages[1]).toMatchObject({ role: "assistant", content: "答案", createdAt: Date.parse("2026-09-24T02:21:30.000Z") });
  });

  it("prefers canonical transcript event times over stale session message times", () => {
    const messages = replayTranscriptToUiMessages(
      [
        { event: "user", chat_id: "t-session-time", text: "q", createdAt: "2026-06-23T10:00:00.000Z" },
        { event: "message", chat_id: "t-session-time", text: "a", createdAt: "2026-06-23T10:00:01.000Z" },
      ],
      {
        sessionMessages: [
          { role: "user", content: "q", timestamp: "2026-06-19T08:07:00.000Z" },
          { role: "assistant", content: "a", timestamp: "2026-06-19T08:07:03.000Z" },
        ],
      },
    );

    expect(messages[0]).toMatchObject({ role: "user", content: "q", createdAt: Date.parse("2026-06-23T10:00:00.000Z") });
    expect(messages[1]).toMatchObject({ role: "assistant", content: "a", createdAt: Date.parse("2026-06-23T10:00:01.000Z") });
  });

  it("augments replayed assistant markdown image text", () => {
    const messages = replayTranscriptToUiMessages(
      [
        { event: "user", chat_id: "t-img", text: "draw" },
        { event: "delta", chat_id: "t-img", text: "![Diagram](diagram.png)" },
        { event: "stream_end", chat_id: "t-img" },
      ],
      { augmentAssistantText: (text) => text.replace("diagram.png", "/api/media/sig/payload") },
    );

    expect(messages[1].content).toBe("![Diagram](/api/media/sig/payload)");
  });

  it("uses stream-end final text when present", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-img", text: "draw" },
      { event: "stream_end", chat_id: "t-img", text: "![Diagram](/api/media/sig/payload)" },
    ]);

    expect(messages[1].content).toBe("![Diagram](/api/media/sig/payload)");
  });

  it("replays delta stream-end followed by complete message as one assistant answer", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-dupe", text: "q" },
      { event: "delta", chat_id: "t-dupe", text: "hel" },
      { event: "stream_end", chat_id: "t-dupe" },
      { event: "message", chat_id: "t-dupe", text: "hello" },
      { event: "turn_end", chat_id: "t-dupe" },
    ]);

    const assistantMessages = messages.filter((message) => message.role === "assistant" && message.kind !== "trace");
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0].content).toBe("hello");
  });

  it.each([
    { kind: "progress", text: "" },
    { kind: "tool_hint", text: "  " },
  ])("ignores legacy empty $kind between stream end and final answer", ({ kind, text }) => {
    const answer = "zebra-A\nzebra-B";
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-im", text: "q" },
      { event: "delta", chat_id: "t-im", text: answer },
      { event: "stream_end", chat_id: "t-im" },
      { event: "message", chat_id: "t-im", kind, text, content: text },
      { event: "message", chat_id: "t-im", text: answer, latency_ms: 42 },
      { event: "turn_end", chat_id: "t-im" },
    ]);

    expect(messages).toMatchObject([
      { role: "user" },
      { role: "assistant", content: answer, latencyMs: 42 },
    ]);
  });

  it("suppresses redundant stream after assistant media delivery", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-img-delivery", text: "画一张图" },
      {
        event: "message",
        chat_id: "t-img-delivery",
        text: "图片已生成",
        media_urls: [{ url: "/api/media/x", name: "image.png" }],
      },
      { event: "message", chat_id: "t-img-delivery", kind: "tool_hint", text: "message()" },
      { event: "delta", chat_id: "t-img-delivery", text: "已发送" },
      { event: "stream_end", chat_id: "t-img-delivery" },
      { event: "turn_end", chat_id: "t-img-delivery" },
    ]);

    const assistantMessages = messages.filter((message) => message.role === "assistant" && message.kind !== "trace");
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]).toMatchObject({
      content: "图片已生成",
      media: [{ kind: "image", url: "/api/media/x", name: "image.png" }],
    });
    expect(messages.some((message) => message.kind === "trace")).toBe(false);
    expect(messages.map((message) => message.content)).not.toContain("已发送");
  });

  it("resumes transcript streaming after assistant media suppression reaches turn end", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-img-resume", text: "画一张图" },
      {
        event: "message",
        chat_id: "t-img-resume",
        text: "图片已生成",
        media_urls: [{ url: "/api/media/x", name: "image.png" }],
      },
      { event: "delta", chat_id: "t-img-resume", text: "冗余" },
      { event: "turn_end", chat_id: "t-img-resume" },
      { event: "user", chat_id: "t-img-resume", text: "继续" },
      { event: "delta", chat_id: "t-img-resume", text: "正常回答" },
      { event: "stream_end", chat_id: "t-img-resume" },
      { event: "turn_end", chat_id: "t-img-resume" },
    ]);

    const assistantMessages = messages.filter((message) => message.role === "assistant" && message.kind !== "trace");
    expect(assistantMessages.map((message) => message.content)).toEqual(["图片已生成", "正常回答"]);
    expect(messages.map((message) => message.content)).not.toContain("冗余");
  });

  it("does not suppress transcript streams after non-media complete assistant messages", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-non-media", text: "q" },
      { event: "message", chat_id: "t-non-media", text: "中间完整消息" },
      { event: "delta", chat_id: "t-non-media", text: "后续正常 stream" },
      { event: "stream_end", chat_id: "t-non-media" },
      { event: "turn_end", chat_id: "t-non-media" },
    ]);

    const assistantMessages = messages.filter((message) => message.role === "assistant" && message.kind !== "trace");
    expect(assistantMessages.map((message) => message.content)).toEqual(["中间完整消息", "后续正常 stream"]);
  });

  it("replays cron proactive messages as independent assistant messages after a stream", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-cron", text: "q" },
      { event: "delta", chat_id: "t-cron", text: "正在回答" },
      { event: "stream_end", chat_id: "t-cron", text: "正在回答" },
      {
        event: "message",
        chat_id: "t-cron",
        text: "定时任务结果",
        metadata: { proactiveDelivery: "cron", deliveryId: "cron-delivery-1" },
      },
      { event: "turn_end", chat_id: "t-cron" },
    ]);

    const assistantMessages = messages.filter((message) => message.role === "assistant" && message.kind !== "trace");
    expect(assistantMessages).toHaveLength(2);
    expect(assistantMessages[0]).toMatchObject({ content: "正在回答" });
    expect(assistantMessages[0]).not.toHaveProperty("isStreaming");
    expect(assistantMessages[1]).toMatchObject({ content: "定时任务结果" });
    expect(assistantMessages[1]).not.toHaveProperty("isStreaming");
    expect(assistantMessages[1].metadata).toEqual({
      proactiveDelivery: "cron", deliveryId: "cron-delivery-1", replayed: true,
    });
  });

  it("deduplicates retried scheduled deliveries while retaining identical later reports", () => {
    const delivery = (deliveryId: string) => ({ event: "message", chat_id: "t-cron",
      text: "暂无微信新消息", metadata: { proactiveDelivery: "cron", deliveryId } });
    const messages = replayTranscriptToUiMessages([
      delivery("cron:job:1000:1"), delivery("cron:job:1000:1"), delivery("cron:job:121000:1"),
    ]);
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.metadata.deliveryId)).toEqual([
      "cron:job:1000:1", "cron:job:121000:1",
    ]);
  });

  it("reports last_turn_closed only when the last user turn has a turn_end", () => {
    useDataDir();
    const key = "websocket:t-closed";
    appendAll(key, [
      { event: "user", chat_id: "t-closed", text: "q" },
      { event: "message", chat_id: "t-closed", text: "answer" },
    ]);
    expect(buildWebuiThreadResponse(key)).toMatchObject({ last_turn_closed: false });

    appendTranscriptObject(key, { event: "turn_end", chat_id: "t-closed" });
    expect(buildWebuiThreadResponse(key)).toMatchObject({ last_turn_closed: true });

    appendTranscriptObject(key, { event: "user", chat_id: "t-closed", text: "next q" });
    expect(buildWebuiThreadResponse(key)).toMatchObject({ last_turn_closed: false });
  });

  it("keeps automatic Goal continuation turns out of the visible user transcript", () => {
    useDataDir();
    const key = "websocket:t-goal-continuation";
    appendAll(key, [
      { event: "user", chat_id: "t-goal-continuation", text: "完成目标" },
      { event: "message", chat_id: "t-goal-continuation", text: "第一轮" },
      {
        event: "turn_end",
        chat_id: "t-goal-continuation",
        goal_id: "goal-1",
        goal_outcome: "active",
      },
      { event: "message", chat_id: "t-goal-continuation", text: "第二轮" },
      {
        event: "turn_end",
        chat_id: "t-goal-continuation",
        goal_id: "goal-1",
        goal_outcome: "completed",
      },
    ]);

    const response = buildWebuiThreadResponse(key);
    expect(response).toMatchObject({
      last_turn_goal_id: "goal-1",
      last_turn_goal_outcome: "completed",
    });
    expect(response?.messages.filter((message: Record<string, any>) => message.role === "user"))
      .toEqual([expect.objectContaining({ content: "完成目标" })]);
    expect(response?.messages.filter((message: Record<string, any>) => message.role === "assistant"))
      .toEqual([
        expect.objectContaining({ content: "第一轮" }),
        expect.objectContaining({ content: "第二轮" }),
      ]);
  });

  it("projects Goal outcome only from the final turn_end record", () => {
    useDataDir();
    const key = "websocket:t-latest-goal-outcome";
    appendAll(key, [
      { event: "user", chat_id: "t-latest-goal-outcome", text: "goal turn" },
      {
        event: "turn_end",
        chat_id: "t-latest-goal-outcome",
        goal_id: "goal-old",
        goal_outcome: "completed",
      },
      { event: "user", chat_id: "t-latest-goal-outcome", text: "ordinary turn" },
      { event: "turn_end", chat_id: "t-latest-goal-outcome" },
    ]);

    const response = buildWebuiThreadResponse(key);
    expect(response).not.toHaveProperty("last_turn_goal_id");
    expect(response).not.toHaveProperty("last_turn_goal_outcome");
  });

  it("replays stream-end text followed by revised complete message by replacing content", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-revised", text: "q" },
      { event: "delta", chat_id: "t-revised", text: "初稿" },
      { event: "stream_end", chat_id: "t-revised", text: "初稿" },
      { event: "message", chat_id: "t-revised", text: "最终稿" },
      { event: "turn_end", chat_id: "t-revised" },
    ]);

    const assistantMessages = messages.filter((message) => message.role === "assistant" && message.kind !== "trace");
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0].content).toBe("最终稿");
  });

  it("replays assistant structured media with file, image, and video kinds", () => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-media",
        text: "attachments ready",
        media: ["/tmp/deck.pptx", "/tmp/result.png", "/tmp/clip.mp4"],
        media_urls: [
          { url: "/api/media/sig/deck", name: "deck.pptx" },
          { url: "/api/media/sig/image", name: "result.png" },
          { url: "/api/media/sig/video", name: "clip.mp4" },
        ],
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0].media).toEqual([
      { kind: "file", url: "/api/media/sig/deck", name: "deck.pptx", path: "/tmp/deck.pptx" },
      { kind: "image", url: "/api/media/sig/image", name: "result.png", path: "/tmp/result.png" },
      { kind: "video", url: "/api/media/sig/video", name: "clip.mp4", path: "/tmp/clip.mp4" },
    ]);
  });

  it("augments replayed assistant media paths when signed media urls are missing", () => {
    const messages = replayTranscriptToUiMessages(
      [
        {
          event: "message",
          chat_id: "t-media-path",
          text: "deck ready",
          media: ["/tmp/deck.pptx"],
        },
      ],
      {
        augmentAssistantMedia: (paths) => paths.map((mediaPath) => ({
          url: "/api/media/sig/deck",
          name: path.basename(mediaPath),
          kind: "file",
          path: mediaPath,
        })),
      },
    );

    expect(messages).toHaveLength(1);
    expect(messages[0].media).toEqual([
      { kind: "file", url: "/api/media/sig/deck", name: "deck.pptx", path: "/tmp/deck.pptx" },
    ]);
  });

  it("creates a separate file-edit activity trace", () => {
    useDataDir();
    const key = "websocket:t-file";
    const edit = {
      version: 1,
      call_id: "call-write",
      tool: "write_file",
      path: "foo.txt",
      phase: "end",
      added: 2,
      deleted: 1,
      approximate: false,
      status: "done",
    };
    appendAll(key, [
      { event: "user", chat_id: "t-file", text: "edit" },
      { event: "message", chat_id: "t-file", text: 'write_file({"path":"foo.txt"})', kind: "tool_hint" },
      { event: "file_edit", chat_id: "t-file", edits: [edit] },
    ]);

    const messages = replayTranscriptToUiMessages(readTranscriptLines(key));

    expect(messages).toHaveLength(3);
    expect(messages[1].kind).toBe("trace");
    expect(messages[1].traces).toEqual(['write_file({"path":"foo.txt"})']);
    expect(messages[1]).not.toHaveProperty("fileEdits");
    expect(messages[2].kind).toBe("trace");
    expect(messages[2].traces).toEqual([]);
    expect(messages[2].fileEdits).toEqual([edit]);
    expect(messages[2].activitySegmentId).toBeTruthy();
    expect(messages[2].activitySegmentId).toBe(messages[1].activitySegmentId);
  });

  it("replays same-call file edit and later tool progress in one activity segment", () => {
    const edit = {
      version: 1,
      call_id: "call-write",
      tool: "write_file",
      path: "foo.txt",
      phase: "end",
      added: 1,
      deleted: 0,
      approximate: false,
      status: "done",
    };

    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-file-later-tool", text: "edit" },
      { event: "file_edit", chat_id: "t-file-later-tool", edits: [edit] },
      {
        event: "message",
        chat_id: "t-file-later-tool",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-write", name: "write_file", arguments: { path: "foo.txt" } }],
      },
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({ role: "tool", kind: "trace", content: "", traces: [], fileEdits: [edit] });
    expect(messages[2]).toMatchObject({
      role: "tool",
      kind: "trace",
      traces: ['write_file({"path": "foo.txt"})'],
      toolEvents: [{ phase: "end", call_id: "call-write", name: "write_file" }],
    });
    expect(messages[1].activitySegmentId).toBe(messages[2].activitySegmentId);
  });

  it("replays apply_patch arguments and multi-file rows under one UI call", () => {
    const patchInput = [
      "*** Begin Patch",
      "*** Update File: src/old.ts",
      "*** Move to: src/new.ts",
      "*** End Patch",
    ].join("\n");
    const edits = [
      { call_id: "provider-final", ui_tool_call_id: "ui-patch", tool: "apply_patch", path: "src/old.ts", phase: "end", status: "done" },
      { call_id: "provider-final", ui_tool_call_id: "ui-patch", tool: "apply_patch", path: "src/new.ts", phase: "end", status: "done" },
    ];
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        turn_id: "turn-patch",
        kind: "progress",
        tool_events: [{
          phase: "end",
          call_id: "provider-final",
          ui_tool_call_id: "ui-patch",
          name: "apply_patch",
          arguments: { input: patchInput },
          result: "Patch applied:\n- move src/old.ts -> src/new.ts",
        }],
      },
      { event: "file_edit", turn_id: "turn-patch", edits },
    ]);

    const toolMessage = messages.find((message) => message.toolEvents);
    const fileMessage = messages.find((message) => message.fileEdits);
    expect(toolMessage?.toolEvents).toEqual([
      expect.objectContaining({
        name: "apply_patch",
        arguments: { input: patchInput },
        result: "Patch applied:\n- move src/old.ts -> src/new.ts",
      }),
    ]);
    expect(fileMessage?.fileEdits).toEqual(edits);
    expect(fileMessage?.activitySegmentId).toBe(toolMessage?.activitySegmentId);
  });

  it("replays file edit rows with an earlier tool progress segment", () => {
    const startEdit = {
      version: 1,
      call_id: "call-edit",
      tool: "edit_file",
      path: "foo.txt",
      phase: "start",
      added: 2,
      deleted: 1,
      approximate: true,
      status: "editing",
    };
    const endEdit = {
      ...startEdit,
      phase: "end",
      approximate: false,
      status: "done",
    };

    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-file-earlier-tool",
        kind: "progress",
        tool_events: [{ phase: "start", call_id: "call-edit", name: "edit_file", arguments: { path: "foo.txt" } }],
      },
      { event: "file_edit", chat_id: "t-file-earlier-tool", edits: [startEdit] },
      { event: "file_edit", chat_id: "t-file-earlier-tool", edits: [endEdit] },
      {
        event: "message",
        chat_id: "t-file-earlier-tool",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-edit", name: "edit_file", arguments: { path: "foo.txt" } }],
      },
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: "tool",
      kind: "trace",
      traces: ['edit_file({"path": "foo.txt"})'],
      toolEvents: [{ phase: "end", call_id: "call-edit", name: "edit_file" }],
    });
    expect(messages[1]).toMatchObject({ role: "tool", kind: "trace", content: "", traces: [], fileEdits: [endEdit] });
    expect(messages[0].activitySegmentId).toBe(messages[1].activitySegmentId);
  });

  it("keeps unrelated or untracked file edits in separate rows within one turn activity segment", () => {
    const noCallMessages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-file-untracked", text: "edit" },
      {
        event: "file_edit",
        chat_id: "t-file-untracked",
        edits: [{ version: 1, tool: "write_file", path: "foo.txt", phase: "end", status: "done" }],
      },
      {
        event: "message",
        chat_id: "t-file-untracked",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-write", name: "write_file", arguments: { path: "foo.txt" } }],
      },
    ]);
    const noCallFileEdit = noCallMessages.find((message) => message.fileEdits);
    const noCallToolTrace = noCallMessages.find((message) => message.toolEvents);

    expect(noCallFileEdit?.activitySegmentId).toBeTruthy();
    expect(noCallToolTrace?.activitySegmentId).toBeTruthy();
    expect(noCallFileEdit?.activitySegmentId).toBe(noCallToolTrace?.activitySegmentId);

    const differentCallMessages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-file-different-call", text: "edit" },
      {
        event: "file_edit",
        chat_id: "t-file-different-call",
        edits: [{ version: 1, call_id: "call-file", tool: "write_file", path: "bar.txt", phase: "end", status: "done" }],
      },
      {
        event: "message",
        chat_id: "t-file-different-call",
        kind: "progress",
        tool_events: [{ phase: "end", call_id: "call-tool", name: "write_file", arguments: { path: "bar.txt" } }],
      },
    ]);
    const differentCallFileEdit = differentCallMessages.find((message) => message.fileEdits);
    const differentCallToolTrace = differentCallMessages.find((message) => message.toolEvents);

    expect(differentCallFileEdit?.activitySegmentId).toBeTruthy();
    expect(differentCallToolTrace?.activitySegmentId).toBeTruthy();
    expect(differentCallFileEdit?.activitySegmentId).toBe(differentCallToolTrace?.activitySegmentId);
  });

  it("dedupes tool trace lines while merging finish events after start events", () => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-tool",
        text: 'exec({"cmd":"ls"})',
        kind: "tool_hint",
        tool_events: [{ phase: "start", call_id: "call-exec", name: "exec", arguments: { cmd: "ls" } }],
      },
      {
        event: "message",
        chat_id: "t-tool",
        text: "",
        kind: "progress",
        tool_events: [
          { phase: "end", call_id: "call-exec", name: "exec", arguments: { cmd: "ls" }, result: "ok" },
          { phase: "end", call_id: "call-read", name: "read_file", arguments: { path: "notes.md" }, result: "done" },
        ],
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0].traces).toEqual(['exec({"cmd": "ls"})', 'read_file({"path": "notes.md"})']);
    expect(messages[0].toolEvents[0].phase).toBe("end");
    expect(messages[0].toolEvents[0].call_id).toBe("call-exec");
  });

  it("finalizes pending activity progress when replay reaches turn_end", () => {
    const messages = replayTranscriptToUiMessages([
      { event: "user", chat_id: "t-turn-end-progress", text: "edit" },
      {
        event: "message",
        chat_id: "t-turn-end-progress",
        kind: "progress",
        tool_events: [{ phase: "start", call_id: "call-read", name: "read_file", arguments: { path: "README.md" } }],
      },
      {
        event: "file_edit",
        chat_id: "t-turn-end-progress",
        edits: [{ version: 1, call_id: "call-edit", tool: "edit_file", path: "README.md", phase: "start", status: "editing" }],
      },
      {
        event: "message",
        chat_id: "t-turn-end-progress",
        kind: "progress",
        tool_events: [{ phase: "error", call_id: "call-error", name: "failing_tool", error: "failed" }],
      },
      {
        event: "file_edit",
        chat_id: "t-turn-end-progress",
        edits: [{ version: 1, call_id: "call-edit-error", tool: "edit_file", path: "BROKEN.md", phase: "error", status: "error" }],
      },
      { event: "turn_end", chat_id: "t-turn-end-progress" },
    ]);

    const toolTrace = messages.find((message) => message.toolEvents);
    const fileEditTrace = messages.find((message) => message.fileEdits);
    const errorToolTrace = messages.find((message) => message.toolEvents?.some((event: Record<string, unknown>) => event.call_id === "call-error"));
    const errorFileEditTrace = messages.find((message) => message.fileEdits?.some((edit: Record<string, unknown>) => edit.call_id === "call-edit-error"));
    expect(toolTrace?.toolEvents[0]).toMatchObject({ call_id: "call-read", phase: "end" });
    expect(fileEditTrace?.fileEdits[0]).toMatchObject({ call_id: "call-edit", phase: "end", status: "done" });
    expect(errorToolTrace?.toolEvents[0]).toMatchObject({ call_id: "call-error", phase: "error" });
    expect(errorFileEditTrace?.fileEdits[0]).toMatchObject({ call_id: "call-edit-error", phase: "error", status: "error" });
  });

  it("keeps tool phase updates when the trace text is deduped", () => {
    const args = { path: "notes.md" };
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-tool",
        text: "",
        kind: "tool_hint",
        tool_events: [{ phase: "start", call_id: "call-read", name: "read_file", arguments: args }],
      },
      {
        event: "message",
        chat_id: "t-tool",
        text: "",
        kind: "progress",
        tool_events: [
          {
            phase: "error",
            call_id: "call-read",
            name: "read_file",
            arguments: args,
            error: "Error: file not found",
          },
        ],
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0].traces).toEqual(['read_file({"path": "notes.md"})']);
    expect(messages[0].toolEvents[0].phase).toBe("error");
    expect(messages[0].toolEvents[0].error).toBe("Error: file not found");
  });

  it("preserves decoded Windows errors while replaying transcript tool events", () => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "message",
        chat_id: "t-windows-error",
        kind: "progress",
        tool_events: [{
          phase: "error",
          call_id: "call-windows",
          name: "exec",
          arguments: { command: "node" },
          error: WINDOWS_COMMAND_ERROR,
        }],
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0].toolEvents[0].error).toBe(WINDOWS_COMMAND_ERROR);
  });

  it("merges file-edit progress after interleaved activity", () => {
    useDataDir();
    const key = "websocket:t-file-progress";
    appendAll(key, [
      { event: "user", chat_id: "t-file-progress", text: "edit" },
      { event: "message", chat_id: "t-file-progress", text: 'write_file({"path":"foo.txt"})', kind: "tool_hint" },
      {
        event: "file_edit",
        chat_id: "t-file-progress",
        edits: [
          {
            version: 1,
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "start",
            added: 12,
            deleted: 0,
            approximate: true,
            status: "editing",
          },
        ],
      },
      { event: "message", chat_id: "t-file-progress", text: "still working", kind: "progress" },
      {
        event: "file_edit",
        chat_id: "t-file-progress",
        edits: [
          {
            version: 1,
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "end",
            added: 30,
            deleted: 0,
            approximate: false,
            status: "done",
          },
        ],
      },
    ]);

    const fileEditMessages = replayTranscriptToUiMessages(readTranscriptLines(key)).filter((message) => message.fileEdits);

    expect(fileEditMessages).toHaveLength(1);
    expect(fileEditMessages[0].fileEdits).toEqual([
      {
        version: 1,
        call_id: "call-write",
        tool: "write_file",
        path: "foo.txt",
        phase: "end",
        added: 30,
        deleted: 0,
        approximate: false,
        status: "done",
      },
    ]);
  });

  it("upgrades a pending file-edit placeholder when the path arrives", () => {
    useDataDir();
    const key = "websocket:t-file-pending";
    appendAll(key, [
      { event: "user", chat_id: "t-file-pending", text: "write" },
      {
        event: "file_edit",
        chat_id: "t-file-pending",
        edits: [
          {
            version: 1,
            call_id: "call-write",
            tool: "write_file",
            path: "",
            phase: "start",
            added: 1,
            deleted: 0,
            approximate: true,
            status: "editing",
            pending: true,
          },
        ],
      },
      {
        event: "file_edit",
        chat_id: "t-file-pending",
        edits: [
          {
            version: 1,
            call_id: "call-write",
            tool: "write_file",
            path: "foo.txt",
            phase: "start",
            added: 12,
            deleted: 0,
            approximate: true,
            status: "editing",
          },
        ],
      },
    ]);

    const fileEditMessages = replayTranscriptToUiMessages(readTranscriptLines(key)).filter((message) => message.fileEdits);

    expect(fileEditMessages).toHaveLength(1);
    expect(fileEditMessages[0].fileEdits).toEqual([
      {
        version: 1,
        call_id: "call-write",
        tool: "write_file",
        path: "foo.txt",
        phase: "start",
        added: 12,
        deleted: 0,
        approximate: true,
        status: "editing",
      },
    ]);
  });

  it("uses UI call identity for file phases without merging separate invocations", () => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "file_edit",
        turn_id: "turn-ui",
        edits: [{
          call_id: "stream-id",
          ui_tool_call_id: "ui-1",
          tool: "apply_patch",
          path: "src/a.ts",
          absolute_path: "/workspace/src/a.ts",
          phase: "start",
          status: "editing",
          added: 20,
          approximate: true,
        }],
      },
      {
        event: "file_edit",
        turn_id: "turn-ui",
        edits: [
          {
            call_id: "provider-final",
            ui_tool_call_id: "ui-1",
            tool: "apply_patch",
            path: "src/a.ts",
            absolute_path: "/workspace/src/a.ts",
            phase: "end",
            status: "done",
            added: 487,
            approximate: false,
          },
          {
            call_id: "provider-final",
            ui_tool_call_id: "ui-1",
            tool: "apply_patch",
            path: "src/b.ts",
            absolute_path: "/workspace/src/b.ts",
            phase: "end",
            status: "done",
            added: 5,
          },
        ],
      },
      {
        event: "file_edit",
        turn_id: "turn-ui",
        edits: [{
          call_id: "stream-id",
          ui_tool_call_id: "ui-1",
          tool: "apply_patch",
          path: "src/a.ts",
          absolute_path: "/workspace/src/a.ts",
          phase: "start",
          status: "editing",
          added: 1,
          approximate: true,
        }],
      },
      {
        event: "file_edit",
        turn_id: "turn-ui",
        edits: [{
          call_id: "provider-final",
          ui_tool_call_id: "ui-2",
          tool: "apply_patch",
          path: "src/a.ts",
          absolute_path: "/workspace/src/a.ts",
          phase: "end",
          status: "done",
          added: 2,
        }],
      },
    ]);

    const fileRows = messages.filter((message) => message.fileEdits);
    expect(fileRows).toHaveLength(2);
    expect(fileRows[0].turnId).toBe("turn-ui");
    expect(fileRows[0].fileEdits).toHaveLength(2);
    expect(fileRows[0].fileEdits[0]).toMatchObject({ phase: "end", status: "done", added: 487, approximate: false });
    expect(fileRows[1].fileEdits).toEqual([expect.objectContaining({ ui_tool_call_id: "ui-2", added: 2 })]);
  });

  it("replays unchanged file edit terminals without changing their call identity", () => {
    const messages = replayTranscriptToUiMessages([
      {
        event: "file_edit",
        turn_id: "turn-noop",
        edits: [{
          call_id: "call-noop",
          ui_tool_call_id: "ui-noop",
          tool: "edit_file",
          path: "src/same.ts",
          absolute_path: "/workspace/src/same.ts",
          phase: "start",
          status: "editing",
          added: 1,
          approximate: true,
        }],
      },
      {
        event: "file_edit",
        turn_id: "turn-noop",
        edits: [{
          call_id: "call-noop",
          ui_tool_call_id: "ui-noop",
          tool: "edit_file",
          path: "src/same.ts",
          absolute_path: "/workspace/src/same.ts",
          phase: "end",
          status: "done",
          added: 0,
          deleted: 0,
          approximate: false,
          unchanged: true,
        }],
      },
    ]);

    const fileRows = messages.filter((message) => message.fileEdits);
    expect(fileRows).toHaveLength(1);
    expect(fileRows[0].turnId).toBe("turn-noop");
    expect(fileRows[0].fileEdits).toEqual([
      expect.objectContaining({
        call_id: "call-noop",
        ui_tool_call_id: "ui-noop",
        phase: "end",
        status: "done",
        unchanged: true,
      }),
    ]);
  });

  it("partitions automatic Goal continuation activity by turn id", () => {
    const lines = [
      { event: "user", turn_id: "turn-a", text: "完成目标" },
      { event: "reasoning_delta", turn_id: "turn-a", text: "第一轮" },
      { event: "turn_end", turn_id: "turn-a" },
      { event: "reasoning_delta", turn_id: "turn-b", text: "第二轮" },
      { event: "turn_end", turn_id: "turn-a" },
      { event: "reasoning_delta", turn_id: "turn-b", text: "继续" },
      {
        event: "file_edit",
        turn_id: "turn-b",
        edits: [{ call_id: "call-b", ui_tool_call_id: "ui-b", tool: "write_file", path: "b.ts", phase: "start", status: "editing" }],
      },
    ];

    const messages = replayTranscriptToUiMessages(lines);
    const turnBReasoning = messages.filter((message) => message.turnId === "turn-b" && message.reasoning);
    const turnBFile = messages.find((message) => message.turnId === "turn-b" && message.fileEdits);
    expect(turnBReasoning).toHaveLength(1);
    expect(turnBReasoning[0].reasoning).toBe("第二轮继续");
    expect(turnBFile?.fileEdits[0]).toMatchObject({ phase: "start", status: "editing" });
    expect(lastTranscriptTurnState(lines)).toEqual({ last_turn_id: "turn-b", last_turn_closed: false });
  });

  it("ignores unseen cancellation terminals when deriving the latest turn", () => {
    const lines = [
      { event: "reasoning_delta", turn_id: "turn-a", text: "work" },
      { event: "turn_end", turn_id: "turn-a" },
      { event: "file_edit", turn_id: "turn-old", cancellation_terminal: true, edits: [] },
      { event: "turn_end", turn_id: "turn-command" },
    ];

    expect(lastTranscriptTurnState(lines)).toEqual({ last_turn_id: "turn-command", last_turn_closed: true });
  });

  it("keeps a new file-edit row after reasoning in order within one activity segment", () => {
    useDataDir();
    const key = "websocket:t-file-order";
    appendAll(key, [
      { event: "user", chat_id: "t-file-order", text: "edit" },
      {
        event: "file_edit",
        chat_id: "t-file-order",
        edits: [
          {
            version: 1,
            call_id: "call-one",
            tool: "write_file",
            path: "one.txt",
            phase: "start",
            added: 10,
            deleted: 0,
            approximate: true,
            status: "editing",
          },
        ],
      },
      { event: "reasoning_delta", chat_id: "t-file-order", text: "Check next." },
      { event: "reasoning_end", chat_id: "t-file-order" },
      {
        event: "file_edit",
        chat_id: "t-file-order",
        edits: [
          {
            version: 1,
            call_id: "call-two",
            tool: "write_file",
            path: "two.txt",
            phase: "start",
            added: 20,
            deleted: 0,
            approximate: true,
            status: "editing",
          },
        ],
      },
    ]);

    const messages = replayTranscriptToUiMessages(readTranscriptLines(key));

    expect(messages.slice(1).map((message) => (message.fileEdits ? message.fileEdits[0].path : message.reasoning))).toEqual([
      "one.txt",
      "Check next.",
      "two.txt",
    ]);
    const fileEditSegments = messages.filter((message) => message.fileEdits).map((message) => message.activitySegmentId);
    expect(fileEditSegments).toHaveLength(2);
    expect(fileEditSegments[0]).toBe(fileEditSegments[1]);
  });

  it("builds the persisted WebUI thread response schema", () => {
    useDataDir();
    const key = "websocket:t3";
    appendTranscriptObject(key, { event: "user", chat_id: "t3", text: "x" });

    const response = buildWebuiThreadResponse(key, { augmentUserMedia: null });

    expect(response).not.toBeNull();
    expect(response?.schemaVersion).toBe(WEBUI_TRANSCRIPT_SCHEMA_VERSION);
    expect(response?.sessionKey).toBe(key);
    expect(response?.messages).toHaveLength(1);
  });

  it("filters the TUI history by the root Turn source while GUI remains complete", () => {
    useDataDir();
    const key = "websocket:t-surface";
    appendAll(key, [
      {
        event: "user",
        chat_id: "t-surface",
        turn_id: "turn-tui",
        text: "TUI question",
        client_request_id: "11111111-1111-4111-8111-111111111111",
        source: { kind: "tui", channel: "websocket" },
      },
      {
        event: "message",
        chat_id: "t-surface",
        turn_id: "turn-tui",
        text: "TUI answer",
        source: { kind: "gui", channel: "websocket" },
      },
      { event: "turn_end", chat_id: "t-surface", turn_id: "turn-tui" },
      {
        event: "user",
        chat_id: "t-surface",
        turn_id: "turn-gui",
        text: "GUI question",
        source: { kind: "gui", channel: "websocket" },
      },
      { event: "message", chat_id: "t-surface", turn_id: "turn-gui", text: "GUI answer" },
      { event: "turn_end", chat_id: "t-surface", turn_id: "turn-gui" },
      { event: "user", chat_id: "t-surface", turn_id: "turn-legacy", text: "legacy question" },
      { event: "message", chat_id: "t-surface", turn_id: "turn-legacy", text: "legacy answer" },
      { event: "turn_end", chat_id: "t-surface", turn_id: "turn-legacy" },
    ]);

    const gui = buildWebuiThreadResponse(key, { surface: "gui", augmentUserMedia: null });
    const tui = buildWebuiThreadResponse(key, { surface: "tui", augmentUserMedia: null });

    expect(gui?.messages.map((message: Record<string, any>) => message.content)).toEqual([
      "TUI question",
      "TUI answer",
      "GUI question",
      "GUI answer",
      "legacy question",
      "legacy answer",
    ]);
    expect(tui?.messages.map((message: Record<string, any>) => message.content)).toEqual([
      "TUI question",
      "TUI answer",
    ]);
    expect(tui?.messages[0]).toMatchObject({
      client_request_id: "11111111-1111-4111-8111-111111111111",
      turnId: "turn-tui",
    });
  });

  it("replays complete assistant text written by stream_end without subscribers", async () => {
    useDataDir();
    const channel = new WebSocketChannel({}, new MessageBus());

    await channel.sendDelta("t-nosub", "hel", { streamId: "s1" });
    await channel.sendDelta("t-nosub", "lo", { streamId: "s1", streamEnd: true });

    const response = buildWebuiThreadResponse("websocket:t-nosub", { augmentUserMedia: null });

    expect(response?.messages).toHaveLength(1);
    expect(response?.messages[0]).toMatchObject({ role: "assistant", content: "hello" });
  });
});
