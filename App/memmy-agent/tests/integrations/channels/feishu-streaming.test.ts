import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { MessageBus } from "../../../src/core/runtime-messages/queue.js";
import { FeishuChannel, FeishuConfig, FeishuStreamBuffer } from "../../../src/integrations/channels/providers/feishu/channel.js";

function currentSeconds(): number {
  return Date.now() / 1000;
}

function response(success = true, data: Record<string, any> = {}): any {
  return {
    success: vi.fn(() => success),
    data,
    code: success ? 0 : 99999,
    msg: success ? "ok" : "error",
    get_log_id: vi.fn(() => "log1"),
  };
}

function createCardResponse(cardId = "card_stream_001"): any {
  return response(true, { card_id: cardId });
}

function sendResponse(messageId = "om_stream_001"): any {
  return response(true, { message_id: messageId });
}

function mockClient(): any {
  const cardElement = {
    content: vi.fn(() => response(true)),
  };
  return {
    cardkit: {
      v1: {
        card: {
          create: vi.fn(() => createCardResponse()),
          settings: vi.fn(() => response(true)),
        },
        cardElement,
        card_element: cardElement,
      },
    },
    im: {
      v1: {
        message: {
          create: vi.fn(() => sendResponse()),
          reply: vi.fn(() => response(true)),
        },
      },
    },
  };
}

function makeChannel(streaming = true, replyToMessage = false): FeishuChannel {
  const channel = new FeishuChannel(
    new FeishuConfig({
      enabled: true,
      appId: "cli_test",
      appSecret: "secret",
      allowFrom: ["*"],
      streaming,
      replyToMessage,
    }),
    new MessageBus(),
  );
  channel.client = mockClient();
  channel.loop = null;
  return channel;
}

function streamBuf(init: Partial<FeishuStreamBuffer>): FeishuStreamBuffer {
  return new FeishuStreamBuffer(init);
}

describe("Feishu Streaming Config", () => {
  it("streaming default true", () => {
    expect(new FeishuConfig().streaming).toBe(true);
  });

  it("supports streaming when enabled", () => {
    expect(makeChannel(true).supportsStreaming).toBe(true);
  });

  it("supports streaming disabled", () => {
    expect(makeChannel(false).supportsStreaming).toBe(false);
  });
});

describe("Create Streaming Card", () => {
  it("returns card id on success", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.create.mockReturnValue(createCardResponse("card_123"));
    channel.client.im.v1.message.create.mockReturnValue(sendResponse());

    const result = channel.createStreamingCardSync("chat_id", "oc_chat1");

    expect(result).toBe("card_123");
    expect(channel.client.cardkit.v1.card.create).toHaveBeenCalledOnce();
    expect(channel.client.im.v1.message.create).toHaveBeenCalledOnce();
  });

  it("returns none on failure", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.create.mockReturnValue(response(false));
    expect(channel.createStreamingCardSync("chat_id", "oc_chat1")).toBeNull();
  });

  it("returns none on exception", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.create.mockImplementation(() => {
      throw new Error("network");
    });
    expect(channel.createStreamingCardSync("chat_id", "oc_chat1")).toBeNull();
  });

  it("returns none when card send fails", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.create.mockReturnValue(createCardResponse("card_123"));
    channel.client.im.v1.message.create.mockReturnValue(response(false));
    expect(channel.createStreamingCardSync("chat_id", "oc_chat1")).toBeNull();
  });
});

describe("Close Streaming Mode", () => {
  it("returns true on success", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.settings.mockReturnValue(response(true));
    expect(channel.closeStreamingModeSync("card_1", 10)).toBe(true);
  });

  it("returns false on failure", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.settings.mockReturnValue(response(false));
    expect(channel.closeStreamingModeSync("card_1", 10)).toBe(false);
  });

  it("returns false on exception", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card.settings.mockImplementation(() => {
      throw new Error("err");
    });
    expect(channel.closeStreamingModeSync("card_1", 10)).toBe(false);
  });
});

describe("Stream Update Text", () => {
  it("returns true on success", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card_element.content.mockReturnValue(response(true));
    expect(channel.streamUpdateTextSync("card_1", "hello", 1)).toBe(true);
  });

  it("returns false on failure", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card_element.content.mockReturnValue(response(false));
    expect(channel.streamUpdateTextSync("card_1", "hello", 1)).toBe(false);
  });

  it("returns false on exception", () => {
    const channel = makeChannel();
    channel.client.cardkit.v1.card_element.content.mockImplementation(() => {
      throw new Error("err");
    });
    expect(channel.streamUpdateTextSync("card_1", "hello", 1)).toBe(false);
  });
});





