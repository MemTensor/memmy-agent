import { createCipheriv } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { WecomChannel } from "../../../src/integrations/channels/providers/wecom/channel.js";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));

const key = Buffer.alloc(32, 7);
const original = Buffer.from("attachment contents");
const padding = 32 - original.length % 32;
const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
cipher.setAutoPadding(false);
const encrypted = Buffer.concat([cipher.update(Buffer.concat([original, Buffer.alloc(padding, padding)])), cipher.final()]);
const text = (id = "text") => ({ msgid: id, msgtype: "text", text: { content: "Explain this attachment" } });
const file = (id = "file") => ({ msgid: id, msgtype: "file", file: {
  url: "https://cdn.example.com/file", aeskey: key.toString("base64"), name: `${id}.txt`,
} });
class Peer extends EventEmitter {
  readyState = 1;
  constructor() { super(); queueMicrotask(() => this.emit("open")); }
  send(raw: string, callback?: (error?: Error) => void): void {
    queueMicrotask(() => {
      callback?.();
      this.emit("message", Buffer.from(JSON.stringify({ headers: JSON.parse(raw).headers, errcode: 0 })));
    });
  }
  terminate(): void { this.readyState = 3; this.emit("close"); }
  close(): void { this.terminate(); }
  receive(body: Record<string, unknown>, sender = "employee", chat = "group"): void {
    this.emit("message", Buffer.from(JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: `request-${body.msgid}` },
      body: { chattype: "group", chatid: chat, from: { userid: sender }, ...body } })));
  }
}
let root: string;
let channel: WecomChannel;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wecom-inbound-batching-"));
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
  vi.stubEnv("MEMMY_CONFIG", path.join(root, "config.json"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(async () => {
  await channel?.stop();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
async function transport(fetcher: typeof fetch = async () => new Response(encrypted)) {
  let peer!: Peer;
  const bus = new MessageBus();
  const admitted = vi.spyOn(bus, "publishInbound");
  channel = new WecomChannel({ botId: "bot", secret: "secret", allowFrom: ["employee", "other"] }, bus, {
    dataDir: root, fetch: fetcher, createWebSocket: () => (peer = new Peer()) as unknown as WebSocket,
  });
  await channel.start();
  return { peer: () => peer, admitted, bus };
}
const flush = () => vi.advanceTimersByTimeAsync(350);

describe("WeCom inbound text and attachment batching", () => {
  it.each([true, false])("admits one turn after a slow attachment resolves (attachment first: %s)", async attachmentFirst => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve; }));
    const target = await transport(fetcher);
    target.peer().receive(attachmentFirst ? file() : text());
    await vi.advanceTimersByTimeAsync(5);
    target.peer().receive(attachmentFirst ? text() : file());
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(target.admitted).not.toHaveBeenCalled();
    target.peer().receive(file()); target.peer().receive(text());
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(target.admitted).not.toHaveBeenCalled();
    finish(new Response(encrypted));
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    const message = await target.bus.consumeInbound();
    expect(message.content).toBe("Explain this attachment");
    expect(message.media).toHaveLength(1);
    expect(fs.readFileSync(message.media[0]!)).toEqual(original);
    target.peer().receive(file()); target.peer().receive(text());
    await flush();
    expect(target.admitted).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("keeps attachment failure in the same turn (attachment first: %s)", async attachmentFirst => {
    const target = await transport(async () => { throw Error("download failed"); });
    target.peer().receive(attachmentFirst ? file() : text());
    await vi.advanceTimersByTimeAsync(5);
    target.peer().receive(attachmentFirst ? text() : file());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    expect((await target.bus.consumeInbound()).content).toBe("Explain this attachment\n[Attachment could not be read. Send the attachment again.]");
    target.peer().receive(file()); target.peer().receive(text());
    await vi.advanceTimersByTimeAsync(1000);
    expect(target.admitted).toHaveBeenCalledTimes(1);
  });

  it.each(["image", "video"])("combines a %s callback with its caption", async kind => {
    const target = await transport();
    const { file: attachment, ...body } = file();
    target.peer().receive({ ...body, msgtype: kind, [kind]: attachment });
    target.peer().receive(text());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    expect(await target.bus.consumeInbound()).toMatchObject({ content: "Explain this attachment", media: [expect.any(String)] });
  });

  it("collects multiple attachments and ignores duplicate callbacks while waiting", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(encrypted));
    const target = await transport(fetcher);
    for (const body of [file(), file(), file("second"), text(), text()]) target.peer().receive(body);
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    expect((await target.bus.consumeInbound()).media).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("keeps consecutive text messages separate", async () => {
    const target = await transport();
    target.peer().receive(text()); target.peer().receive(text("second"));
    await flush();
    expect(target.admitted).toHaveBeenCalledTimes(2);
  });

  it("attaches media to the latest caption without swallowing the preceding text message", async () => {
    const target = await transport();
    target.peer().receive(text("first")); target.peer().receive(text("second")); target.peer().receive(file());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(2));
    expect(await target.bus.consumeInbound()).toMatchObject({ media: [], metadata: { message_id: "first" } });
    expect(await target.bus.consumeInbound()).toMatchObject({ media: [expect.any(String)], metadata: { message_id: "second" } });
  });

  it("allows a failed bus admission to replay the whole batch", async () => {
    const target = await transport();
    target.admitted.mockRejectedValueOnce(Error("bus unavailable"));
    target.peer().receive(text()); target.peer().receive(file());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    // Let the failed admission unwind before the platform retries both callbacks.
    await flush();
    target.peer().receive(text()); target.peer().receive(file());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(2));
    expect(await target.bus.consumeInbound()).toMatchObject({ content: "Explain this attachment", media: [expect.any(String)] });
  });

  it.each(["sender", "chat", "window"])("does not combine across a different %s", async boundary => {
    const target = await transport();
    target.peer().receive(text());
    if (boundary === "window") await flush();
    target.peer().receive(file(), boundary === "sender" ? "other" : "employee", boundary === "chat" ? "other" : "group");
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(2));
  });

  it("keeps a native mixed callback atomic", async () => {
    const target = await transport();
    target.peer().receive({ msgid: "mixed", msgtype: "mixed", mixed: { msg_item: [text(), file()] } });
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    expect(await target.bus.consumeInbound()).toMatchObject({ content: "Explain this attachment", media: [expect.any(String)] });
  });

  it("discards a disconnected socket's pending batch and admits its replay once", async () => {
    const target = await transport();
    const old = target.peer();
    old.receive(text()); old.receive(file()); old.terminate();
    await flush();
    expect(target.admitted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(target.peer()).not.toBe(old);
    target.peer().receive(text()); target.peer().receive(file());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
  });

  it("rejects an old socket's download completion after the batch was replayed", async () => {
    let finishOld!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementation(async () => new Response(encrypted));
    const target = await transport(fetcher);
    target.peer().receive(file()); target.peer().receive(text());
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    target.peer().terminate();
    await vi.advanceTimersByTimeAsync(1000);
    target.peer().receive(file()); target.peer().receive(text());
    await flush();
    await vi.waitFor(() => expect(target.admitted).toHaveBeenCalledTimes(1));
    finishOld(new Response(encrypted));
    await flush();
    expect(target.admitted).toHaveBeenCalledTimes(1);
    expect(await target.bus.consumeInbound()).toMatchObject({ content: "Explain this attachment", media: [expect.any(String)] });
  });

  it("drops pending batches when the channel stops", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(encrypted));
    const target = await transport(fetcher);
    target.peer().receive(text()); target.peer().receive(file());
    await channel.stop();
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    expect(target.admitted).not.toHaveBeenCalled();
  });
});
