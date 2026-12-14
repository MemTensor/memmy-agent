import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readChannelSection } from "../../config/schema.js";
import { MessageBus, OutboundMessage } from "../../core/runtime-messages/index.js";
import type {
  RemoveQueuedWebuiMessageResult,
  SteerQueuedMessageResult,
  WebuiQueueSnapshotDescriptor,
} from "../../core/agent-runtime/loop.js";
import { consumeRestartNoticeFromEnv, formatRestartCompletedMessage } from "../../utils/restart.js";
import { BaseChannel } from "./base.js";
import { PendingImReplies } from "./memmate-delivery/pending-im-replies.js";
import { ImSessionRouter } from "./memmate-delivery/im-session-router.js";
import type { Session } from "../../core/session/manager.js";
import { isGuiImChannel } from "../../entrypoints/frontend-bridge/gui-session-projection.js";
import { discoverChannelNames, discoverEnabled, normalizeChannelName } from "./registry.js";

const SEND_RETRY_DELAYS = [1, 2, 4];
const MEMMATE_CHANNELS = new Set(["telegram", "discord", "feishu", "dingtalk", "wecom", "weixin", "imessage"]);
function defaultConfig(): any {
  return {
    channels: {
      sendProgress: true,
      sendToolHints: false,
      showReasoning: true,
      sendMaxRetries: 3,
    },
  };
}

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, seconds * 1000);
    timer.unref?.();
  });
}

function defaultWebuiDist(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "web", "dist"),
    path.resolve(here, "..", "..", "web", "dist"),
    path.resolve(here, "..", "webui", "dist"),
    path.resolve(here, "..", "..", "webui", "dist"),
  ];
  return (
    candidates.find(
      (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory(),
    ) ?? null
  );
}

export class ChannelManager {
  private readonly pendingImReplies = new PendingImReplies();
  private imSessionRouter?: ImSessionRouter;
  private readonly createImSession?: (key: string) => Promise<Session>;
  config: any;
  bus: MessageBus;
  channels: Record<string, BaseChannel> = {};
  dispatchTask: Promise<void> | null = null;
  originReplyFingerprints = new Map<string, string>();
  sessionManager: any = null;
  webuiRuntimeModelName: (() => string | null) | null = null;
  webuiRuntimeToolNames: (() => string[]) | null = null;
  webuiRuntimeReady: (() => boolean) | null = null;
  webuiModelSelectionResolver: ((input: {
    requestedPreset?: string | null;
    sessionPreset?: string | null;
  }) => any | null) | null = null;
  workspacePath: string | null = null;
  cancelActiveTasks: ((sessionKey: string) => Promise<number>) | null = null;
  stopCurrentTurn: ((sessionKey: string, expectedTurnId: string | null) => Promise<number>) | null = null;
  closeBrowserChat: ((channel: string, chatId: string) => Promise<void>) | null = null;
  goalControlHandler: ((request: any) => Promise<any>) | null = null;
  activeGoalStopHandler: ((sessionKey: string) => Promise<boolean>) | null = null;
  getWebuiQueueSnapshot: ((sessionKey: string) => WebuiQueueSnapshotDescriptor | Promise<WebuiQueueSnapshotDescriptor>) | null = null;
  removeQueuedWebuiMessage: ((sessionKey: string, clientRequestId: string) => RemoveQueuedWebuiMessageResult | Promise<RemoveQueuedWebuiMessageResult>) | null = null;
  reorderQueuedWebuiMessages: ((sessionKey: string, orderedIds: string[], expectedRevision: number) => import("../../core/agent-runtime/loop.js").ReorderQueuedMessageResult | Promise<import("../../core/agent-runtime/loop.js").ReorderQueuedMessageResult>) | null = null;
  steerQueuedWebuiMessage: ((sessionKey: string, clientRequestId: string, expectedTurnId: string) => SteerQueuedMessageResult | Promise<SteerQueuedMessageResult>) | null = null;
  stopExpectedTurn: ((sessionKey: string, expectedTurnId: string) => Promise<"stopped" | "already_finished" | "not_owned">) | null = null;

