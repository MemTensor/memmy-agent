import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChannelProviderSchema } from "@memmy/local-api-contracts";
import { readChannelSection } from "../../config/schema.js";
import { MessageBus, OutboundMessage } from "../../core/runtime-messages/index.js";
import type {
  RemoveQueuedWebuiMessageResult,
  SteerQueuedMessageResult,
  WebuiQueueSnapshotDescriptor,
} from "../../core/agent-runtime/loop.js";
import { consumeRestartNoticeFromEnv, formatRestartCompletedMessage } from "../../utils/restart.js";
import { BaseChannel } from "./runtime/base-channel.js";
import { OutboundDispatcher } from "./runtime/outbound-dispatcher.js";
import { ImSessionRouter } from "./runtime/session-router.js";
import type { Session } from "../../core/session/manager.js";
import { isGuiImChannel } from "./runtime/channel-names.js";
import { discoverChannelNames, discoverEnabled, normalizeChannelName } from "./registry.js";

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
  readonly outbound = new OutboundDispatcher(this);
  private imSessionRouter?: ImSessionRouter;
  private readonly createImSession?: (key: string) => Promise<Session>;
  private readonly imAccountId: () => string;
  config: any;
  bus: MessageBus;
  channels: Record<string, BaseChannel> = {};
  dispatchTask: Promise<void> | null = null;
  get originReplyFingerprints() { return this.outbound.originReplyFingerprints; }
  set originReplyFingerprints(value: Map<string, string>) { this.outbound.originReplyFingerprints = value; }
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
      imAccountId?: () => string;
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
    this.imAccountId = options.imAccountId ?? (() => String(this.config.app?.userId || ""));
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

  private getImSessionRouter(): ImSessionRouter | undefined {
    if (!this.sessionManager) return undefined;
    return this.imSessionRouter ??= new ImSessionRouter(this.sessionManager, undefined, this.createImSession, this.imAccountId);
  }

  private bindImSessionRouter(channel: BaseChannel): void {
    if (!isGuiImChannel(channel.name)) return;
    const router = this.getImSessionRouter();
    if (!router) return;
    channel.routeInbound = async (message, direct, imRoute) => {
      try {
        return await router.route(message, async confirmation => {
          try { await channel.send(confirmation); }
          catch (error) { channel.lastError = error instanceof Error ? error.message : String(error); }
        }, direct, imRoute);
      } catch (error) {
        channel.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    };
  }

  async pushScheduleResult(provider: string, content: string): Promise<"delivered"> {
    const router = this.getImSessionRouter();
    if (!router) throw new Error("The IM service has not started yet.");
    const target = ChannelProviderSchema.parse(provider === "weixin" ? "wechat" : provider);
    await router.sendToOwner(target, content, message => {
      const channel = this.getChannel(message.provider === "wechat" ? "weixin" : message.provider);
      if (!channel?.isRunning) throw new Error(`${message.provider} is not connected`);
      return channel.send(new OutboundMessage({
        channel: channel.name, chatId: message.chatId, content: message.text,
        metadata: {
          ...message.metadata,
          ...(message.threadKey ? { thread_id: message.threadKey } : {}),
          ...(message.wecomProactive ? { wecomProactive: true } : {}),
        },
      }));
    });
    return "delivered";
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

  resolveBoolOverride(section: any, key: string, fallback: boolean): boolean {
    let value: any;
    if (section && typeof section === "object") {
      value = section[key];
    }
    return typeof value === "boolean" ? value : fallback;
  }

  dispatch(message: OutboundMessage): Promise<void> {
    return this.outbound.dispatch(message);
  }

  shouldSendProgress(channel: string, options: { toolHint?: boolean } = {}): boolean {
    return this.outbound.shouldSendProgress(channel, options);
  }

  static fingerprintContent = OutboundDispatcher.fingerprintContent;
  static sendOnce = OutboundDispatcher.sendOnce;

  fingerprintContent(content: string): string {
    return this.outbound.fingerprintContent(content);
  }

  shouldSuppressOutbound(message: OutboundMessage): boolean {
    return this.outbound.shouldSuppressOutbound(message);
  }

  coalesceStreamDeltas(message: OutboundMessage): [OutboundMessage, OutboundMessage[]] {
    return this.outbound.coalesceStreamDeltas(message);
  }

  sendWithRetry(channel: BaseChannel, message: OutboundMessage): Promise<void> {
    return this.outbound.sendWithRetry(channel, message);
  }

  dispatchOutbound(): Promise<void> {
    return this.outbound.dispatchOutbound();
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
