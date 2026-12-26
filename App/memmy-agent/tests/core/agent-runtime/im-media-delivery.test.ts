import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { Config } from "../../../src/config/schema.js";
import { LLMResponse, ToolCallRequest } from "../../../src/providers/base.js";
import { GuiTranscriptMirror } from "../../../src/entrypoints/frontend-bridge/gui-transcript-sync.js";
import { toGuiChatId } from "../../../src/entrypoints/frontend-bridge/gui-session-projection.js";
import { readTranscriptLines } from "../../../src/entrypoints/frontend-bridge/transcript.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function runDelivery(mode: "same" | "other" | "failed" | "error" = "same") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "im-media-delivery-")));
  roots.push(root);
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
  const file = path.join(root, "media", "sun.png");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "fixture image");
  let calls = 0;
  const provider = {
    generation: { maxTokens: 100 }, getDefaultModel: () => "test-model",
    chat: vi.fn(async (args: any) => {
      if (++calls === 1) return new LLMResponse({ content: null, finishReason: "tool_calls",
        toolCalls: [new ToolCallRequest({ id: "send-image", name: "message", arguments: {
          content: "Here is the image", media: [file], ...(mode === "other" ? { channel: "dingtalk", chat_id: "other" } : {}),
        } })] });
      if (mode === "error") return new LLMResponse({ content: "Provider unavailable", finishReason: "error", errorCategory: "quota_exhausted" });
      await args.onContentDelta?.("Image sent.");
      return new LLMResponse({ content: "Image sent." });
    }),
  };
  const agent = new AgentLoop({ provider, workspace: root, model: "test-model", contextWindowTokens: 64_000,
    sessionDir: path.join(root, "sessions"),
    config: new Config({ fileMemory: { enabled: false }, memmyMemory: { enabled: false }, tools: { mcpServers: {} } }),
  });
  agent.guiTranscriptMirror = new GuiTranscriptMirror(agent.sessions, root);
  const send = vi.fn(async () => { if (mode === "failed") throw Error("delivery rejected"); });
  const stream = vi.fn(async () => undefined);
  const end = vi.fn(async () => undefined);
  const response = await agent.processDirect("Draw a green sun", { channel: "wecom", chatId: "chat", sessionKey: "wecom:chat",
    onStream: stream, onStreamEnd: end, messageSendCallback: send });
  const transcript = readTranscriptLines(`websocket:${toGuiChatId("wecom:chat")}`);
  return { agent, file, response, transcript, send, stream, end };
}

it("mirrors an IM attachment into desktop history without streaming a second reply", async () => {
  const { agent, file, response, transcript, send, stream } = await runDelivery();
  expect(send).toHaveBeenCalledOnce();
  expect(stream).not.toHaveBeenCalled();
  expect(response).toBeNull();
  expect(transcript.findLast(row => row.event === "message" && !row.kind)).toMatchObject({ text: "Image sent.", media_paths: [file] });
  expect(agent.sessions.reload("wecom:chat")?.messages.at(-1)).toMatchObject({ role: "assistant", media: [file] });
  const websocket = new WebSocketChannel({}, new MessageBus(), { sessionManager: agent.sessions, workspacePath: agent.workspace });
  const payload = vi.spyOn(websocket as any, "sendTurnPayload").mockResolvedValue(undefined);
  const final = transcript.findLast(row => row.event === "message" && !row.kind)!;
  await websocket.consumeTranscriptRecord(final, "wecom:chat");
  expect(payload.mock.calls[0]?.[1]).toMatchObject({ media_urls: [{ name: "sun.png", url: expect.stringMatching(/^\/api\/media\//) }] });
  const url = (payload.mock.calls[0]![1] as any).media_urls[0].url as string;
  const [signature, encoded] = url.slice("/api/media/".length).split("/");
  const image = websocket.handleMediaFetch(signature!, encoded!);
  expect(image.status).toBe(200);
  expect(String(image.body)).toBe("fixture image");
  (websocket as any).apiTokens.set("fixture", Date.now() / 1000 + 60);
  const key = `websocket:${toGuiChatId("wecom:chat")}`;
  const history = websocket.handleSessionMessages({ path: `/?token=fixture`, headers: {} }, key);
  expect(history.status).toBe(200);
  expect(JSON.parse(String(history.body)).messages.at(-1)).toMatchObject({ media_urls: [{ name: "sun.png", url: expect.stringMatching(/^\/api\/media\//) }] });
});

it.each(["other", "failed"] as const)("keeps normal replies for %s delivery and does not mirror its attachments", async mode => {
  const { response, transcript, stream } = await runDelivery(mode);
  expect(stream).toHaveBeenCalledWith("Image sent.");
  expect(response?.content).toBe("Image sent.");
  expect(transcript.some(row => row.media_paths?.length)).toBe(false);
});

it("does not hide a provider error after sending an attachment", async () => {
  const { response } = await runDelivery("error");
  expect(response?.metadata.modelErrorCategory).toBe("quota_exhausted");
});
