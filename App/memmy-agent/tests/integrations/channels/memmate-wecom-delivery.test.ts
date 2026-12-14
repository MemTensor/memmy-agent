// Connector regression cases copied from ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d.
import { createCipheriv } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WecomConnector } from "../../../src/integrations/channels/providers/wecom/connector.js";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));

const servers: WebSocketServer[] = [], connectors: Array<{ stop(): Promise<void> }> = [];
const directories: string[] = [];
afterEach(async () => {
  for (const connector of connectors.splice(0)) await connector.stop();
  for (const server of servers.splice(0)) { for (const client of server.clients) client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.useRealTimers();
});

async function transport(ack?: (frame: any) => Record<string, unknown> | null) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 }); servers.push(server);
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address(); if (typeof address === "string" || !address) throw Error("No loopback address");
  const frames: any[] = [];
  let peer!: WebSocket;
  server.on("connection", socket => {
    peer = socket;
    socket.on("message", raw => {
      const frame = JSON.parse(raw.toString()); frames.push(frame);
      const override = ack?.(frame); if (override === null) return;
      const body = frame.cmd === "aibot_upload_media_init" ? { upload_id: "upload" } : frame.cmd === "aibot_upload_media_finish" ? { media_id: "media" } : undefined;
      socket.send(JSON.stringify({ headers: frame.headers, errcode: 0, ...(body ? { body } : {}), ...override }));
    });
  });
  return { frames, socket: () => peer, createWebSocket: () => new WebSocket(`ws://127.0.0.1:${address.port}`) };
}
const callback = (id = "message", text = "hello") => ({ cmd: "aibot_msg_callback", headers: { req_id: "request-" + id }, body: {
  msgid: id, aibotid: "bot", chattype: "single", from: { userid: "employee" }, msgtype: "text", text: { content: text }
} });


describe("MemMate WeCom delivery parity", () => {
it("authenticates, receives, sends and finishes cumulative stream snapshots over the same callback", async () => {
    const mock = await transport(); const inbound: any[] = [];
    const connector = new WecomConnector({ botId: "bot", botSecret: "fixture-secret" }, async message => { inbound.push(message); }, fetch, mock);
    connectors.push(connector); await connector.start();
    expect(mock.frames[0]).toMatchObject({ cmd: "aibot_subscribe", body: { bot_id: "bot", secret: "fixture-secret" } });
    mock.socket().send(JSON.stringify(callback()));
    await vi.waitFor(() => expect(inbound).toHaveLength(1));
    expect(inbound[0]).toMatchObject({ provider: "wecom", chatId: "employee", text: "hello", metadata: { wecomReqId: "request-message" } });
    const message = { provider: "wecom" as const, chatId: "employee", metadata: inbound[0].metadata, text: "reply" };
    await connector.send(message);
    await connector.stream({ ...message, text: "partial" }, "turn", false);
    await connector.stream({ ...message, text: "final reply" }, "turn", true);
    const streams = mock.frames.filter(frame => frame.body?.msgtype === "stream");
    expect(streams).toHaveLength(2);
    expect(streams[0].body.stream).toMatchObject({ finish: false, content: "partial" });
    expect(streams[1].body.stream).toMatchObject({ id: streams[0].body.stream.id, finish: true, content: "final reply" });
    expect(mock.frames.filter(frame => frame.cmd === "aibot_respond_msg").every(frame => frame.headers.req_id === "request-message")).toBe(true);
    expect(JSON.stringify(inbound)).not.toContain("fixture-secret");
  });
it("keeps a displaced bot stopped instead of fighting another device", async () => {
    const mock = await transport(); const statuses: any[] = [];
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async () => {}, fetch, { ...mock, onStatus: (...args) => statuses.push(args) });
    connectors.push(connector); await connector.start();
    mock.socket().send(JSON.stringify({ cmd: "aibot_event_callback", headers: { req_id: "kick" }, body: { event: { eventtype: "disconnected_event" } } }));
    await vi.waitFor(() => expect(connector.running).toBe(false));
    await new Promise(resolve => setTimeout(resolve, 1150));
    expect(mock.frames.filter(frame => frame.cmd === "aibot_subscribe")).toHaveLength(1);
    expect(statuses.at(-1)).toEqual(["error", expect.stringContaining("another device")]);
  });
it("rejects bad credentials and does not expose them in failures", async () => {
    const mock = await transport(() => ({ errcode: 40014, errmsg: "fixture-secret rejected" }));
    const connector = new WecomConnector({ botId: "bot", botSecret: "fixture-secret" }, async () => {}, fetch, mock);
    connectors.push(connector); await expect(connector.start()).rejects.toThrow("WeCom bot authentication failed. Check Bot ID and Secret.");
    expect(connector.running).toBe(false);
  });
it("reconnects after a network close and keeps later inbound messages usable", async () => {
    const mock = await transport(); const inbound: any[] = [];
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async message => { inbound.push(message); }, fetch, mock);
    connectors.push(connector); await connector.start(); mock.socket().terminate();
    await vi.waitFor(() => expect(mock.frames.filter(frame => frame.cmd === "aibot_subscribe")).toHaveLength(2), { timeout: 2500 });
    mock.socket().send(JSON.stringify(callback("second")));
    await vi.waitFor(() => expect(inbound).toHaveLength(1));
    expect(connector.running).toBe(true);
  });