  constructor(
    configOrBus: any = defaultConfig(),
    bus?: MessageBus,
    options: {
      sessionManager?: any;
      createImSession?: (key: string) => Promise<Session>;
      webuiRuntimeModelName?: (() => string | null) | null;
      webuiRuntimeToolNames?: (() => string[]) | null;
      webuiRuntimeReady?: (() => boolean) | null;
      webuiModelSelectionResolver?: ((input: {
        requestedPreset?: string | null;
        sessionPreset?: string | null;
      }) => any | null) | null;
      workspacePath?: string | null;
      cancelActiveTasks?: ((sessionKey: string) => Promise<number>) | null;
      stopCurrentTurn?: ((sessionKey: string, expectedTurnId: string | null) => Promise<number>) | null;
      closeBrowserChat?: ((channel: string, chatId: string) => Promise<void>) | null;
      goalControlHandler?: ((request: any) => Promise<any>) | null;
      activeGoalStopHandler?: ((sessionKey: string) => Promise<boolean>) | null;
      getWebuiQueueSnapshot?: ((sessionKey: string) => WebuiQueueSnapshotDescriptor | Promise<WebuiQueueSnapshotDescriptor>) | null;
      removeQueuedWebuiMessage?: ((sessionKey: string, clientRequestId: string) => RemoveQueuedWebuiMessageResult | Promise<RemoveQueuedWebuiMessageResult>) | null;
      reorderQueuedWebuiMessages?: ((sessionKey: string, orderedIds: string[], expectedRevision: number) => import("../../core/agent-runtime/loop.js").ReorderQueuedMessageResult | Promise<import("../../core/agent-runtime/loop.js").ReorderQueuedMessageResult>) | null;
      steerQueuedWebuiMessage?: ((sessionKey: string, clientRequestId: string, expectedTurnId: string) => SteerQueuedMessageResult | Promise<SteerQueuedMessageResult>) | null;
      stopExpectedTurn?: ((sessionKey: string, expectedTurnId: string) => Promise<"stopped" | "already_finished" | "not_owned">) | null;
    } = {},
  ) {
    if (configOrBus instanceof MessageBus) {
      this.config = defaultConfig();
      this.bus = configOrBus;
    } else {
      this.config = configOrBus ?? defaultConfig();
      this.bus = bus ?? new MessageBus();
    }
    this.sessionManager = options.sessionManager ?? null;
    this.createImSession = options.createImSession;
    this.webuiRuntimeModelName = options.webuiRuntimeModelName ?? null;
    this.webuiRuntimeToolNames = options.webuiRuntimeToolNames ?? null;
    this.webuiRuntimeReady = options.webuiRuntimeReady ?? null;
    this.webuiModelSelectionResolver = options.webuiModelSelectionResolver ?? null;
    this.workspacePath = options.workspacePath
      ? path.resolve(options.workspacePath)
      : null;
    this.cancelActiveTasks = options.cancelActiveTasks ?? null;
    this.stopCurrentTurn = options.stopCurrentTurn ?? null;
    this.closeBrowserChat = options.closeBrowserChat ?? null;
    this.goalControlHandler = options.goalControlHandler ?? null;
    this.activeGoalStopHandler = options.activeGoalStopHandler ?? null;
    this.getWebuiQueueSnapshot = options.getWebuiQueueSnapshot ?? null;
    this.removeQueuedWebuiMessage = options.removeQueuedWebuiMessage ?? null;
    this.reorderQueuedWebuiMessages = options.reorderQueuedWebuiMessages ?? null;
    this.steerQueuedWebuiMessage = options.steerQueuedWebuiMessage ?? null;
    this.stopExpectedTurn = options.stopExpectedTurn ?? null;
    this.initChannels();
  }