describe("Send Message Returns Id", () => {
  it("returns message id on success", () => {
    const channel = makeChannel();
    channel.client.im.v1.message.create.mockReturnValue(sendResponse("om_abc"));
    expect(channel.sendMessageSync("chat_id", "oc_chat1", "text", '{"text":"hi"}')).toBe("om_abc");
  });

  it("returns none on failure", () => {
    const channel = makeChannel();
    channel.client.im.v1.message.create.mockReturnValue(response(false));
    expect(channel.sendMessageSync("chat_id", "oc_chat1", "text", '{"text":"hi"}')).toBeNull();
  });
});

const deliveryChannels: FeishuChannel[] = [];
afterEach(async () => { for (const channel of deliveryChannels.splice(0)) await channel.stop(); vi.useRealTimers(); });
function deliveryChannel() {
  const channel = makeChannel(); channel.running = true; deliveryChannels.push(channel);
  const api = channel.client.im.v1.message;
  api.reply.mockImplementation(async () => sendResponse("reply-id"));
  api.patch = vi.fn(async () => response());
  return { channel, api };
}
describe("MemMate Feishu stream delivery", () => {
  it("edits the same message using cumulative text and flushes the final snapshot", async () => {
    const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "hello", { streamId: "turn" });
    await channel.sendDelta("oc_chat", " world", { streamId: "turn", streamEnd: true });
    expect(api.create).toHaveBeenCalledOnce(); expect(api.patch).toHaveBeenCalledOnce();
    expect(api.patch.mock.calls[0][0].path.message_id).toBe("om_stream_001");
    expect(api.patch.mock.calls[0][0].data.content).toContain("hello world");
  });
  it("coalesces intermediate snapshots at the upstream 700ms interval", async () => {
    vi.useFakeTimers(); const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "one", { streamId: "turn" });
    await channel.sendDelta("oc_chat", " two", { streamId: "turn" });
    expect(api.patch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(700);
    expect(api.patch).toHaveBeenCalledOnce();
    expect(api.patch.mock.calls[0][0].data.content).toContain("one two");
  });
  it("keeps separate turns and incoming topic replies isolated", async () => {
    const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "one", { streamId: "first", message_id: "incoming-1", thread_id: "topic" });
    await channel.sendDelta("oc_chat", "two", { streamId: "second", message_id: "incoming-2", thread_id: "topic" });
    expect(api.reply.mock.calls.map((call: any[]) => call[0].path.message_id)).toEqual(["incoming-1", "incoming-2"]);
    expect(api.reply.mock.calls[0][0].data.reply_in_thread).toBe(true);
  });
  it("splits an oversized final into upstream 20000-character messages", async () => {
    const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "x".repeat(20001), { streamId: "turn", streamEnd: true });
    expect(api.create).toHaveBeenCalledTimes(2);
  });
  it("falls back to a final send after a rejected final edit, as MemMate does", async () => {
    const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "first", { streamId: "turn" });
    api.patch.mockRejectedValue(Error("edit failed"));
    await channel.sendDelta("oc_chat", " final", { streamId: "turn", streamEnd: true });
    expect(api.patch).toHaveBeenCalledOnce(); expect(api.create).toHaveBeenCalledTimes(2);
  });
  it("propagates an uncertain initial create without a second send", async () => {
    const { channel, api } = deliveryChannel(); api.create.mockRejectedValue(Error("network timeout"));
    await expect(channel.sendDelta("oc_chat", "first", { streamId: "turn" })).rejects.toThrow("network timeout");
    expect(api.create).toHaveBeenCalledOnce();
  });
  it("does not send an empty stream end or empty delta", async () => {
    const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "", { streamId: "turn" });
    await channel.sendDelta("oc_chat", "", { streamId: "turn", streamEnd: true });
    expect(api.create).not.toHaveBeenCalled(); expect(api.patch).not.toHaveBeenCalled();
  });
  it("cancels scheduled updates when the channel stops", async () => {
    vi.useFakeTimers(); const { channel, api } = deliveryChannel();
    await channel.sendDelta("oc_chat", "one", { streamId: "turn" });
    await channel.sendDelta("oc_chat", " two", { streamId: "turn" });
    await channel.stop(); await vi.advanceTimersByTimeAsync(700);
    expect(api.patch).not.toHaveBeenCalled();
    await expect(channel.sendDelta("oc_chat", "late", { streamId: "turn" })).rejects.toThrow("not connected");
  });
});