it("decrypts inbound attachments using PKCS#7 block size 32 without leaking media keys", async () => {
    const mock = await transport(); const key = Buffer.alloc(32, 7), original = Buffer.from("a real test attachment");
    const padding = 32 - original.length % 32;
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16)); cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(Buffer.concat([original, Buffer.alloc(padding, padding)])), cipher.final()]);
    let received: any;
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async (message, media) => { received = { ...message, media: await media?.() }; }, async () => new Response(encrypted), mock);
    connectors.push(connector); await connector.start();
    const frame = callback(); frame.body = { ...frame.body, msgtype: "file", file: { url: "https://cdn.example.com/file", aeskey: key.toString("base64"), name: "fixture.txt" } } as any;
    mock.socket().send(JSON.stringify(frame));
    await vi.waitFor(() => expect(received?.media).toHaveLength(1));
    expect(Buffer.from(received.media[0].url.split(",")[1], "base64")).toEqual(original);
    expect(JSON.stringify(received)).not.toContain(key.toString("base64"));
  });
it("uploads local media in official chunks and proactively sends when no callback exists", async () => {
    const mock = await transport();
    const directory = await mkdtemp(path.join(tmpdir(), "wecom-media-")); directories.push(directory);
    const file = path.join(directory, "fixture.txt"); await writeFile(file, "local attachment");
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async () => {}, fetch, mock);
    connectors.push(connector); await connector.start();
    await connector.send({ provider: "wecom", chatId: "known-user", text: "", media: [{ url: file }] });
    expect(mock.frames.find(frame => frame.cmd === "aibot_upload_media_init").body).toMatchObject({ type: "file", filename: "fixture.txt", total_chunks: 1 });
    expect(mock.frames.find(frame => frame.cmd === "aibot_upload_media_chunk").body).toMatchObject({ upload_id: "upload", chunk_index: 0 });
    expect(mock.frames.at(-1)).toMatchObject({ cmd: "aibot_send_msg", body: { chatid: "known-user", chat_type: 1, msgtype: "file", file: { media_id: "media" } } });
  });

  it("persists unknown before writing and never replays it after reconnect or restart", async () => {
    const saved = new Map<string, any>();
    const replyStore = {
      loadWecomReply: (key: string) => structuredClone(saved.get(key)),
      saveWecomReply: (key: string, value: any) => saved.set(key, structuredClone(value)),
    };
    const mock = await transport(frame => frame.cmd === "aibot_send_msg" ? null : {});
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async () => {}, fetch, { ...mock, replyStore });
    connectors.push(connector); await connector.start();
    const message = { provider: "wecom" as const, chatId: "employee", text: "only once" };
    const first = connector.stream(message, "turn", true);
    const failure = expect(first).rejects.toMatchObject({ deliveryUnknown: true });
    await vi.waitFor(() => expect(mock.frames.some(frame => frame.cmd === "aibot_send_msg")).toBe(true));
    expect(saved.get("turn").parts).toEqual({ "text:0": "unknown" });
    mock.socket().terminate();
    await failure;
    await connector.stop();
    const restored = new WecomConnector({ botId: "bot", botSecret: "secret" }, async () => {}, fetch, { ...mock, replyStore });
    connectors.push(restored); await restored.start();
    await expect(restored.stream(message, "turn", true)).rejects.toMatchObject({ deliveryUnknown: true });
    expect(mock.frames.filter(frame => frame.cmd === "aibot_send_msg")).toHaveLength(1);
  });

  it("does not write a final until the durable checkpoint succeeds", async () => {
    const save = vi.fn().mockImplementationOnce(() => { throw Error("disk full"); });
    const mock = await transport();
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async () => {}, fetch, {
      ...mock, replyStore: { loadWecomReply: () => undefined, saveWecomReply: save },
    });
    connectors.push(connector); await connector.start();
    const message = { provider: "wecom" as const, chatId: "employee", text: "safe" };
    await expect(connector.stream(message, "turn", true)).rejects.toThrow("disk full");
    expect(mock.frames.filter(frame => frame.cmd === "aibot_send_msg")).toHaveLength(0);
    await connector.stream(message, "turn", true);
    await connector.stream(message, "turn", true);
    expect(mock.frames.filter(frame => frame.cmd === "aibot_send_msg")).toHaveLength(1);
  });

  it("does not replay an acknowledged prefix when a later fragment is rejected", async () => {
    let writes = 0;
    const mock = await transport(frame => frame.cmd === "aibot_send_msg" && ++writes === 2 ? { errcode: 40001 } : {});
    const connector = new WecomConnector({ botId: "bot", botSecret: "secret" }, async () => {}, fetch, mock);
    connectors.push(connector); await connector.start();
    const message = { provider: "wecom" as const, chatId: "employee", text: "a".repeat(20_001) };
    await expect(connector.stream(message, "turn", true)).rejects.toThrow("40001");
    await expect(connector.stream(message, "turn", true)).rejects.toThrow("40001");
    expect(mock.frames.filter(frame => frame.cmd === "aibot_send_msg")).toHaveLength(2);
  });
});
