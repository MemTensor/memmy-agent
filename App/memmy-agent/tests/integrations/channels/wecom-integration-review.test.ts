import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type WebSocket from "ws";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/config/loader.js";
import { MessageBus, OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { createChannelAdmin } from "../../../src/entrypoints/frontend-bridge/channels-api.js";
import { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { WecomChannel } from "../../../src/integrations/channels/providers/wecom/channel.js";

// Load the writer across the backend's separate TypeScript project boundary.
const { patchChannelConfigInMemmyConfig } = await vi.importActual<{
  patchChannelConfigInMemmyConfig(name: string, patch: Record<string, unknown>, configPath: string): Promise<void>;
}>(path.resolve(import.meta.dirname, "../../../../backend/src/infrastructure/memmy-config/index.ts"));

// Exercise the real connector and runtime, replacing only the external socket.
class Peer extends EventEmitter {
  readyState = 1;
  frames: Array<{ cmd: string; headers: { req_id: string }; body: any }> = [];
  constructor() { super(); queueMicrotask(() => this.emit("open")); }
  send(raw: string, callback?: (error?: Error) => void): void {
    const frame = JSON.parse(raw);
    this.frames.push(frame);
    const body = frame.cmd === "aibot_upload_media_init" ? { upload_id: "upload" }
      : frame.cmd === "aibot_upload_media_finish" ? { media_id: "media" } : undefined;
    queueMicrotask(() => {
      callback?.();
      this.emit("message", Buffer.from(JSON.stringify({ headers: frame.headers, errcode: 0, body })));
    });
  }
  terminate(): void { this.readyState = 3; this.emit("close"); }
  close(): void { this.terminate(); }
  receive(id: string, chatType = "single"): void {
    this.emit("message", Buffer.from(JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: id }, body: {
      msgid: id, chattype: chatType, chatid: "group", from: { userid: "employee" }, msgtype: "text", text: { content: id },
    } })));
  }
}
let root: string;
const channels: WecomChannel[] = [];
const managers: ChannelManager[] = [];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wecom-integration-review-"));
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
  vi.stubEnv("MEMMY_CONFIG", path.join(root, "config.json"));
});
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stopAll();
  for (const channel of channels.splice(0)) await channel.stop();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
function transport(bus = new MessageBus(), config: Record<string, unknown> = {}, fetcher?: typeof fetch) {
  let peer!: Peer;
  const channel = new WecomChannel({ botId: "bot", secret: "secret", allowFrom: ["employee"], ...config }, bus, {
    dataDir: root, fetch: fetcher, createWebSocket: () => (peer = new Peer()) as unknown as WebSocket,
  });
  channels.push(channel);
  return { channel, peer: () => peer, bus };
}

