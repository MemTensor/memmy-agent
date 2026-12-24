import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type InboundMessage, OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { MessageBus } from "../../../src/core/runtime-messages/queue.js";
import { WecomChannel, WecomConfig } from "../../../src/integrations/channels/providers/wecom/channel.js";
const fixture = vi.hoisted(() => ({ instances: [] as any[] }));
vi.mock("../../../src/integrations/channels/providers/wecom/connector.js", async importOriginal => {
  const original = await importOriginal<any>();
  return { ...original, WecomConnector: class {
    running = true;
    send = vi.fn(async () => {});
    stream = vi.fn(async () => {});
    constructor(readonly config: any, readonly inbound: any, _fetch: any, readonly options: any) { fixture.instances.push(this); }
    async start() { this.options.onStatus("connected"); }
    async stop() { this.running = false; }
  } };
});
let root: string;
const channels: WecomChannel[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "wecom-adapter-")); });
afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.stop();
  fs.rmSync(root, { recursive: true, force: true });
  fixture.instances.length = 0; vi.useRealTimers();
});
async function channel() {
  const value = new WecomChannel(new WecomConfig({ botId: "bot", secret: "secret", allowFrom: ["*"] }), new MessageBus(), { dataDir: root });
  channels.push(value); await value.start(); return value;
}
const message = () => new OutboundMessage({ channel: "wecom", chatId: "user", content: "private reply", metadata: { wecomReqId: "request", wecomCallbackAt: Date.now() } });
describe("WeCom runtime adapter", () => {
  it("uses authenticated status and preserves the incoming callback identity", async () => {
    const current = await channel(); const transport = fixture.instances[0]; const commit = vi.fn();
    const route = vi.fn(async (message: InboundMessage) => message);
    current.routeInbound = route;
    await transport.inbound({ chatId: "user", senderId: "user", text: "hello", messageId: "message", metadata: { wecomReqId: "request", chatType: "single" } }, undefined, { isCurrent: () => true, commit });
    expect((await current.bus.consumeInbound()).metadata).toMatchObject({ wecomReqId: "request", message_id: "message", wantsStream: true });
    expect(route).toHaveBeenCalledWith(expect.anything(), true, expect.objectContaining({
      chatId: "user", metadata: { wecomReqId: "request", chatType: "single" },
    }));
    expect(commit).toHaveBeenCalledOnce();
    transport.options.onStatus("restarting", "disconnected");
    expect(current.running).toBe(false); expect(current.lastError).toBe("disconnected");
  });
  it("sends a schedule to the last group proactively even with a saved callback", async () => {
    const current = await channel();
    const transport = fixture.instances[0];
    const push = new OutboundMessage({ channel: "wecom", chatId: "group", content: "scheduled report",
      metadata: { wecomProactive: true, botId: "bot", chatType: "group", wecomReqId: "last-callback", wecomCallbackAt: Date.now() } });
    await current.send(push);
    expect(transport.send).toHaveBeenCalledOnce();
    expect(transport.send.mock.calls[0][0]).toMatchObject({
      chatId: "group", wecomProactive: true, metadata: { botId: "bot", chatType: "group" },
    });
    expect(transport.stream).not.toHaveBeenCalled();
    push.metadata.botId = "previous-bot";
    await expect(current.send(push)).rejects.toThrow("WeCom push belongs to a different bot");
    expect(transport.send).toHaveBeenCalledOnce();
  });

  it("acknowledges only after Memmy accepts the inbound message", async () => {
    const current = await channel();
    let finish!: () => void;
    const admitted = vi.spyOn(current, "handleMessage").mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const commit = vi.fn();
    const receiving = fixture.instances[0].inbound({ chatId: "user", senderId: "user", text: "hello", metadata: {} }, undefined, { isCurrent: () => true, commit });
    await vi.waitFor(() => expect(admitted).toHaveBeenCalledOnce());
    expect(commit).not.toHaveBeenCalled();
    finish(); await receiving;
    expect(commit).toHaveBeenCalledOnce();
  });

  it("retains the final while offline and resumes it when the socket reconnects", async () => {
    const current = await channel(); const transport = fixture.instances[0];
    transport.stream.mockRejectedValueOnce(Error("offline"));
    await expect(current.send(message())).rejects.toThrow("offline");
    expect(current.lastError).toBe("offline");
    transport.options.onStatus("connected");
    await vi.waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(2));
    expect(transport.stream.mock.calls[1][0].text).toBe("private reply");
  });
  it("restores encrypted pending replies after a runtime restart", async () => {
    const current = await channel(); fixture.instances[0].stream.mockRejectedValueOnce(Error("offline"));
    await expect(current.send(message())).rejects.toThrow("offline");
    const directory = path.join(root, "im-channels", "wecom-replies");
    for (const file of (fs.readdirSync(directory, { recursive: true }) as string[]).filter(file => file.endsWith(".local.bin"))) {
      expect(fs.readFileSync(path.join(directory, file)).includes(Buffer.from("private reply"))).toBe(false);
    }
    await current.stop(); await channel();
    await vi.waitFor(() => expect(fixture.instances[1].stream).toHaveBeenCalledOnce());
  });
  it("combines deltas and finishes the same cumulative stream", async () => {
    const current = await channel(); const metadata = { streamId: "turn", wecomReqId: "request" };
    await current.sendDelta("user", "first", metadata);
    await current.sendDelta("user", " second", { ...metadata, streamEnd: true });
    const calls = fixture.instances[0].stream.mock.calls;
    expect(calls[0]).toEqual([expect.objectContaining({ text: "first" }), expect.any(String), false]);
    expect(calls[1]).toEqual([expect.objectContaining({ text: "first second" }), calls[0][1], true]);
  });
  it("does not turn an uncertain tool send into an automatic retry", async () => {
    const current = await channel(); fixture.instances[0].send.mockRejectedValueOnce(Error("unknown"));
    await expect(current.send(new OutboundMessage({ channel: "wecom", chatId: "user", content: "tool push" }))).rejects.toThrow("unknown");
    fixture.instances[0].options.onStatus("connected"); expect(fixture.instances[0].send).toHaveBeenCalledOnce();
  });
  it("retries only unwritten checkpoint failures at 250, 1000 and 3000ms", async () => {
    vi.useFakeTimers();
    const { WecomReplyWriteError } = await import("../../../src/integrations/channels/providers/wecom/connector.js");
    const current = await channel(); const stream = fixture.instances[0].stream;
    stream.mockRejectedValue(new WecomReplyWriteError(Error("disk full")));
    await expect(current.send(message())).rejects.toThrow("disk full");
    await vi.advanceTimersByTimeAsync(249); expect(stream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(stream).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000); expect(stream).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3000); expect(stream).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000); expect(stream).toHaveBeenCalledTimes(4);
  });
});