  register(channel: BaseChannel): void {
    this.bindImSessionRouter(channel);
    this.channels[channel.name] = channel;
  }

  private bindImSessionRouter(channel: BaseChannel): void {
    if (!this.sessionManager || !isGuiImChannel(channel.name)) return;
    const router = this.imSessionRouter ??= new ImSessionRouter(this.sessionManager, undefined, this.createImSession);
    channel.routeInbound = async message => {
      try {
        return await router.route(message, async confirmation => {
          try { await channel.send(confirmation); }
          catch (error) { channel.lastError = error instanceof Error ? error.message : String(error); }
        });
      } catch (error) {
        channel.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    };
  }

  getChannel(name: string): BaseChannel | null {
    return this.channels[name] ?? null;
  }

  channelCapabilities(name: string): { supportsStreaming: boolean } | null {
    const channel = this.getChannel(normalizeChannelName(name));
    if (!channel) return null;
    return { supportsStreaming: channel.config?.streaming === true };
  }

  channelSection(name: string): Record<string, any> | null {
    return readChannelSection(this.config?.channels, name);
  }

  resolveTranscriptionKey(provider: string): string {
    const providers = this.config?.providers ?? {};
    const section = provider === "openai" ? providers.openai : providers.groq;
    return section?.apiKey ?? section?.api_key ?? "";
  }

  resolveTranscriptionBase(provider: string): string {
    const providers = this.config?.providers ?? {};
    const section = provider === "openai" ? providers.openai : providers.groq;
    return section?.apiBase ?? section?.api_base ?? "";
  }

  candidateChannelNames(): Set<string> {
    const channels = this.config?.channels ?? {};
    const builtinNames = discoverChannelNames();
    const candidateNames = new Set<string>(builtinNames);
    if (channels.modelExtra && typeof channels.modelExtra === "object") {
      for (const key of Object.keys(channels.modelExtra)) candidateNames.add(key);
    }
    for (const [key, value] of Object.entries(channels)) {
      if (value && typeof value === "object" && "enabled" in value) candidateNames.add(key);
    }
    return candidateNames;
  }

  channelRuntimeOptions(name: string): Record<string, any> {
    const options: Record<string, any> = {
      fileMemoryEnabled: this.config?.fileMemory?.enabled === true,
    };
    if (name !== "websocket") return options;

    if (this.sessionManager) {
      options.sessionManager = this.sessionManager;
      const staticDistPath = defaultWebuiDist();
      if (staticDistPath) options.staticDistPath = staticDistPath;
    }
    const workspacePath = this.workspacePath
      ?? this.config?.workspacePath
      ?? this.config?.workspace_path;
    if (workspacePath) options.workspacePath = workspacePath;
    if (this.webuiRuntimeModelName) options.runtimeModelName = this.webuiRuntimeModelName;
    if (this.webuiRuntimeToolNames) options.runtimeToolNames = this.webuiRuntimeToolNames;
    if (this.webuiRuntimeReady) options.runtimeReady = this.webuiRuntimeReady;
    if (this.webuiModelSelectionResolver) {
      options.modelSelectionResolver = this.webuiModelSelectionResolver;
    }
    if (this.cancelActiveTasks) options.cancelActiveTasks = this.cancelActiveTasks;
    if (this.stopCurrentTurn) options.stopCurrentTurn = this.stopCurrentTurn;
    if (this.closeBrowserChat) options.closeBrowserChat = this.closeBrowserChat;
    if (this.goalControlHandler) options.goalControlHandler = this.goalControlHandler;
    if (this.activeGoalStopHandler) options.activeGoalStopHandler = this.activeGoalStopHandler;
    if (this.getWebuiQueueSnapshot) options.getWebuiQueueSnapshot = this.getWebuiQueueSnapshot;
    if (this.removeQueuedWebuiMessage) options.removeQueuedWebuiMessage = this.removeQueuedWebuiMessage;
    if (this.reorderQueuedWebuiMessages) options.reorderQueuedWebuiMessages = this.reorderQueuedWebuiMessages;
    if (this.steerQueuedWebuiMessage) options.steerQueuedWebuiMessage = this.steerQueuedWebuiMessage;
    if (this.stopExpectedTurn) options.stopExpectedTurn = this.stopExpectedTurn;
    return options;
  }

  buildChannel(name: string, section: any): BaseChannel | null {
    const normalized = normalizeChannelName(name);
    const cls = discoverEnabled(new Set([normalized]), { names: discoverChannelNames() })[
      normalized
    ];
    if (!cls) return null;

    const channels = this.config?.channels ?? {};
    const transcriptionProvider = channels.transcriptionProvider ?? "groq";
    const transcriptionKey = this.resolveTranscriptionKey(transcriptionProvider);
    const transcriptionBase = this.resolveTranscriptionBase(transcriptionProvider);
    const transcriptionLanguage = channels.transcriptionLanguage ?? null;

    const channel = new cls(section, this.bus, this.channelRuntimeOptions(normalized));
    channel.transcriptionProvider = transcriptionProvider;
    channel.transcriptionApiKey = transcriptionKey;
    channel.transcriptionApiBase = transcriptionBase;
    channel.transcriptionLanguage = transcriptionLanguage;
    channel.sendProgress = this.resolveBoolOverride(
      section,
      "sendProgress",
      channels.sendProgress ?? true,
    );
    channel.sendToolHints = this.resolveBoolOverride(
      section,
      "sendToolHints",
      channels.sendToolHints ?? false,
    );
    channel.showReasoning = this.resolveBoolOverride(
      section,
      "showReasoning",
      channels.showReasoning ?? true,
    );
    this.bindImSessionRouter(channel);
    return channel;
  }

  initChannels(): void {
    const candidateNames = this.candidateChannelNames();
    const enabledNames = new Set<string>();
    for (const name of candidateNames) {
      const section = this.channelSection(name);
      if (section && typeof section === "object" && Boolean(section.enabled))
        enabledNames.add(name);
    }
    for (const name of enabledNames) {
      const section = this.channelSection(name);
      if (!section) continue;
      try {
        const channel = this.buildChannel(name, section);
        if (!channel) continue;
        this.channels[normalizeChannelName(name)] = channel;
      } catch {
        // A channel with missing optional dependencies should not stop the gateway.
      }
    }
    this.validateAllowFrom();
  }

  validateAllowFrom(): void {
    for (const channel of Object.values(this.channels)) {
      const cfg = channel.config;
      const allow = cfg?.allowFrom;
      if (allow == null || Array.isArray(allow)) continue;
      throw new Error(`${channel.name}.allowFrom must be a list of sender ids`);
    }
  }

  async start(): Promise<void> {
    await this.startAll();
  }

  setChannelSection(name: string, section: Record<string, any>): void {
    const normalized = normalizeChannelName(name);
    const channels = (this.config.channels ??= {});
    if (
      channels.modelExtra &&
      typeof channels.modelExtra === "object" &&
      normalized in channels.modelExtra
    ) {
      channels.modelExtra[normalized] = section;
    }
    // ChannelsConfig also exposes extension channels as direct properties.
    channels[normalized] = section;
  }

  async stopChannelByName(name: string): Promise<void> {
    const normalized = normalizeChannelName(name);
    const channel = this.channels[normalized];
    if (!channel) return;
    try {
      await channel.stop();
    } finally {
      delete this.channels[normalized];
    }
  }

  async configureChannel(
    name: string,
    section: Record<string, any>,
  ): Promise<{ enabled: boolean; running: boolean }> {
    const normalized = normalizeChannelName(name);
    this.setChannelSection(normalized, section);
    await this.stopChannelByName(normalized);

    if (!section.enabled) {
      return { enabled: false, running: false };
    }

    const channel = this.buildChannel(normalized, section);
    if (!channel) {
      return { enabled: false, running: false };
    }

    this.channels[normalized] = channel;
    await channel.start();
    this.ensureOutboundDispatchStarted();
    return { enabled: true, running: channel.isRunning };
  }

  /**
   * Ensure the channel instance has been created with the latest configuration, without starting long polling or external connections.
   *
   * @param name Runtime channel name.
   * @param section Channel config section.
   * @returns Running, refreshed, or newly created channel instance; null when it cannot be built.
   */
  ensureChannelInstance(name: string, section: Record<string, any>): BaseChannel | null {
    const normalized = normalizeChannelName(name);
    this.setChannelSection(normalized, section);
    const existing = this.channels[normalized];
    if (existing?.isRunning) return existing;

    if (!section.enabled) {
      delete this.channels[normalized];
      return null;
    }
    const channel = this.buildChannel(normalized, section);
    if (!channel) return existing ?? null;
    this.channels[normalized] = channel;
    return channel;
  }

  /**
   * Ensure the outbound dispatch loop has started.
   *
   * @remarks When channels are added dynamically and the gateway started with no channels, the reply queue needs an explicit consumer loop start.
   */
  ensureOutboundDispatchStarted(): void {
    if (this.dispatchTask) return;
    this.dispatchTask = this.dispatchOutbound();
    this.notifyRestartDoneIfNeeded();
  }

  async startChannel(name: string, channel: BaseChannel): Promise<void> {
    try {
      await channel.start();
    } catch {
      // Keep other channels available when one integration fails to start.
    }
  }

  async startAll(): Promise<void> {
    if (!Object.keys(this.channels).length) return;
    this.ensureOutboundDispatchStarted();
    await Promise.all(
      Object.entries(this.channels).map(([name, channel]) => this.startChannel(name, channel)),
    );
  }

  async stop(): Promise<void> {
    await this.stopAll();
  }

  async stopAll(): Promise<void> {
    const dispatchTask: any = this.dispatchTask;
    if (dispatchTask) {
      if (typeof dispatchTask.cancel === "function") dispatchTask.cancel();
      else if (typeof dispatchTask.abort === "function") dispatchTask.abort();
      if (typeof dispatchTask.cancel === "function" || typeof dispatchTask.abort === "function") {
        try {
          await dispatchTask;
        } catch {
          // Dispatcher cancellation is expected during shutdown.
        }
      }
    }
    await Promise.all(
      Object.values(this.channels).map(async (channel) => {
        try {
          await channel.stop();
        } catch {
          // Best-effort shutdown.
        }
      }),
    );
    this.dispatchTask = null;
  }

  async dispatch(message: OutboundMessage): Promise<void> {
    const channel = this.channels[message.channel];
    if (!channel) throw new Error(`Channel ${message.channel} is not available`);
    if (MEMMATE_CHANNELS.has(message.channel)) await ChannelManager.sendOnce(channel, message);
    else await this.sendWithRetry(channel, message);
  }

  shouldSendProgress(
    channelName: string,
    { toolHint = false }: { toolHint?: boolean } = {},
  ): boolean {
    const channel = this.channels[channelName];
    if (!channel) return false;
    return toolHint ? channel.sendToolHints : channel.sendProgress;
  }

  resolveBoolOverride(section: any, key: string, fallback: boolean): boolean {
    let value: any;
    if (section && typeof section === "object") {
      value = section[key];
    }
    return typeof value === "boolean" ? value : fallback;
  }

  static fingerprintContent(content: string): string {
    const normalized = content.split(/\s+/).filter(Boolean).join(" ");
    return normalized ? crypto.createHash("sha1").update(normalized).digest("hex") : "";
  }

  fingerprintContent(content: string): string {
    return ChannelManager.fingerprintContent(content);
  }

  shouldSuppressOutbound(msg: OutboundMessage): boolean {
    if (msg.metadata?.agentProgress) return false;
    const fingerprint = this.fingerprintContent(msg.content);
    if (!fingerprint) return false;
    const origin = msg.metadata?.originMessageId;
    if (typeof origin === "string" && origin) {
      const key = `${msg.channel}\0${msg.chatId}\0${origin}`;
      if (this.originReplyFingerprints.get(key) === fingerprint) return true;
      this.originReplyFingerprints.set(key, fingerprint);
    }
    const messageId = msg.metadata?.message_id;
    if (typeof messageId === "string" && messageId) {
      const key = `${msg.channel}\0${msg.chatId}\0${messageId}`;
      this.originReplyFingerprints.set(key, fingerprint);
    }
    return false;
  }

  coalesceStreamDeltas(firstMsg: OutboundMessage): [OutboundMessage, OutboundMessage[]] {
    const targetKey = `${firstMsg.channel}\0${firstMsg.chatId}`;
    let combined = firstMsg.content;
    const finalMetadata = { ...(firstMsg.metadata ?? {}) };
    const pending: OutboundMessage[] = [];
    while (true) {
      const next = this.bus.outbound.getNowait();
      if (!next) break;
      const sameTarget = `${next.channel}\0${next.chatId}` === targetKey;
      const sameStream = next.metadata?.streamId === firstMsg.metadata?.streamId
        && next.metadata?.wecomReqId === firstMsg.metadata?.wecomReqId;
      const isDelta = Boolean(next.metadata?.streamDelta);
      const isEnd = Boolean(next.metadata?.streamEnd);
      if (sameTarget && sameStream && isDelta && !finalMetadata.streamEnd) {
        combined += next.content;
        if (isEnd) {
          finalMetadata.streamEnd = true;
          break;
        }
      } else {
        pending.push(next);
        break;
      }
    }
    return [
      new OutboundMessage({
        channel: firstMsg.channel,
        chatId: firstMsg.chatId,
        content: combined,
        metadata: finalMetadata,
      }),
      pending,
    ];
  }

  static async sendOnce(channel: BaseChannel, msg: OutboundMessage): Promise<void> {
    if (msg.metadata?.reasoningEnd) await channel.sendReasoningEnd(msg.chatId, msg.metadata);
    else if (msg.metadata?.reasoningDelta)
      await channel.sendReasoningDelta(msg.chatId, msg.content, msg.metadata);
    else if (msg.metadata?.reasoning) await channel.sendReasoning(msg);
    else if (msg.metadata?.streamDelta || msg.metadata?.streamEnd)
      await channel.sendDelta(msg.chatId, msg.content, msg.metadata);
    else if (!msg.metadata?.streamed) await channel.send(msg);
  }

  async sendWithRetry(channel: BaseChannel, msg: OutboundMessage): Promise<void> {
    if (MEMMATE_CHANNELS.has(msg.channel)) {
      // One attempt per runtime update, as in MemMate's snapshot router. WeCom owns its receipts.
      try {
        await ChannelManager.sendOnce(channel, msg);
      }
      catch (error) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "CancelledError")) throw error;
        channel.lastError = error instanceof Error ? error.message : String(error);
        if (msg.channel !== "wecom") {
          try { this.pendingImReplies.remember(channel.deliveryRetryMessage(msg), channel.config); }
          catch (storageError) { channel.lastError += `; pending reply storage failed: ${String(storageError)}`; }
        }
        return;
      }
      if (msg.channel !== "wecom") {
        try { this.pendingImReplies.forget(PendingImReplies.key(msg)); channel.lastError = null; }
        catch (error) { channel.lastError = `Pending reply receipt could not be saved: ${String(error)}`; }
      }
      return;
    }
    const maxAttempts = Math.max(Number(this.config?.channels?.sendMaxRetries ?? 3), 1);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await ChannelManager.sendOnce(channel, msg);
        return;
      } catch (err) {
        if (err instanceof Error && (err.name === "AbortError" || err.name === "CancelledError"))
          throw err;
        if (attempt === maxAttempts - 1) return;
        await sleep(SEND_RETRY_DELAYS[Math.min(attempt, SEND_RETRY_DELAYS.length - 1)]);
      }
    }
  }

  private async retryPendingReplies(): Promise<void> {
    if (!Object.values(this.channels).some(channel => channel.isRunning && MEMMATE_CHANNELS.has(channel.name) && channel.name !== "wecom")) return;
    let entries;
    try { entries = this.pendingImReplies.list(); }
    catch (error) {
      for (const channel of Object.values(this.channels)) if (MEMMATE_CHANNELS.has(channel.name)) {
        channel.lastError = `Pending reply storage could not be read: ${String(error)}`;
      }
      return;
    }
    for (const entry of entries) {
      const channel = this.channels[entry.message.channel];
      if (!channel?.isRunning) continue;
      try {
        if (entry.identity !== PendingImReplies.identity(channel.config)) {
          this.pendingImReplies.forget(entry.key);
          continue;
        }
        await ChannelManager.sendOnce(channel, new OutboundMessage(entry.message));
        this.pendingImReplies.forget(entry.key);
        channel.lastError = null;
      } catch (error) {
        channel.lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  async dispatchOutbound(): Promise<void> {
    const pending: OutboundMessage[] = [];
    await this.retryPendingReplies();
    while (true) {
      let msg = pending.length ? pending.shift()! : await this.bus.consumeOutbound();
      await this.retryPendingReplies();
      if (msg.metadata?.reasoningDelta || msg.metadata?.reasoningEnd || msg.metadata?.reasoning) {
        const channel = this.channels[msg.channel];
        if (channel?.showReasoning) await this.sendWithRetry(channel, msg);
        continue;
      }
      if (msg.metadata?.agentProgress) {
        if (msg.metadata?.toolHint && !this.shouldSendProgress(msg.channel, { toolHint: true }))
          continue;
        if (!msg.metadata?.toolHint && !this.shouldSendProgress(msg.channel)) continue;
      }
      if (msg.metadata?.retryWait && msg.channel !== "websocket") continue;
      if (
        msg.metadata?.runtimeModelUpdated &&
        msg.channel === "websocket" &&
        !this.channels.websocket
      )
        continue;
      if (msg.metadata?.streamDelta && !msg.metadata?.streamEnd) {
        const [merged, extraPending] = this.coalesceStreamDeltas(msg);
        msg = merged;
        pending.push(...extraPending);
      }
      const channel = this.channels[msg.channel];
      if (!channel) continue;
      if (!msg.metadata?.streamDelta && !msg.metadata?.streamEnd && !msg.metadata?.streamed) {
        if (this.shouldSuppressOutbound(msg)) continue;
      }
      await this.sendWithRetry(channel, msg);
    }
  }

  notifyRestartDoneIfNeeded(): void {
    const notice = consumeRestartNoticeFromEnv();
    if (!notice) return;
    const channel = this.channels[notice.channel];
    if (!channel) return;
    void this.sendWithRetry(
      channel,
      new OutboundMessage({
        channel: notice.channel,
        chatId: notice.chatId,
        content: formatRestartCompletedMessage(notice.startedAtRaw),
        metadata: { ...(notice.metadata ?? {}) },
      }),
    );
  }

  getStatus(): Record<string, any> {
    return Object.fromEntries(
      Object.entries(this.channels).map(([name, channel]) => [
        name,
        // lastError currently mainly carries Feishu permission errors and similar user-actionable failures for frontend reminders.
        {
          enabled: true,
          running: channel.isRunning,
          lastError: (channel as any).lastError ?? null,
        },
      ]),
    );
  }

  get enabledChannels(): string[] {
    return Object.keys(this.channels);
  }
}