describe("WeCom full runtime integration review", () => {
  it("loads desktop-written credentials into the runtime and reports authenticated status without secrets", async () => {
    const configPath = path.join(root, "config.json");
    await patchChannelConfigInMemmyConfig("wecom", { enabled: true, botId: "bot", secret: "secret", allowFrom: ["employee"] }, configPath);
    const manager = new ChannelManager(loadConfig(configPath), new MessageBus());
    managers.push(manager);
    const section = manager.channelSection("wecom");
    assert(section);
    expect(section).toMatchObject({ enabled: true, botId: "bot", secret: "secret" });
    const target = transport(manager.bus, section);
    vi.spyOn(manager, "buildChannel").mockReturnValue(target.channel);
    const admin = createChannelAdmin(manager, { loadChannelSection: () => section });
    expect(await admin.configure("wecom")).toEqual({ status: "connected", running: true });
    expect(target.peer().frames[0]).toMatchObject({ cmd: "aibot_subscribe", body: { bot_id: "bot", secret: "secret" } });
    expect((await admin.status()).connections).toContainEqual(expect.objectContaining({ provider: "wecom", status: "connected" }));
    expect(JSON.stringify(await admin.status())).not.toContain("secret");
    await patchChannelConfigInMemmyConfig("wecom", { enabled: false }, configPath);
    expect(new ChannelManager(loadConfig(configPath), new MessageBus()).channelSection("wecom")?.enabled).toBe(false);
    await admin.stop("wecom");
    expect(target.peer().readyState).toBe(3);
    expect(manager.channelSection("wecom")).toMatchObject({ enabled: false, botId: "bot", secret: "secret" });
    expect((await admin.status()).connections.some(connection => connection.provider === "wecom")).toBe(false);
    await admin.stop("wecom");
    expect((await admin.status()).connections.some(connection => connection.provider === "wecom")).toBe(false);
  });

  it("clears enabled runtime state when reloading disabled channel configuration", async () => {
    const manager = new ChannelManager({ channels: { wecom: { enabled: true, botId: "bot", secret: "secret" } } }, new MessageBus());
    managers.push(manager);
    const target = transport(manager.bus);
    vi.spyOn(manager, "buildChannel").mockReturnValue(target.channel);
    await manager.configureChannel("wecom", { enabled: true, botId: "bot", secret: "secret" });
    const admin = createChannelAdmin(manager, { loadChannelSection: () => ({ enabled: false, botId: "bot", secret: "secret" }) });
    expect(await admin.configure("wecom")).toEqual({ status: "disabled", running: false });
    expect((await admin.status()).connections.some(connection => connection.provider === "wecom")).toBe(false);
  });

  it("uses channel records for QR, cancellation, disconnect and cleared credentials", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { scode: "code", auth_url: "https://work.weixin.qq.com/test" } }))
      .mockResolvedValueOnce(Response.json({ data: { status: "success", bot_info: { botid: "scanned-bot", secret: "scanned-secret" } } }));
    const manager = new ChannelManager({ channels: {} }, new MessageBus()); managers.push(manager);
    const target = transport(manager.bus, { enabled: false, botId: "", secret: "", allowFrom: [] }, fetcher);
    const build = vi.spyOn(manager, "buildChannel").mockReturnValue(target.channel);
    const admin = createChannelAdmin(manager, { loadChannelSection: () => null });
    const pending = await admin.wecomLogin("start");
    expect(pending.status).toBe("pendingQr");
    expect((await admin.status()).connections).toEqual([]);
    const [connected, concurrent] = await Promise.all([
      admin.wecomLogin("poll", pending.pollToken),
      admin.wecomLogin("poll", pending.pollToken),
    ]);
    expect(concurrent).toEqual(connected);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(connected.status).toBe("connected");
    expect(JSON.stringify(connected)).not.toContain("scanned-secret");
    expect((await admin.status()).connections).toContainEqual(expect.objectContaining({ provider: "wecom", status: "connected", running: true }));
    expect((loadConfig().channels as any).wecom).toMatchObject({ enabled: true, botId: "scanned-bot", secret: "scanned-secret", allowFrom: ["*"] });
    await admin.wecomLogin("cancel");
    expect(target.channel.isRunning).toBe(true);
    expect((await admin.wecomLogin("poll", pending.pollToken)).status).toBe("expired");
    expect(build).toHaveBeenCalledOnce();
    target.peer().receive("after-login");
    expect((await manager.bus.consumeInbound()).content).toBe("after-login");
    await admin.wecomLogin("disconnect");
    expect((await admin.status()).connections).toEqual([]);
    expect(manager.getChannel("wecom")).toBeNull();
    expect((loadConfig().channels as any).wecom).toBeUndefined();
  });

  it("removes a stopped record immediately while replacement QR generation is still pending", async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve; }));
    const manager = new ChannelManager({ channels: {} }, new MessageBus()); managers.push(manager);
    const target = transport(manager.bus, {}, fetcher);
    vi.spyOn(manager, "buildChannel").mockReturnValue(target.channel);
    await manager.configureChannel("wecom", { enabled: true, botId: "bot", secret: "secret" });
    const admin = createChannelAdmin(manager);
    const pending = admin.wecomLogin("start");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect((await admin.status()).connections).toEqual([]);
    finish(Response.json({ data: { scode: "new", auth_url: "https://work.weixin.qq.com/test" } }));
    await pending;
    await admin.wecomLogin("cancel");
  });

  it("discards a successful QR result received after cancellation", async () => {
    let finish!: (value: Response) => void;
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { scode: "code", auth_url: "https://work.weixin.qq.com/test" } }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const manager = new ChannelManager({ channels: {} }, new MessageBus()); managers.push(manager);
    const target = transport(manager.bus, { enabled: false, botId: "", secret: "" }, fetcher);
    vi.spyOn(manager, "buildChannel").mockReturnValue(target.channel);
    const admin = createChannelAdmin(manager, { loadChannelSection: () => null });
    const pending = await admin.wecomLogin("start");
    const polling = admin.wecomLogin("poll", pending.pollToken);
    await admin.wecomLogin("cancel");
    finish(Response.json({ data: { status: "success", bot_info: { botid: "late", secret: "late" } } }));
    expect((await polling).status).toBe("expired");
    expect((await admin.status()).connections).toEqual([]);
    expect((loadConfig().channels as any).wecom).toBeUndefined();
    expect(target.channel.isRunning).toBe(false);
  });

  it("discards a superseded QR start after a manual connection has taken over", async () => {
    let finish!: (value: Response) => void;
    const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve; }));
    const { channel } = transport(undefined, {}, fetcher);
    const pending = channel.connect();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await channel.connect({ botId: "manual-bot", secret: "manual-secret" });
    finish(Response.json({ data: { scode: "late", auth_url: "https://work.weixin.qq.com/late" } }));
    expect((await pending).status).toBe("expired");
    expect(channel.connection?.status).toBe("connected");
    expect(channel.config.botId).toBe("manual-bot");
  });

  it.each([{ botId: "partial" }, { secret: "partial" }, { botId: " ", secret: "secret" }])("validates manual credentials: %j", async input => {
    const target = transport();
    await expect(target.channel.connect(input)).rejects.toThrow(/botId|botSecret/);
    expect(target.channel.connection).toBeUndefined();
    expect((loadConfig().channels as any).wecom).toBeUndefined();
  });

  it("reports reconnection from the transport record rather than guessing from config", async () => {
    const target = transport(); await target.channel.start();
    target.peer().terminate();
    expect(target.channel.connection).toMatchObject({ status: "restarting", running: false });
    await target.channel.disconnect();
    expect(target.channel.connection).toBeUndefined();
  });

  it("delivers queued replies when WeCom is the first channel enabled after startup", async () => {
    const bus = new MessageBus();
    const manager = new ChannelManager({ channels: {} }, bus); managers.push(manager);
    await manager.startAll();
    const target = transport(bus);
    vi.spyOn(manager, "buildChannel").mockReturnValue(target.channel);
    await manager.configureChannel("wecom", { enabled: true, botId: "bot", secret: "secret" });
    await bus.publishOutbound(new OutboundMessage({ channel: "wecom", chatId: "employee", content: "queued reply" }));
    await vi.waitFor(() => expect(target.peer().frames).toContainEqual(expect.objectContaining({ cmd: "aibot_send_msg" })));
  });

  it("keeps distinct streams in the same group out of each other's callback", async () => {
    const bus = new MessageBus();
    const manager = new ChannelManager({ channels: {} }, bus);
    const first = new OutboundMessage({ channel: "wecom", chatId: "group", content: "first", metadata: { streamDelta: true, streamId: "turn-1", wecomReqId: "request-1" } });
    const second = new OutboundMessage({ channel: "wecom", chatId: "group", content: "second", metadata: { streamDelta: true, streamId: "turn-2", wecomReqId: "request-2" } });
    await bus.publishOutbound(second);
    const [combined, pending] = manager.coalesceStreamDeltas(first);
    expect(combined.content).toBe("first");
    expect(pending).toEqual([second]);
  });

  it("routes direct/group messages and finishes long Unicode replies against the original callback", async () => {
    const target = transport(); await target.channel.start();
    target.peer().receive("first", "group");
    const first = await target.bus.consumeInbound();
    expect(first.chatId).toBe("group");
    expect(first.metadata).toMatchObject({ wantsStream: true, message_id: "first", chatType: "group" });
    target.peer().receive("newer", "group");
    await target.bus.consumeInbound();
    target.peer().receive("direct");
    expect((await target.bus.consumeInbound()).chatId).toBe("employee");
    const metadata = { ...first.metadata, streamId: "turn-1" };
    const text = "你好🌱".repeat(2200);
    await target.channel.sendDelta("group", text.slice(0, 400), metadata);
    await target.channel.sendDelta("group", text.slice(400), { ...metadata, streamEnd: true });
    const replies = target.peer().frames.filter(frame => frame.body.msgtype === "stream");
    expect(replies.every(frame => frame.headers.req_id === "first")).toBe(true);
    expect(replies[0]!.body.stream.finish).toBe(false);
    const finals = replies.filter(frame => frame.body.stream.finish);
    expect(finals.map(frame => frame.body.stream.content).join("")).toBe(text);
    expect(finals.every(frame => Array.from(frame.body.stream.content).length <= 5000)).toBe(true);
    const file = path.join(root, "report.txt"); fs.writeFileSync(file, "attachment content");
    await target.channel.send(new OutboundMessage({ channel: "wecom", chatId: "group", content: "", media: [file], metadata: { ...first.metadata, turnId: "attachment-turn" } }));
    expect(target.peer().frames.at(-1)).toMatchObject({ cmd: "aibot_respond_msg", headers: { req_id: "first" }, body: { msgtype: "file", file: { media_id: "media" } } });
  });
});
