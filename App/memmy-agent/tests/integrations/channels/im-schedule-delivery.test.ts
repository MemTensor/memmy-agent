import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboundMessage, MessageBus, type OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { SessionManager } from "../../../src/core/session/manager.js";
import { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { BaseChannel } from "../../../src/integrations/channels/runtime/base-channel.js";
import { ImSessionRouter } from "../../../src/integrations/channels/runtime/session-router.js";
import { outboundMessage } from "../../../src/integrations/channels/runtime/stream-delivery.js";

describe("MemMate main schedule delivery to the channel owner", () => {
  let root: string;
  let sessions: SessionManager;
  let manager: ChannelManager;
  let account: string;
  const send = vi.fn<(message: OutboundMessage) => Promise<void>>();

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "schedule-delivery-"));
    vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
    sessions = new SessionManager(path.join(root, "sessions"));
    account = "account-a";
    manager = new ChannelManager({}, new MessageBus(), { sessionManager: sessions, imAccountId: () => account });
    send.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function register(name: string) {
    const channel = new BaseChannel(name, { allowFrom: ["*"] }, manager.bus);
    channel.running = true;
    channel.send = send;
    manager.register(channel);
    return channel;
  }

  // Ported from im-agent-router.test.ts at 736b9c212.
  it("pushes to the WeChat owner after receiving a message and rebinds without a live session", async () => {
    const create = () => new ImSessionRouter(sessions, Date.now, undefined, () => account);
    const router = create();
    const deliver = vi.fn(async () => undefined);
    await expect(router.sendToOwner("wechat", "report", deliver)).rejects.toThrow(
      "No message from you has been received by the bot in WeChat, so the push recipient is unknown. Send the bot a message in WeChat first.",
    );
    const message = new InboundMessage({ channel: "weixin", chatId: "wx-user", content: "hi", metadata: { contextToken: "ctx-1" } });
    await router.route(message, send);
    await router.sendToOwner("wechat", "report", deliver);
    expect(deliver).toHaveBeenCalledWith({
      provider: "wechat", chatId: "wx-user", conversationId: "wx-user", text: "report", metadata: { contextToken: "ctx-1" },
    });
    sessions.delete(message.sessionKey);
    await create().sendToOwner("wechat", "again", deliver);
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: "wx-user", text: "again" }));
    account = "";
    await expect(router.sendToOwner("wechat", "blocked", deliver)).rejects.toThrow("IM router owner changed");
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["telegram", "Telegram"], ["discord", "Discord"], ["imessage", "iMessage"], ["wechat", "WeChat"],
    ["feishu", "Feishu"], ["dingtalk", "DingTalk"], ["wecom", "WeCom"],
  ])("names %s when the bot has not received a message yet", async (provider, label) => {
    register(provider === "wechat" ? "weixin" : provider);
    await expect(manager.pushScheduleResult(provider, "summary")).rejects.toThrow(
      `No message from you has been received by the bot in ${label}, so the push recipient is unknown. Send the bot a message in ${label} first.`,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("distinguishes an unavailable router, missing owner and disconnected connector in that order", async () => {
    await expect(new ChannelManager({}, new MessageBus()).pushScheduleResult("wechat", "report"))
      .rejects.toThrow("The IM service has not started yet.");
    await expect(manager.pushScheduleResult("wechat", "report")).rejects.toThrow("push recipient is unknown");
    const channel = register("weixin");
    await channel.handleMessage({ senderId: "a", chatId: "wx", content: "hi" });
    channel.running = false;
    await expect(manager.pushScheduleResult("wechat", "report")).rejects.toThrow("wechat is not connected");
    const restarted = new ChannelManager({}, new MessageBus(), { sessionManager: sessions, imAccountId: () => account });
    await expect(restarted.pushScheduleResult("wechat", "report")).rejects.toThrow("wechat is not connected");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps connector routing metadata out of the agent message and uses it for the push", async () => {
    const channel = register("weixin");
    await channel.handleMessage({
      senderId: "sender", chatId: "runtime-chat", content: "hello", metadata: { message_id: "m-1" },
      imRoute: { chatId: "wx-user", threadKey: "topic", metadata: { contextToken: "ctx-1" } },
    });
    const inbound = await manager.bus.consumeInbound();
    expect(inbound.chatId).toBe("runtime-chat");
    expect(inbound.metadata).not.toHaveProperty("contextToken");
    await manager.pushScheduleResult("wechat", "summary");
    expect(outboundMessage(send.mock.calls[0][0])).toMatchObject({
      provider: "wechat", chatId: "wx-user", metadata: { contextToken: "ctx-1" }, threadKey: "topic",
    });
  });

  it("sends once to the latest group topic without replying to an old message", async () => {
    const telegram = register("telegram");
    await telegram.handleMessage({ senderId: "a", chatId: "first", content: "hi", isDm: true });
    await telegram.handleMessage({ senderId: "b", chatId: "second", content: "hi", isDm: true });
    await telegram.handleMessage({ senderId: "c", chatId: "group", content: "hi", isDm: false,
      metadata: { message_id: "old", message_thread_id: 7, chatType: "supergroup" } });
    await telegram.handleMessage({ senderId: "c", chatId: "group", content: "new topic", isDm: false,
      metadata: { message_id: "new", message_thread_id: 8, chatType: "supergroup" } });
    expect(await manager.pushScheduleResult("telegram", "summary")).toBe("delivered");
    expect(send).toHaveBeenCalledOnce();
    expect(outboundMessage(send.mock.calls[0][0])).toMatchObject({
      provider: "telegram", chatId: "group", threadKey: "8", text: "summary",
      replyToMessageId: undefined, metadata: { chatType: "supergroup" },
    });
    account = "account-b";
    await expect(manager.pushScheduleResult("telegram", "other")).rejects.toThrow("push recipient is unknown");
    expect(send).toHaveBeenCalledOnce();
  });
});
