import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboundMessage, MessageBus, OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { SessionManager } from "../../../src/core/session/manager.js";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { Config } from "../../../src/config/schema.js";
import { BaseChannel } from "../../../src/integrations/channels/runtime/base-channel.js";
import { SignalChannel } from "../../../src/integrations/channels/providers/signal/channel.js";
import { ChannelManager } from "../../../src/integrations/channels/manager.js";
import { IM_SESSION_IDLE_MS, ImSessionRouter } from "../../../src/integrations/channels/runtime/session-router.js";
import { createLocalCredentialEncryption } from "../../../src/integrations/channels/runtime/credential-encryption.js";
import { GuiTranscriptMirror } from "../../../src/entrypoints/frontend-bridge/gui-transcript-sync.js";
import { GUI_IM_CHANNELS, GuiSessionProjection } from "../../../src/entrypoints/frontend-bridge/gui-session-projection.js";

describe("IM session policy", () => {
  let root: string;
  let sessions: SessionManager;
  let router: ImSessionRouter;
  let clock: number;
  const reply = vi.fn<(message: OutboundMessage) => Promise<void>>();
  const inbound = (content = "hello", metadata: Record<string, any> = {}, channel = "telegram", chatId = "chat") =>
    new InboundMessage({ channel, chatId, senderId: "user", content, metadata });
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "memmy-im-sessions-"));
    vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
    sessions = new SessionManager(path.join(root, "sessions"));
    clock = 1000;
    router = new ImSessionRouter(sessions, () => clock);
    reply.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  it("uses the last inbound chat per account and provider, including group chats", async () => {
    let account = "account-a";
    const create = () => new ImSessionRouter(sessions, () => clock, undefined, () => account);
    const scoped = create();
    await scoped.route(inbound("group", {}, "telegram", "group"), reply, false);
    expect(scoped.scheduleRecipient("telegram")).toBe("group");
    await scoped.route(inbound("hello"), reply, true);
    expect(create().scheduleRecipient("telegram")).toBe("chat");
    await scoped.route(inbound("button", {}, "telegram", "elsewhere"), reply, true, null);
    expect(create().scheduleRecipient("telegram")).toBe("chat");
    account = "account-b";
    expect(scoped.scheduleRecipient("telegram")).toBeNull();
    account = "account-a";
    await scoped.route(inbound("second", {}, "telegram", "other"), reply, true);
    expect(scoped.scheduleRecipient("telegram")).toBe("other");
    await scoped.route(inbound("last", {}, "telegram", "group-2"), reply, false);
    await scoped.route(inbound("separate", {}, "discord", "discord-chat"), reply);
    expect(create().scheduleRecipient("telegram")).toBe("group-2");
    expect(create().scheduleRecipient("discord")).toBe("discord-chat");
    account = "account-b";
    await scoped.route(inbound("other account", {}, "telegram", "b"), reply, true);
    expect(scoped.scheduleRecipient("telegram")).toBe("b");
    account = "account-a";
    expect(scoped.scheduleRecipient("telegram")).toBe("group-2");
  });

  it("persists the owner's private thread separately from the current session across /new", async () => {
    const create = () => new ImSessionRouter(sessions, () => clock, undefined, () => "account");
    const scoped = create();
    await scoped.route(inbound("/new", { message_thread_id: 42, botId: "bot", message_id: "temporary" }), reply, true);
    expect(create().scheduleRoute("telegram")).toEqual({ provider: "telegram", chatId: "chat", threadKey: "42", metadata: { botId: "bot" } });
  });

  it("replaces a WeChat token with the connector's explicit empty metadata on rebind", async () => {
    const create = () => new ImSessionRouter(sessions, () => clock, undefined, () => "account");
    const scoped = create();
    const route = { chatId: "wx", threadKey: "wx" };
    await scoped.route(inbound("one", {}, "weixin", "wx"), reply, true, { ...route, metadata: { contextToken: "old" } });
    await scoped.route(inbound("two", {}, "weixin", "wx"), reply, true, { ...route, metadata: {} });
    expect(create().scheduleRoute("wechat")).toEqual({ provider: "wechat", ...route, metadata: {} });
  });

  it("does not let a repeated WeCom reset overwrite a newer recipient or reset the new session", async () => {
    let account = "a";
    const scoped = new ImSessionRouter(sessions, () => clock, undefined, () => account);
    const reset = (botId: string) => inbound("/new", { botId, message_id: "reset" }, "wecom", "first");
    await scoped.route(reset("bot"), reply);
    const next = () => scoped.route(inbound("next", {}, "wecom", "first"), reply);
    const session = await next();
    await scoped.route(inbound("hi", {}, "wecom", "group"), reply);
    await scoped.route(reset("bot"), reply);
    expect(scoped.scheduleRecipient("wecom")).toBe("group");
    expect(reply).toHaveBeenCalledOnce();
    expect((await next())?.sessionKey).toBe(session?.sessionKey);
    await scoped.route(reset("different-bot"), reply);
    account = "b";
    await scoped.route(reset("bot"), reply);
    expect(reply).toHaveBeenCalledTimes(3);
    expect(scoped.scheduleRecipient("wecom")).toBe("first");
  });

  it("remembers a media-only chat and ignores empty or internal messages", async () => {
    const scoped = new ImSessionRouter(sessions, () => clock, undefined, () => "account");
    const media = inbound("", {}, "telegram", "media");
    media.media = ["photo.png"];
    await scoped.route(media, reply);
    await scoped.route(inbound("  "), reply);
    await scoped.route(new InboundMessage({ channel: "telegram", chatId: "internal", content: "job",
      internal: { kind: "goal_continuation", goalId: "goal", goalUpdatedAt: new Date(clock).toISOString() } }), reply);
    expect(scoped.scheduleRecipient("telegram")).toBe("media");
  });

  it("records the recipient before creating a session and survives failed creation", async () => {
    const create = vi.fn(async () => { throw new Error("offline"); });
    const scoped = new ImSessionRouter(sessions, () => clock, create, () => "account");
    await expect(scoped.route(inbound("x", { conversationId: "conversation" }, "weixin", ""), reply)).rejects.toThrow("offline");
    const restarted = new ImSessionRouter(sessions, () => clock, undefined, () => "account");
    expect(restarted.scheduleRecipient("wechat")).toBe("conversation");
    await restarted.route(inbound("x", {}, "weixin", ""), reply);
    expect(restarted.scheduleRecipient("wechat")).toBe("user");
  });

  it("upgrades pre-v2 recipients without reviving deleted, unscoped or non-recipient bindings", async () => {
    const live = (await router.route(inbound(), reply))!;
    const file = path.join(sessions.root, "im-channels", "routes.local.bin");
    const encryption = createLocalCredentialEncryption(sessions.root);
    const binding = { sessionId: live.sessionKey, direct: true };
    const key = (account: string, chat: string, topic = "") => [account, "telegram", chat, topic].join("\u0000");
    writeFileSync(file, encryption.encryptString(JSON.stringify({
      [key("a", "chat", "7")]: { ...binding, lastInboundAt: 3 },
      [key("a", "chat", "4")]: { ...binding, lastInboundAt: 1 },
      [key("b", "other")]: binding,
      [key("a", "deleted")]: { ...binding, sessionId: "telegram:gone", lastInboundAt: 5 },
      [key("a", "group")]: { ...binding, direct: false, lastInboundAt: 6 },
      [["telegram", "shared", ""].join("\u0000")]: binding,
    })));
    const read = (account: string) => new ImSessionRouter(sessions, () => clock, undefined, () => account).scheduleRoute("telegram");
    expect(read("a")).toMatchObject({ chatId: "chat", threadKey: "7" });
    expect(read("b")?.chatId).toBe("other");
    expect(read("c")).toBeNull();
    expect(JSON.parse(encryption.decryptString(readFileSync(file))).version).toBe(3);
    sessions.delete(live.sessionKey);
    expect(read("a")?.chatId).toBe("chat");
  });

  it("migrates the latest v2 recipient by inbound time for each account", async () => {
    await router.route(inbound(), reply);
    const file = path.join(sessions.root, "im-channels", "routes.local.bin");
    const encryption = createLocalCredentialEncryption(sessions.root);
    const key = (account: string, chat: string) => [account, "telegram", chat].join("\u0000");
    const entries = [["a", "later", 9], ["a", "earlier", 3], ["b", "other", 1]] as const;
    writeFileSync(file, encryption.encryptString(JSON.stringify({
      version: 2,
      routes: Object.fromEntries(entries.map(([a, c, at]) => [key(a, c) + "\u0000", { sessionId: c, lastInboundAt: at }])),
      recipients: Object.fromEntries(entries.map(([a, c]) => [key(a, c), { chatId: c, metadata: {} }])),
    })));
    const read = (account: string) => new ImSessionRouter(sessions, () => clock, undefined, () => account).scheduleRecipient("telegram");
    expect(read("a")).toBe("later");
    expect(read("b")).toBe("other");
    expect(JSON.parse(encryption.decryptString(readFileSync(file))).recipients).toBeUndefined();
  });

  // Same boundaries as main im-agent-router.test.ts: the clock measures inbound gaps, not model completion.
  it("continues within 60 minutes and starts a new Session after a 60-minute gap", async () => {
    const first = (await router.route(inbound("one"), reply))!;
    const old = sessions.get(first.sessionKey)!; old.addMessage("user", "one"); sessions.save(old);
    clock += IM_SESSION_IDLE_MS - 1;
    const second = (await router.route(inbound("two"), reply))!;
    expect(second.sessionKey).toBe(first.sessionKey);
    clock += IM_SESSION_IDLE_MS;
    old.addMessage("assistant", "late reply"); sessions.save(old);
    const third = (await router.route(inbound("three"), reply))!;
    expect(third.sessionKey).not.toBe(first.sessionKey);
    expect(sessions.get(first.sessionKey)?.messages.map(m => m.content)).toEqual(["one", "late reply"]);
    expect(sessions.get(third.sessionKey)?.messages).toEqual([]);
    expect(reply).not.toHaveBeenCalled();
  });
  it("keeps the idle clock across restart and starts fresh when the bound Session was deleted", async () => {
    const first = (await router.route(inbound(), reply))!;
    sessions = new SessionManager(sessions.root);
    router = new ImSessionRouter(sessions, () => clock);
    clock += 10 * 60 * 1000;
    expect((await router.route(inbound(), reply))?.sessionKey).toBe(first.sessionKey);
    sessions.delete(first.sessionKey);
    expect((await router.route(inbound(), reply))?.sessionKey).not.toBe(first.sessionKey);
    clock += IM_SESSION_IDLE_MS;
    const restarted = new ImSessionRouter(new SessionManager(sessions.root), () => clock);
    const afterGap = (await restarted.route(inbound(), reply))!;
    expect(afterGap.sessionKey).not.toBe(first.sessionKey);
    expect(sessions.listSessions()).toHaveLength(2);
  });
  it("starts fresh on /new without deleting the old Session or forwarding the command", async () => {
    const first = (await router.route(inbound(), reply))!;
    for (const text of ["/new", " /NEW@memmy_bot "]) {
      expect(await router.route(inbound(text), reply)).toBeNull();
      expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ content: "A new session has started. Following messages will use the new conversation." }));
      expect((await router.route(inbound(), reply))?.sessionKey).not.toBe(first.sessionKey);
    }
    expect(sessions.get(first.sessionKey)).not.toBeNull();
    expect(sessions.listSessions()).toHaveLength(3);
  });
  it("preserves reset across restart and does not revive the old binding", async () => {
    const first = (await router.route(inbound(), reply))!;
    await router.route(inbound("/new"), reply);
    router = new ImSessionRouter(new SessionManager(sessions.root), () => clock);
    expect((await router.route(inbound(), reply))?.sessionKey).not.toBe(first.sessionKey);
  });
  it("isolates channels, chats and topic threads", async () => {
    const messages = [inbound(), inbound("hello", {}, "discord"), inbound("hello", {}, "telegram", "other"),
      inbound("hello", { message_thread_id: 1 }), inbound("hello", { message_thread_id: 2 }),
      inbound("hello", { thread_id: "thread" }, "feishu")];
    const keys = [];
    for (const msg of messages) keys.push((await router.route(msg, reply))!.sessionKey);
    expect(new Set(keys).size).toBe(messages.length);
    expect((await router.route(inbound("again", { message_thread_id: 1 }), reply))?.sessionKey).toBe(keys[3]);
  });
  it("serializes simultaneous inbound messages into one binding", async () => {
    const messages = await Promise.all([router.route(inbound("one"), reply), router.route(inbound("two"), reply)]);
    expect(messages[0]?.sessionKey).toBe(messages[1]?.sessionKey);
    expect(sessions.listSessions()).toHaveLength(1);
  });
  it("isolates account switches and migrates legacy routes only for their saved owner", async () => {
    const legacy = (await router.route(inbound("old", {}, "dingtalk"), reply))!;
    const old = sessions.get(legacy.sessionKey)!;
    old.metadata.modelSelection = { ownerAccountId: "account-a" };
    old.addMessage("user", "old account history");
    sessions.save(old);
    let account = "account-b";
    const getAccount = () => account;
    router = new ImSessionRouter(sessions, () => clock, undefined, getAccount);
    const current = (await router.route(inbound("new", {}, "dingtalk"), reply))!;
    expect(current.sessionKey).not.toBe(legacy.sessionKey);
    expect(sessions.get(current.sessionKey)?.messages).toEqual([]);
    account = "account-a";
    expect((await router.route(inbound("again", {}, "dingtalk"), reply))?.sessionKey).toBe(legacy.sessionKey);
    account = "account-b";
    router = new ImSessionRouter(new SessionManager(sessions.root), () => clock, undefined, getAccount);
    expect((await router.route(inbound("again", {}, "dingtalk"), reply))?.sessionKey).toBe(current.sessionKey);
    await router.route(inbound("/new", {}, "dingtalk"), reply);
    expect((await router.route(inbound("reset", {}, "dingtalk"), reply))?.sessionKey).not.toBe(current.sessionKey);
    account = "account-a";
    expect((await router.route(inbound("again", {}, "dingtalk"), reply))?.sessionKey).toBe(legacy.sessionKey);
    expect(sessions.get(legacy.sessionKey)?.messages.map(message => message.content)).toEqual(["old account history"]);
  });
  it("uses the current account from the production manager hook", async () => {
    let account = "account-a";
    const bus = new MessageBus();
    const manager = new ChannelManager({}, bus, { sessionManager: sessions, imAccountId: () => account });
    const channel = new BaseChannel("dingtalk", { allowFrom: ["*"] }, bus);
    manager.register(channel);
    await channel.handleMessage({ senderId: "user", chatId: "chat", content: "one" });
    const first = bus.inbound.getNowait()!;
    account = "account-b";
    await channel.handleMessage({ senderId: "user", chatId: "chat", content: "two" });
    expect(bus.inbound.getNowait()!.sessionKey).not.toBe(first.sessionKey);
  });
  it("does not count empty input or internally scheduled work as user activity", async () => {
    const first = (await router.route(inbound(), reply))!;
    clock += IM_SESSION_IDLE_MS - 1;
    expect(await router.route(inbound("  "), reply)).toBeNull();
    const internal = new InboundMessage({ channel: "telegram", chatId: "chat", content: "job", internal: { kind: "goal_continuation", goalId: "goal" } as any });
    expect(await router.route(internal, reply)).toBe(internal);
    clock += 1;
    expect((await router.route(inbound(), reply))?.sessionKey).not.toBe(first.sessionKey);
  });
  it("keeps /new with attachments as model input and counts media-only inbound activity", async () => {
    const first = (await router.route(inbound(), reply))!;
    const media = new InboundMessage({ channel: "telegram", chatId: "chat", content: "", media: ["/tmp/photo.png"] });
    clock += IM_SESSION_IDLE_MS - 1;
    expect((await router.route(media, reply))?.sessionKey).toBe(first.sessionKey);
    clock += 2;
    const command = new InboundMessage({ channel: "telegram", chatId: "chat", content: "/new", media: ["/tmp/photo.png"] });
    expect((await router.route(command, reply))?.sessionKey).toBe(first.sessionKey);
    expect(reply).not.toHaveBeenCalled();
    const loop = new AgentLoop({ bus: new MessageBus(), provider: { generation: { maxTokens: 100 }, getDefaultModel: () => "test" }, workspace: root, sessionManager: sessions });
    const dispatch = vi.spyOn(loop.commands, "dispatch");
    expect(await loop.dispatchCommand(command, sessions.get(first.sessionKey)!, first.sessionKey)).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockResolvedValue(null);
    await loop.dispatchCommand(new InboundMessage({ channel: "websocket", chatId: "gui", content: "/new", media: ["/tmp/photo.png"] }), sessions.get(first.sessionKey)!, first.sessionKey);
    expect(dispatch).toHaveBeenCalledOnce();
  });
  it("restores old bindings without lastInboundAt using the upstream fallback", async () => {
    const first = (await router.route(inbound(), reply))!;
    const file = path.join(sessions.root, "im-channels", "routes.local.bin");
    const encryption = createLocalCredentialEncryption(sessions.root);
    const saved = JSON.parse(encryption.decryptString(readFileSync(file))).routes;
    for (const binding of Object.values(saved) as any[]) delete binding.lastInboundAt;
    writeFileSync(file, encryption.encryptString(JSON.stringify(saved)));
    clock += 2 * IM_SESSION_IDLE_MS;
    router = new ImSessionRouter(sessions, () => clock);
    expect((await router.route(inbound(), reply))?.sessionKey).toBe(first.sessionKey);
  });
  it("rejects a corrupt binding store without overwriting it", async () => {
    await router.route(inbound(), reply);
    const file = path.join(sessions.root, "im-channels", "routes.local.bin");
    writeFileSync(file, "corrupt");
    router = new ImSessionRouter(sessions, () => clock);
    await expect(router.route(inbound(), reply)).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe("corrupt");
  });
  it.each(Object.keys(GUI_IM_CHANNELS))("routes %s through the production manager hook before queue admission", async name => {
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const bus = new MessageBus();
    const manager = new ChannelManager({}, bus, { sessionManager: sessions });
    const channel = name === "signal" ? new SignalChannel({ allowFrom: ["*"] }, bus) : new BaseChannel(name, { allowFrom: ["*"] }, bus);
    channel.send = reply;
    manager.register(channel);
    await channel.handleMessage({ senderId: "user", chatId: "chat", content: "one" });
    const first = bus.inbound.getNowait()!;
    clock += IM_SESSION_IDLE_MS;
    await channel.handleMessage({ senderId: "user", chatId: "chat", content: "two" });
    const second = bus.inbound.getNowait()!;
    expect(second.sessionKey).not.toBe(first.sessionKey);
    expect(first.chatId).toBe("chat"); expect(second.chatId).toBe("chat");
    await channel.handleMessage({ senderId: "user", chatId: "chat", content: "/new" });
    expect(bus.inbound.getNowait()).toBeUndefined();
    expect(reply).toHaveBeenCalledOnce();
  });
  it("keeps both new and old Sessions visible in the GUI and routes work into the new key", async () => {
    const first = (await router.route(inbound(), reply))!;
    clock += IM_SESSION_IDLE_MS;
    const second = (await router.route(inbound(), reply))!;
    const mirror = new GuiTranscriptMirror(sessions, root);
    const loop = new AgentLoop({ bus: new MessageBus(), provider: { generation: { maxTokens: 100 }, getDefaultModel: () => "test" }, workspace: root, sessionManager: sessions, guiTranscriptMirror: mirror, unifiedSession: true });
    for (const message of [first, second]) {
      expect(loop.effectiveSessionKey(message)).toBe(message.sessionKey);
      expect(mirror.prepareSession(message, sessions.get(message.sessionKey)!, message.sessionKey)?.projectId).toBeNull();
    }
    expect(new GuiSessionProjection(sessions).snapshot()).toHaveLength(2);
    expect(mirror.turn(first.sessionKey, "old-turn")?.sessionKey).toBe(first.sessionKey);
  });
  it("runs the fresh conversation while the old turn is unfinished and delivers both replies to the original chat", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const bus = new MessageBus();
    const loop = new AgentLoop({ bus, provider: { generation: { maxTokens: 100 }, getDefaultModel: () => "test" },
      config: new Config({ memmyMemory: { enabled: false } }), workspace: root, sessionManager: sessions });
    loop.initializeRuntimeTools = vi.fn(async () => {});
    const sessionStart = vi.spyOn(loop, "emitSessionStart").mockResolvedValue(undefined);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started: InboundMessage[] = [];
    loop.processMessageInternal = vi.fn(async message => {
      started.push(message);
      if (message.content === "old") await gate;
      return new OutboundMessage({ channel: message.channel, chatId: message.chatId, content: `${message.content} reply` });
    });
    const manager = new ChannelManager({}, bus, { sessionManager: sessions, createImSession: key => loop.getOrCreateSession(key) });
    const channel = new BaseChannel("telegram", { allowFrom: ["*"] }, bus); manager.register(channel);
    const running = loop.run();
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };
    try {
      await channel.handleMessage({ senderId: "user", chatId: "chat", content: "old" });
      await until(() => started.length === 1);
      const firstKey = started[0].sessionKey;
      clock += IM_SESSION_IDLE_MS;
      await channel.handleMessage({ senderId: "user", chatId: "chat", content: "new" });
      await until(() => started.length === 2);
      expect(started[1].sessionKey).not.toBe(firstKey);
      expect(sessionStart).toHaveBeenCalledTimes(2);
      expect(loop.isSessionBusy(firstKey)).toBe(true);
      await until(() => bus.outboundSize > 0);
      expect(bus.outbound.getNowait()).toMatchObject({ chatId: "chat", content: "new reply" });
      release();
      await until(() => bus.outboundSize > 0);
      expect(bus.outbound.getNowait()).toMatchObject({ chatId: "chat", content: "old reply" });
    } finally { release(); loop.stop(); await running; }
  });
});
