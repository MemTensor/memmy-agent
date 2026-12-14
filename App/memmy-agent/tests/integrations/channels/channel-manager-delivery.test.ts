import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { BaseChannel } from "../../../src/integrations/channels/runtime/base-channel.js";
import { MessageBus, OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { PendingImReplies } from "../../../src/integrations/channels/runtime/pending-replies.js";
import { RuntimeStreamDelivery } from "../../../src/integrations/channels/runtime/stream-delivery.js";

describe("MemMate channel delivery boundary", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "memmy-im-recovery-"));
    vi.stubEnv("MEMMY_AGENT_DATA_DIR", directory);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });
  const reply = (metadata = { streamId: "turn-1" }) => new OutboundMessage({ channel: "discord", chatId: "recipient", content: "private final reply", metadata });
  const setup = () => {
    const manager = new ChannelManager(new MessageBus());
    const channel = new BaseChannel("discord", { token: "first-account" });
    channel.running = true; manager.register(channel);
    return { manager, channel };
  };
  it.each(["telegram", "discord", "feishu", "dingtalk", "wecom", "weixin", "imessage"])("does not immediately replay an uncertain %s send", async name => {
    const manager = new ChannelManager({ channels: { sendMaxRetries: 10 } }, new MessageBus());
    const channel = new BaseChannel(name); channel.send = vi.fn().mockRejectedValue(Error("delivery unconfirmed"));
    await manager.sendWithRetry(channel, new OutboundMessage({ channel: name, chatId: "recipient", content: "hello" }));
    expect(channel.send).toHaveBeenCalledOnce();
    expect(channel.lastError).toBe("delivery unconfirmed");
  });
  it("propagates direct tool failures instead of reporting successful delivery", async () => {
    const manager = new ChannelManager(new MessageBus()); const channel = new BaseChannel("wecom");
    channel.send = vi.fn().mockRejectedValue(Error("delivery unconfirmed")); manager.register(channel);
    await expect(manager.dispatch(new OutboundMessage({ channel: "wecom", chatId: "recipient", content: "hello" }))).rejects.toThrow("delivery unconfirmed");
    expect(channel.send).toHaveBeenCalledOnce();
  });
  it("keeps the outbound dispatcher usable after another channel fails", async () => {
    const manager = new ChannelManager(new MessageBus()); const failed = new BaseChannel("feishu"); const next = new BaseChannel("discord");
    failed.send = vi.fn().mockRejectedValue(Error("offline")); next.send = vi.fn().mockResolvedValue(undefined);
    await manager.sendWithRetry(failed, new OutboundMessage({ channel: "feishu", chatId: "first", content: "hello" }));
    await manager.sendWithRetry(next, new OutboundMessage({ channel: "discord", chatId: "second", content: "world" }));
    expect(next.send).toHaveBeenCalledOnce();
  });
  it("retries a failed final reply on the next runtime update and removes the receipt after success", async () => {
    const { manager, channel } = setup();
    channel.send = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
    const message = reply();
    await manager.sendWithRetry(channel, message);
    expect(new PendingImReplies().list()).toHaveLength(1);
    const end = Object.assign(Error("test dispatcher complete"), { name: "AbortError" });
    vi.spyOn(manager.bus, "consumeOutbound").mockResolvedValueOnce(new OutboundMessage({ channel: "unused", content: "next event" })).mockRejectedValueOnce(end);
    await expect(manager.dispatchOutbound()).rejects.toBe(end);
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(channel.send).toHaveBeenLastCalledWith(expect.objectContaining({ content: message.content }));
    expect(channel.lastError).toBeNull();
    expect(new PendingImReplies().list()).toEqual([]);
  });
  it("restores encrypted pending replies after restart", async () => {
    const first = setup(); first.channel.send = vi.fn().mockRejectedValue(Error("offline"));
    await first.manager.sendWithRetry(first.channel, reply());
    const bytes = readFileSync(path.join(directory, "im-channels", "pending-replies.local.bin"));
    expect(bytes.includes(Buffer.from("private final reply"))).toBe(false);
    const second = setup(); second.channel.send = vi.fn().mockResolvedValue(undefined);
    await (second.manager as any).retryPendingReplies();
    expect(second.channel.send).toHaveBeenCalledOnce();
    expect(new PendingImReplies().list()).toEqual([]);
  });
  it("does not restore a previous bot's replies into replacement credentials", async () => {
    const first = setup(); first.channel.send = vi.fn().mockRejectedValue(Error("offline"));
    await first.manager.sendWithRetry(first.channel, reply());
    const second = setup(); second.channel.config.token = "replacement-account"; second.channel.send = vi.fn();
    await (second.manager as any).retryPendingReplies();
    expect(second.channel.send).not.toHaveBeenCalled();
    expect(new PendingImReplies().list()).toEqual([]);
  });
  it("retries a complete stream snapshot without appending its final delta twice", async () => {
    const { manager, channel } = setup();
    const connector = { stream: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined), send: vi.fn().mockRejectedValue(Error("offline")), stop: vi.fn() };
    const runtime = new RuntimeStreamDelivery(connector, () => {}, () => {});
    channel.sendDelta = (chatId, content, metadata) => runtime.delta(new OutboundMessage({ channel: "discord", chatId, content, metadata }));
    channel.deliveryRetryMessage = message => runtime.retryMessage(message);
    await manager.sendWithRetry(channel, new OutboundMessage({ channel: "discord", chatId: "recipient", content: "hello ", metadata: { streamDelta: true, streamId: "turn-1" } }));
    await manager.sendWithRetry(channel, new OutboundMessage({ channel: "discord", chatId: "recipient", content: "world", metadata: { streamEnd: true, streamId: "turn-1" } }));
    expect(new PendingImReplies().list()[0].message.content).toBe("hello world");
    await (manager as any).retryPendingReplies();
    expect(connector.stream).toHaveBeenLastCalledWith(expect.objectContaining({ text: "hello world" }), expect.any(String), true);
    expect(new PendingImReplies().list()).toEqual([]);
    runtime.stop();
  });
  it("never replays progress or intermediate deltas as standalone replies", async () => {
    const { manager, channel } = setup();
    channel.send = vi.fn().mockRejectedValue(Error("offline"));
    channel.sendDelta = vi.fn().mockRejectedValue(Error("offline"));
    for (const metadata of [{ streamId: "turn-1", agentProgress: true }, { streamId: "turn-1", streamDelta: true }]) {
      await manager.sendWithRetry(channel, reply(metadata));
    }
    expect(new PendingImReplies().list()).toEqual([]);
  });
  it("preserves an unreadable queue and reports the storage failure", async () => {
    const folder = path.join(directory, "im-channels"); mkdirSync(folder);
    const file = path.join(folder, "pending-replies.local.bin"); writeFileSync(file, "corrupt");
    const { manager, channel } = setup(); channel.send = vi.fn();
    await (manager as any).retryPendingReplies();
    expect(channel.send).not.toHaveBeenCalled();
    expect(channel.lastError).toContain("could not be read");
    expect(readFileSync(file, "utf8")).toBe("corrupt");
  });
});
