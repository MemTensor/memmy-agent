import fs from "node:fs/promises";
import { lookup } from "node:dns/promises";
vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InboundMessage, OutboundMessage, MessageBus } from "../../../src/core/runtime-messages/index.js";
import { SessionManager } from "../../../src/core/session/manager.js";
import { ImSessionRouter } from "../../../src/integrations/channels/runtime/session-router.js";
import {
  DingtalkChannel,
  dingtalkPermissionHint,
} from "../../../src/integrations/channels/providers/dingtalk/channel.js";
import { sendDingTalkMessage } from "../../../src/integrations/channels/providers/dingtalk/delivery.js";
import { readMessageMedia } from "../../../src/integrations/channels/transport/media.js";

const sdk = vi.hoisted(() => ({ clients: [] as any[] }));
vi.mock("dingtalk-stream", () => ({
  TOPIC_ROBOT: "/v1.0/im/bot/messages/get",
  DWClient: class {
    callback: any;
    registerCallbackListener = vi.fn((_topic, callback) => {
      this.callback = callback;
    });
    socketCallBackResponse = vi.fn();
    connect = vi.fn(async () => undefined);
    disconnect = vi.fn(async () => undefined);
    constructor(readonly config: any) {
      sdk.clients.push(this);
    }
  },
}));
const channels: DingtalkChannel[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(channels.splice(0).map((channel) => channel.stop()));
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  sdk.clients = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
async function fixture(allowFrom = ["*"]) {
  const bus = new MessageBus();
  const channel = new DingtalkChannel(
    { enabled: true, clientId: "app", clientSecret: "secret", allowFrom },
    bus,
  );
  channels.push(channel);
  const inbound = vi.spyOn(bus, "publishInbound");
  const fetcher = vi.fn(async (url: any, _init?: RequestInit) =>
    Response.json(String(url).includes("accessToken") ? { accessToken: "token" } : { errcode: 0 }),
  );
  vi.stubGlobal("fetch", fetcher);
  await channel.start();
  return { channel, inbound, client: sdk.clients.at(-1), fetcher };
}
const packet = (data: object) => ({
  headers: { messageId: "callback-1" },
  data: JSON.stringify(data),
});

describe("DingTalk connector", () => {
  it.each(["1", "2"])("routes rich text from conversation type %s into its own DingTalk session", async (conversationType) => {
    const { client, inbound } = await fixture();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ding-rich-text-"));
    roots.push(root);
    const sessions = new SessionManager(root);
    const router = new ImSessionRouter(sessions);
    const chatId = conversationType === "2" ? "group:team" : "alice";
    const reply = vi.fn(async () => undefined);
    const wecom = await router.route(new InboundMessage({ channel: "wecom", chatId, content: "hi" }), reply);
    const text = "测试 IM 子任务，测试标记为 zebra。\n请启动 zebra-A 和 zebra-B。";
    await client.callback(packet({
      senderStaffId: "alice", conversationType, conversationId: "team", msgId: "rich-1",
      msgtype: "richText", text: { content: "" },
      content: { richText: [
        { type: "text", text: "测试 IM 子任务，测试标记为 zebra。\n" },
        null, { type: "text", text: 123 },
        { type: "text", text: "请启动 zebra-A 和 zebra-B。" },
      ] },
    }));
    expect(inbound).toHaveBeenCalledOnce();
    const message = inbound.mock.calls[0]![0];
    expect(message).toMatchObject({ channel: "dingtalk", chatId, content: text });
    const routed = await router.route(message, reply);
    expect(routed?.sessionKey).toMatch(/^dingtalk:/);
    expect(routed?.sessionKey).not.toBe(wecom?.sessionKey);
    expect(sessions.get(routed!.sessionKey)?.metadata.imRoute).toEqual({ channel: "dingtalk", chatId });
    expect(client.socketCallBackResponse).toHaveBeenCalledOnce();
  });
  it("registers the robot callback and preserves direct/group identity and metadata", async () => {
    const { client, inbound, channel } = await fixture();
    const route = vi.fn(async (message: InboundMessage) => message);
    channel.routeInbound = route;
    expect(client.config).toEqual({ clientId: "app", clientSecret: "secret", debug: false });
    expect(client.registerCallbackListener).toHaveBeenCalledWith(
      "/v1.0/im/bot/messages/get",
      expect.any(Function),
    );
    await client.callback(
      packet({
        senderStaffId: "alice",
        senderNick: "Alice",
        conversationType: 2,
        conversationId: "team",
        text: { content: "hello" },
        msgId: "m1",
        sessionWebhook: "https://oapi.dingtalk.com/robot/send",
      }),
    );
    expect(route).toHaveBeenCalledWith(expect.anything(), false, expect.objectContaining({
      chatId: "group:team", threadKey: "team",
      metadata: expect.objectContaining({ conversationType: 2, sessionWebhook: "https://oapi.dingtalk.com/robot/send" }),
    }));
    expect(inbound.mock.calls[0]?.[0]).toMatchObject({
      senderId: "alice",
      chatId: "group:team",
      content: "hello",
      metadata: { message_id: "m1", sessionWebhook: "https://oapi.dingtalk.com/robot/send" },
    });
    await client.callback(
      packet({
        data: { senderId: "bob", conversationType: "1", content: { recognition: "voice" } },
      }),
    );
    expect(inbound.mock.calls[1]?.[0]).toMatchObject({
      senderId: "bob",
      chatId: "bob",
      content: "voice",
    });
    expect(client.socketCallBackResponse).toHaveBeenCalledTimes(2);
  });
  it("acknowledges malformed events and denies unapproved attachment downloads", async () => {
    const { client, inbound, fetcher } = await fixture(["allowed"]);
    await client.callback({ headers: { messageId: "bad" }, data: "{" });
    await client.callback(
      packet({ senderId: "denied", content: { downloadCode: "private", fileName: "file.pdf" } }),
    );
    expect(inbound).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(client.socketCallBackResponse).toHaveBeenCalledTimes(2);
  });
  it("deduplicates callbacks and preserves text if an attachment cannot be read", async () => {
    const { client, inbound, fetcher } = await fixture();
    fetcher.mockRejectedValue(new Error("download unavailable"));
    const message = packet({
      senderId: "alice",
      msgId: "same",
      text: { content: "please read" },
      content: { downloadCode: "file" },
    });
    await client.callback(message);
    await client.callback(message);
    expect(inbound).toHaveBeenCalledTimes(1);
    expect(inbound.mock.calls[0]?.[0].content).toBe(
      "please read\n[Attachment could not be read. Send the attachment again.]",
    );
    expect(client.socketCallBackResponse).toHaveBeenCalledTimes(2);
  });
  it("uses the session webhook for text replies without requesting an access token", async () => {
    const { channel, fetcher } = await fixture();
    await channel.send(
      new OutboundMessage({
        channel: "dingtalk",
        chatId: "alice",
        content: "reply",
        metadata: { sessionWebhook: "https://oapi.dingtalk.com/robot/send" },
      }),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      msgtype: "text",
      text: { content: "reply" },
    });
  });
  it.each([undefined, "https://oapi.dingtalk.com/robot/send"])("skips empty text without attachments (webhook: %s)", async sessionWebhook => {
    const { channel, fetcher } = await fixture();
    for (const content of ["", " \n "]) {
      await channel.send(new OutboundMessage({ channel: "dingtalk", chatId: "alice", content, metadata: { sessionWebhook } }));
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("still sends an image-only reply when the text is empty", async () => {
    const { channel, fetcher } = await fixture();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ding-image-only-"));
    roots.push(root);
    const file = path.join(root, "image.png");
    await fs.writeFile(file, Buffer.from("89504e470d0a1a0a", "hex"));
    fetcher.mockImplementation(async url => Response.json(
      String(url).includes("accessToken") ? { accessToken: "token" }
        : String(url).includes("media/upload") ? { errcode: 0, media_id: "image-id" } : { errcode: 0 },
    ));
    await channel.send(new OutboundMessage({
      channel: "dingtalk", chatId: "alice", content: "", media: [file],
      metadata: { sessionWebhook: "https://oapi.dingtalk.com/robot/send" },
    }));
    expect(fetcher).toHaveBeenCalledTimes(3);
    const body = JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body));
    expect(body.msgKey).toBe("sampleImageMsg");
    expect(JSON.parse(body.msgParam)).toEqual({ photoURL: "image-id" });
  });
  it.each(["alice", "group:team"])("uses the DingTalk markdown API payload for %s", async (chatId) => {
    const { channel, fetcher } = await fixture();
    await channel.send(new OutboundMessage({ channel: "dingtalk", chatId, content: "**reply**" }));
    const [url, init] = fetcher.mock.calls[1]!;
    const body = JSON.parse(String(init?.body));
    expect(String(url)).toContain(
      chatId.startsWith("group:") ? "groupMessages/send" : "oToMessages/batchSend",
    );
    expect(body).toMatchObject({
      robotCode: "app",
      msgKey: "sampleMarkdown",
      ...(chatId.startsWith("group:") ? { openConversationId: "team" } : { userIds: ["alice"] }),
    });
    expect(JSON.parse(body.msgParam)).toEqual({ title: "Memmy Reply", text: "**reply**" });
  });
  it("stops the SDK and does not falsely report a failed startup as connected", async () => {
    const { channel, client } = await fixture();
    await channel.stop();
    expect(channel.isRunning).toBe(false);
    expect(client.disconnect).toHaveBeenCalledOnce();
    await expect(
      channel.send(new OutboundMessage({ channel: "dingtalk", chatId: "alice", content: "late" })),
    ).rejects.toThrow("not connected");
    const empty = new DingtalkChannel();
    await expect(empty.start()).rejects.toThrow("credentials");
    expect(empty.isRunning).toBe(false);
  });
  it("does not accept late inbound callbacks after stop", async () => {
    const { channel, client, inbound } = await fixture();
    await channel.stop();
    await client.callback(packet({ senderId: "alice", text: { content: "late" } }));
    expect(inbound).not.toHaveBeenCalled();
  });
  it("propagates provider rejection and keeps the permission hint", async () => {
    const { channel, fetcher } = await fixture();
    fetcher.mockImplementation(async (url) =>
      Response.json(
        String(url).includes("accessToken")
          ? { accessToken: "token" }
          : { errcode: 403, errmsg: "permission denied" },
      ),
    );
    await expect(
      channel.send(new OutboundMessage({ channel: "dingtalk", chatId: "alice", content: "reply" })),
    ).rejects.toThrow("permission denied");
    expect(dingtalkPermissionHint(new Error("permission denied"))).toContain("版本管理与发布");
  });
  it("uploads HTML as a ZIP and sends the returned file ID", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ding-media-"));
    roots.push(root);
    const file = path.join(root, "report.html");
    await fs.writeFile(file, "<h1>report</h1>");
    const fetcher = vi.fn(async (url: any, _init?: RequestInit) =>
      Response.json(
        String(url).includes("media/upload") ? { errcode: 0, media_id: "file-id" } : { errcode: 0 },
      ),
    );
    await sendDingTalkMessage(
      { provider: "dingtalk", chatId: "alice", text: "", media: [{ url: file }] },
      "app",
      async () => "token",
      fetcher,
    );
    const upload = fetcher.mock.calls[0]?.[1]?.body as FormData;
    const blob = upload.get("media") as File;
    expect(blob.name).toBe("report.zip");
    expect(
      Buffer.from(await blob.arrayBuffer())
        .subarray(0, 2)
        .toString(),
    ).toBe("PK");
    const body = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
    expect(body.msgKey).toBe("sampleFile");
    expect(JSON.parse(body.msgParam)).toEqual({
      mediaId: "file-id",
      fileName: "report.zip",
      fileType: "zip",
    });
  });
  it("rejects private media URLs, URL credentials, symlinks and oversized downloads", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response("data", { headers: { "content-length": String(101 * 1024 * 1024) } }),
    );
    vi.mocked(lookup).mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as any);
    await expect(readMessageMedia({ url: "https://example.com/file" }, fetcher)).rejects.toThrow(
      "private",
    );
    await expect(
      readMessageMedia({ url: "https://user:secret@example.com/file" }, fetcher),
    ).rejects.toThrow("Invalid");
    expect(fetcher).not.toHaveBeenCalled();
    vi.mocked(lookup).mockResolvedValue([{ address: "8.8.8.8", family: 4 }] as any);
    await expect(readMessageMedia({ url: "https://example.com/file" }, fetcher)).rejects.toThrow(
      "100 MB",
    );
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ding-symlink-"));
    roots.push(root);
    await fs.writeFile(path.join(root, "private"), "secret");
    await fs.symlink(path.join(root, "private"), path.join(root, "link"));
    await expect(readMessageMedia({ url: path.join(root, "link") }, fetcher)).rejects.toThrow();
  });
});
