import { agentTaskActivity } from "./task-activity.js";
import { billingScope } from "../../providers/billing-turn.js";
import path from "node:path";
import { getWorkspaceStatePath } from "../../config/paths.js";
import { SubagentStore, type SubagentRecord } from "./subagent-store.js";
import type { OutputDelivery } from "./tools/output-location.js";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { AgentHook, AgentHookContext } from "./hook.js";
import { AgentRunner, AgentRunSpec } from "./runner.js";
import { bindToolExecutionRequestContext, RequestContext, ToolContext } from "./tools/context.js";
import type { Tool } from "./tools/base.js";
import { closeNativeSurfacesForTurn, registerComputerUseTurnInterrupt } from "../../tools/computer-use/surface-preview.js";
import { createTurnCancellationBoundary } from "./turn-cancellation-boundary.js";
import { resolveSubagentComputerUseAuthorization, type SubagentComputerUseAuthorization } from "./subagent-computer-use-context.js";
import { ToolLoader } from "./tools/loader.js";
import { ToolRegistry } from "./tools/registry.js";
import { InboundMessage, MessageBus } from "../runtime-messages/index.js";
import { AgentDefaults, Config } from "../../config/schema.js";
import { readTemplate } from "../../templates/index.js";
import { ContextBuilder } from "./context.js";
import { SkillsLoader } from "./skills.js";
import type { ActualModelContext } from "../../providers/model-catalog.js";

export class SubagentStatus {
  static PENDING = "pending";
  static RUNNING = "running";
  static COMPLETE = "complete";
  static FAILED = "failed";
  static CANCELLED = "cancelled";

  taskId: string;
  label: string;
  taskDescription: string;
  startedAt: number;
  phase: string;
  iteration: number;
  toolEvents: Record<string, any>[];
  usage: Record<string, any>;
  stopReason: string | null;
  error: string | null;

  constructor({
    taskId,
    label,
    taskDescription,
    startedAt,
    phase = "initializing",
    iteration = 0,
    toolEvents,
    usage = {},
    stopReason,
    error = null,
  }: {
    taskId?: string;
    label: string;
    taskDescription?: string;
    startedAt?: number;
    phase?: string;
    iteration?: number;
    toolEvents?: Record<string, any>[];
    usage?: Record<string, any>;
    stopReason?: string | null;
    error?: string | null;
  }) {
    const id = taskId ?? randomUUID().slice(0, 8);
    this.taskId = id;
    this.label = label;
    this.taskDescription = taskDescription ?? "";
    this.startedAt = startedAt ?? performance.now() / 1000;
    this.phase = phase;
    this.iteration = iteration;
    this.toolEvents = toolEvents ?? [];
    this.usage = usage;
    this.stopReason = stopReason ?? null;
    this.error = error;
  }
}

export class SubagentHook extends AgentHook {
  taskId: string;
  status: SubagentStatus | null;
  private requestContext: RequestContext | null;
  private checkpoint?: (messages: Record<string, any>[]) => void;

  constructor(taskId: string, status: SubagentStatus | null = null, requestContext: RequestContext | null = null, checkpoint?: (messages: Record<string, any>[]) => void) {
    super();
    this.taskId = taskId;
    this.status = status;
    this.requestContext = requestContext;
    this.checkpoint = checkpoint;
  }

  override async beforeExecuteTools(context: AgentHookContext): Promise<void> {
    this.checkpoint?.(context.messages);
    if (this.requestContext) bindToolExecutionRequestContext(context, this.requestContext);
  }

  override async afterIteration(context: AgentHookContext): Promise<void> {
    this.checkpoint?.(context.messages);
    if (!this.status) return;
    this.status.iteration = context.iteration ?? this.status.iteration;
    this.status.toolEvents = [...(context.toolEvents ?? [])];
    this.status.usage = { ...(context.usage ?? {}) };
    if (context.error) this.status.error = String(context.error);
  }
}

function renderInlineTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => values[key] ?? "");
}

function renderSkillsSummaryBlock(template: string, skillsSummary: string): string {
  return template.replace(/\{%\s*if skillsSummary\s*%\}([\s\S]*?)\{%\s*endif\s*%\}/g, (_match, body) => (skillsSummary ? body : ""));
}

type SubagentManagerInit = {
  stateDir?: string;
  onStateChange?: (parentSessionKey: string, records: SubagentRecord[]) => void;
  provider?: any;
  workspace?: string;
  bus?: MessageBus;
  model?: string | null;
  contextWindowTokens?: number;
  toolsConfig?: any;
  restrictToWorkspace?: boolean;
  disabledSkills?: string[];
  maxIterations?: number;
  maxConcurrent?: number;
  maxConcurrentSubagents?: number;
  maxToolResultChars?: number;
  toolResultCompressionEnabled?: boolean;
  llmWallTimeoutForSession?: (sessionKey?: string | null) => number | null;
  lifecycleHook?: (() => AgentHook | null) | null;
  computerUseTools?: (() => readonly Tool[]) | null;
};

type CancelableSubagentTask = Promise<void> & {
  abort: () => boolean;
  cancel: () => boolean;
  done: () => boolean;
  cancelled: () => boolean;
  signal: AbortSignal;
};

export class SubagentManager {
  readonly store: SubagentStore;
  private readonly onStateChange?: SubagentManagerInit["onStateChange"];
  provider: any;
  workspace: string;
  bus: MessageBus;
  model: string | null;
  contextWindowTokens: number;
  toolsConfig: any;
  restrictToWorkspace: boolean;
  disabledSkills: Set<string>;
  maxToolResultChars: number;
  toolResultCompressionEnabled: boolean;
  maxIterations: number;
  maxConcurrent: number;
  maxConcurrentSubagents: number;
  runner: AgentRunner;
  tasks = new Map<string, any>();
  runningTasks: Map<string, Promise<void> & Partial<CancelableSubagentTask>> = new Map();
  taskStatuses: Map<string, SubagentStatus> = new Map();
  sessionTasks: Map<string, Set<string>> = new Map();
  private llmWallTimeoutForSession?: (sessionKey?: string | null) => number | null;
  private lifecycleHook: (() => AgentHook | null) | null;
  private computerUseTools: (() => readonly Tool[]) | null;
  private taskOrigins = new Map<string, Record<string, any>>();
  private taskComputerUseContexts = new Map<string, RequestContext>();
  private stoppedStatuses = new WeakSet<SubagentStatus>();
  private startingTasks = new Map<string, AbortController>();

  constructor(init: SubagentManagerInit = {}) {
    const defaults = new AgentDefaults();
    this.provider = init.provider ?? null;
    this.workspace = path.resolve(String(init.workspace ?? defaults.workspace ?? process.cwd()));
    this.bus = init.bus ?? new MessageBus();
    this.model = init.model ?? this.provider?.getDefaultModel?.() ?? this.provider?.model ?? null;
    this.contextWindowTokens = init.contextWindowTokens ?? defaults.contextWindowTokens;
    this.toolsConfig = init.toolsConfig ?? new Config().tools;
    this.restrictToWorkspace = init.restrictToWorkspace ?? false;
    this.disabledSkills = new Set(init.disabledSkills ?? []);
    this.maxToolResultChars = init.maxToolResultChars ?? defaults.maxToolResultChars;
    this.toolResultCompressionEnabled = init.toolResultCompressionEnabled ?? defaults.toolResultCompressionEnabled;
    this.maxIterations = init.maxIterations ?? defaults.maxToolIterations;
    this.maxConcurrent = init.maxConcurrent ?? init.maxConcurrentSubagents ?? defaults.maxConcurrentSubagents;
    this.maxConcurrentSubagents = this.maxConcurrent;
    this.runner = new AgentRunner(this.provider);
    this.llmWallTimeoutForSession = init.llmWallTimeoutForSession;
    this.lifecycleHook = init.lifecycleHook ?? null;
    this.computerUseTools = init.computerUseTools ?? null;
    this.store = new SubagentStore(init.stateDir ?? path.join(getWorkspaceStatePath(this.workspace), "subagents"));
    this.onStateChange = init.onStateChange;
    for (const key of new Set(this.store.list().map(record => record.parentSessionKey))) this.publishState(key);
  }

  private getLifecycleHook(): AgentHook | null {
    return this.lifecycleHook?.() ?? null;
  }

  private subagentContext(
    taskId: string,
    task: string,
    label: string,
    origin: Record<string, any>,
    status: SubagentStatus,
    extra: Record<string, any> = {},
  ): AgentHookContext {
    return new AgentHookContext({
      sessionKey: origin.sessionKey ?? null,
      reason: extra.reason ?? null,
      subagent: {
        taskId,
        label,
        task,
        origin,
        phase: status.phase,
        status: status.phase,
        stopReason: status.stopReason,
        error: status.error,
        ...extra,
      },
    });
  }

  private async emitSubagentStart(taskId: string, task: string, label: string, origin: Record<string, any>, status: SubagentStatus): Promise<void> {
    await this.getLifecycleHook()?.subagentStart(this.subagentContext(taskId, task, label, origin, status, { reason: "spawn" }));
  }

  private async emitSubagentStop(
    taskId: string,
    task: string,
    label: string,
    origin: Record<string, any>,
    status: SubagentStatus,
    extra: Record<string, any> = {},
  ): Promise<void> {
    if (this.stoppedStatuses.has(status)) return;
    this.stoppedStatuses.add(status);
    await this.getLifecycleHook()?.subagentStop(this.subagentContext(taskId, task, label, origin, status, extra));
  }

  subagentToolsConfig(): any {
    return {
      ...this.toolsConfig,
      restrictToWorkspace: this.restrictToWorkspace,
    };
  }

  buildTools(
    workspace: string | null = null,
    toolsConfig: any = null,
    readonlySkillRoots: readonly string[] = [],
  ): ToolRegistry {
    const root = path.resolve(workspace ?? this.workspace);
    const ctx = new ToolContext({
      config: toolsConfig ?? this.subagentToolsConfig(),
      workspace: root,
      readonlySkillRoots,
    });
    return new ToolLoader({ workspace: root, ctx }).loadRegistry(ctx, { scope: "subagent" });
  }

  setProvider(provider: any, model: string, contextWindowTokens = this.contextWindowTokens): void {
    this.provider = provider;
    this.model = model;
    this.contextWindowTokens = contextWindowTokens;
    this.runner.provider = provider;
  }

  async spawn(input: string | {
    task?: string;
    label?: string | null;
    originChannel?: string;
    originChatId?: string;
    sessionKey?: string | null;
    originMessageId?: string | null;
    temperature?: number | null;
    workspace?: string | null;
    readonlySkillRoots?: readonly string[];
    provider?: any;
    model?: string | null;
    contextWindowTokens?: number;
    modelPreset?: string | null;
    modelProvider?: string | null;
    actualModelContext?: ActualModelContext | null;
    computerUseAuthorization?: SubagentComputerUseAuthorization | null;
    outputLocation?: OutputDelivery;
    media?: readonly string[];
    resumeTaskId?: string;
    parentTurnId?: string | null;
  }, label: string | null = null, originChannel = "cli", originChatId = "direct", sessionKey: string | null = null, originMessageId: string | null = null, temperature: number | null = null): Promise<string> {
    const args = typeof input === "string" ? { task: input, label, originChannel, originChatId, sessionKey, originMessageId, temperature } : input;
    const owner = billingScope.getStore()?.turn;
    const task = String(args.task ?? "");
    const parentKey = args.sessionKey ?? sessionKey ?? `${args.originChannel ?? originChannel}:${args.originChatId ?? originChatId}`;
    if (this.getRunningCountBySession(parentKey) >= this.maxConcurrentSubagents) {
      return `Cannot spawn subagent: concurrency limit reached (${this.maxConcurrentSubagents}/${this.maxConcurrentSubagents} running). Wait for a running subagent to complete before spawning a new one.`;
    }
    const previous = args.resumeTaskId ? this.store.get(args.resumeTaskId) : undefined;
    if (previous?.pausedByTurnId || (args.parentTurnId && this.store.list(parentKey)
      .some(record => record.pausedByTurnId === args.parentTurnId))) {
      return "Error: this delegation is paused. Wait for the user to continue the parent task.";
    }
    if (args.resumeTaskId && (!previous || previous.parentSessionKey !== parentKey || previous.state !== "interrupted")) {
      return "Error: only an interrupted subagent belonging to this parent can be continued.";
    }
    const taskId = args.resumeTaskId ?? randomUUID();
    const turnId = `subagent:${randomUUID()}`;
    const displayLabel = args.label ?? (task.length > 30 ? `${task.slice(0, 30)}...` : task);
    const origin = {
      channel: args.originChannel ?? originChannel,
      chatId: args.originChatId ?? originChatId,
      sessionKey: parentKey,
      media: [...(args.media ?? previous?.media ?? [])],
      workspace: path.resolve(args.workspace ?? this.workspace),
      readonlySkillRoots: Object.freeze([...(args.readonlySkillRoots ?? [])]),
      provider: args.provider ?? this.provider,
      model: args.model ?? this.model,
      contextWindowTokens: args.contextWindowTokens ?? this.contextWindowTokens,
      modelPreset: args.modelPreset ?? null,
      modelProvider: args.modelProvider ?? null,
      actualModelContext: args.actualModelContext == null
        ? null
        : Object.freeze({
            ...args.actualModelContext,
            capabilities: Object.freeze([...args.actualModelContext.capabilities]),
          }),
      turnId,
    };
    const status = new SubagentStatus({
      taskId,
      label: displayLabel,
      taskDescription: task,
      startedAt: performance.now() / 1000,
    });
    this.taskStatuses.set(taskId, status);
    this.tasks.set(taskId, status);
    this.taskOrigins.set(taskId, origin);
    const computerUseContext = resolveSubagentComputerUseAuthorization(args.computerUseAuthorization);
    if (computerUseContext) this.taskComputerUseContexts.set(taskId, computerUseContext);
    const controller = new AbortController();
    this.startingTasks.set(taskId, controller);
    const siblings = this.sessionTasks.get(parentKey) ?? new Set<string>();
    siblings.add(taskId);
    this.sessionTasks.set(parentKey, siblings);
    try {
      if (previous) this.store.update(taskId, {
        parentTurnId: args.parentTurnId ?? previous.parentTurnId,
        state: "running", report: null, consumed: false, resultTurnId: null,
      });
      else this.store.create({
        taskId, parentSessionKey: parentKey, parentTurnId: args.parentTurnId ?? null,
        task, label: displayLabel, state: "running", channel: origin.channel, chatId: origin.chatId,
        workspace: origin.workspace, readonlySkillRoots: [...origin.readonlySkillRoots],
        media: origin.media, temperature: args.temperature ?? temperature,
        originMessageId: args.originMessageId ?? originMessageId,
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), report: null, consumed: false,
        ...(owner ? { billingTurnId: owner.id } : {}),
      });
      this.publishState(parentKey);
      await this.emitSubagentStart(taskId, task, displayLabel, origin, status);
      if (controller.signal.aborted) throw new Error("Subagent cancelled before startup");
    } catch (error) {
      this.taskStatuses.delete(taskId);
      this.tasks.delete(taskId);
      this.taskOrigins.delete(taskId);
      this.taskComputerUseContexts.delete(taskId);
      this.startingTasks.delete(taskId);
      siblings.delete(taskId);
      if (siblings.size === 0) this.sessionTasks.delete(parentKey);
      if (!this.store.get(taskId)?.pausedByTurnId) {
        this.store.update(taskId, { state: controller.signal.aborted ? "cancelled" : "interrupted" });
      }
      this.publishState(parentKey);
      if (controller.signal.aborted) {
        status.phase = SubagentStatus.CANCELLED;
        await this.emitSubagentStop(taskId, task, displayLabel, origin, status,
          { reason: "cancelled", finalStatus: "cancelled", result: null, error: null });
        return `Subagent [${displayLabel}] cancelled before startup.`;
      }
      throw error;
    }

    let cancelled = false;
    let settled = false;
    const running = billingScope.run({ turn: owner }, () => this.runSubagent(
      taskId,
      task,
      displayLabel,
      origin,
      status,
      args.originMessageId ?? originMessageId,
      args.temperature ?? temperature,
      { signal: controller.signal, outputLocation: args.outputLocation?.forChild() },
    ))
      .finally(() => {
        settled = true;
        this.runningTasks.delete(taskId);
        this.taskStatuses.delete(taskId);
        this.tasks.delete(taskId);
        this.taskOrigins.delete(taskId);
        this.taskComputerUseContexts.delete(taskId);
        const key = origin.sessionKey;
        if (key) {
          const ids = this.sessionTasks.get(key);
          ids?.delete(taskId);
          if (ids && ids.size === 0) this.sessionTasks.delete(key);
        }
      }) as CancelableSubagentTask;
    const abort = (): boolean => {
      if (settled) return false;
      cancelled = true;
      if (!controller.signal.aborted) controller.abort();
      return true;
    };
    running.abort = abort;
    running.cancel = abort;
    running.done = () => settled;
    running.cancelled = () => cancelled || controller.signal.aborted;
    running.signal = controller.signal;
    this.runningTasks.set(taskId, running);
    void running.catch(error => console.warn("Subagent execution or persistence failed", error));
    this.startingTasks.delete(taskId);
    // The parent may not confirm delivery while a child can still write its files.
    args.outputLocation?.track(() => !settled);
    if (origin.sessionKey) {
      const ids = this.sessionTasks.get(origin.sessionKey) ?? new Set<string>();
      ids.add(taskId);
      this.sessionTasks.set(origin.sessionKey, ids);
    }
    return `Subagent [${displayLabel}] started (id: ${taskId}). I'll notify you when it completes.`;
  }

  async runSubagent(...args: Parameters<SubagentManager["runSubagentTask"]>): Promise<void> {
    return agentTaskActivity.run(() => this.runSubagentTask(...args), args[7]?.signal);
  }

  private async runSubagentTask(
    taskId: string,
    task: string,
    label: string,
    origin: Record<string, any>,
    status: SubagentStatus,
    originMessageId: string | null = null,
    temperature: number | null = null,
    { signal = null, outputLocation }: { signal?: AbortSignal | null; outputLocation?: OutputDelivery } = {},
  ): Promise<void> {
    let finalStatus = "error";
    let resultText: string | null = null;
    let stopError: string | null = null;
    const isCancelled = (): boolean => Boolean(signal?.aborted);
    const turnId = origin.turnId ?? `subagent:${randomUUID()}`;
    const sessKey = origin.sessionKey ?? `${origin.channel}:${origin.chatId}`;
    const surfaceScope = { sessionKey: sessKey, channel: origin.channel, chatId: origin.chatId, turnId };
    const inherited = this.taskComputerUseContexts.get(taskId);
    const authorized = inherited instanceof RequestContext && inherited.sessionKey === sessKey
      && inherited.channel === origin.channel && inherited.chatId === origin.chatId
      && inherited.metadata.computerUseInteractive === true
      && inherited.metadata.computerUseInteractiveReason === 'interactive-user-message';
    const requestContext = new RequestContext({
      channel: origin.channel, chatId: origin.chatId, sessionKey: sessKey,
      workspace: path.resolve(origin.workspace ?? this.workspace),
      messageId: authorized ? inherited.messageId : null,
      metadata: {
        ...(authorized ? structuredClone(inherited.metadata) : {}), turnId, turn_id: turnId,
        computerUseInteractive: authorized,
        computerUseInteractiveReason: authorized ? 'interactive-user-message' : 'subagent-user-authorization-missing',
      },
    });
    const boundary = createTurnCancellationBoundary({ turnId, signal });
    const releaseInterrupt = authorized ? registerComputerUseTurnInterrupt(surfaceScope,
      async () => await this.cancelTask(taskId, sessKey) ? 'stopped' : 'already_finished') : null;
    try {
      status.phase = "running";
      const workspace = path.resolve(origin.workspace ?? this.workspace);
      const readonlySkillRoots = Array.isArray(origin.readonlySkillRoots)
        ? origin.readonlySkillRoots
        : [];
      const tools = this.buildTools(workspace, null, readonlySkillRoots);
      for (const tool of this.computerUseTools?.() ?? []) tools.register(tool);
      const history = this.store.messages(taskId);
      const messages = history.length ? history : [
        { role: "system", content: this.buildSubagentPrompt(workspace) },
        { role: "user", content: new ContextBuilder({ workspace }).buildUserContent(task, origin.media) },
      ];
      if (history.length) messages.push({ role: "user", content: `Continue the interrupted task from the saved progress. A tool call without a saved result has an unknown outcome; inspect the current state before repeating side effects.\n\nTask: ${task}` });
      this.store.update(taskId, {}, messages);
      const provider = origin.provider ?? this.provider;
      const model = origin.model ?? this.model;
      const contextWindowTokens = origin.contextWindowTokens ?? this.contextWindowTokens;
      const result = await this.runner.run(new AgentRunSpec({
        messages,
        provider,
        tools,
        model,
        maxTokens: provider?.generation?.maxTokens,
        contextWindowTokens,
        temperature: temperature ?? undefined,
        maxIterations: this.maxIterations,
        maxToolResultChars: this.maxToolResultChars,
        toolResultCompressionEnabled: this.toolResultCompressionEnabled,
        maxIterationsMessage: "The subagent reached its iteration limit before completing the task; its report may be incomplete.",
        maxIterationsFinalPrompt: readTemplate("agent/subagent-max-iterations-final-response.md").trim(),
        errorMessage: null,
        failOnToolError: true,
        checkpointCallback: async (payload: Record<string, any>) => {
          status.phase = String(payload.phase ?? status.phase);
          status.iteration = Number(payload.iteration ?? status.iteration);
        },
        sessionKey: origin.sessionKey ?? null,
        workspace,
        outputLocation,
        llmTimeoutS: this.llmWallTimeoutForSession?.(sessKey) ?? null,
        abortSignal: signal,
        turnId,
        boundary,
        hook: new SubagentHook(taskId, status, requestContext, messages => this.store.update(taskId, {}, messages)),
        actualModelContext: origin.actualModelContext ?? null,
      }));
      if (isCancelled()) {
        status.phase = SubagentStatus.CANCELLED;
        finalStatus = "cancelled";
        return;
      }
      status.phase = "done";
      status.stopReason = result.stopReason;
      if (status.stopReason === "toolError") {
        status.toolEvents = [...(result.toolEvents ?? [])];
        finalStatus = "error";
        resultText = SubagentManager.formatPartialProgress(result);
        await this.announceResult(taskId, label, task, resultText, origin, "error", originMessageId);
      } else if (status.stopReason === "error") {
        finalStatus = "error";
        const errorText = (result as any).error ?? "Error: subagent execution failed.";
        resultText = errorText;
        stopError = errorText;
        await this.announceResult(taskId, label, task, errorText, origin, "error", originMessageId);
      } else {
        finalStatus = "ok";
        resultText = result.finalContent || "Task completed but no final response was generated.";
        await this.announceResult(taskId, label, task, resultText, origin, "ok", originMessageId);
      }
    } catch (error) {
      if (isCancelled()) {
        status.phase = SubagentStatus.CANCELLED;
        finalStatus = "cancelled";
        return;
      }
      status.phase = "error";
      status.error = (error as Error).message;
      finalStatus = "error";
      stopError = (error as Error).message;
      resultText = `Error: ${(error as Error).message}`;
      await this.announceResult(taskId, label, task, resultText, origin, "error", originMessageId);
    } finally {
      releaseInterrupt?.();
      boundary.close(isCancelled() ? 'aborted' : 'ended');
      await closeNativeSurfacesForTurn(surfaceScope);
      // A pause has already recorded the checkpoint. Unwinding the aborted runner must not cancel it.
      if (!this.store.get(taskId)?.pausedByTurnId) {
        this.store.update(taskId, { state: isCancelled() ? "cancelled" : finalStatus === "ok" ? "complete" : "failed" });
      }
      this.publishState(sessKey);
      await this.emitSubagentStop(taskId, task, label, origin, status, {
        reason: isCancelled() ? "cancelled" : "completed",
        result: resultText,
        finalStatus,
        error: stopError,
      });
    }
  }

  async announceResult(
    taskId: string,
    label: string,
    task: string,
    result: string,
    origin: Record<string, any>,
    status: string,
    originMessageId: string | null = null,
  ): Promise<void> {
    const statusText = status === "ok" ? "completed successfully" : "failed";
    const record = this.store.get(taskId);
    if (record?.pausedByTurnId) return;
    const template = readTemplate("agent/subagent-announce.md");
    const content = renderInlineTemplate(template, {
      label,
      statusText,
      task,
      result,
    }) + `\n[Subagent result ${taskId}]`;
    this.store.update(taskId, { report: content, consumed: false, state: status === "ok" ? "complete" : "failed" });
    const override = origin.sessionKey ?? `${origin.channel}:${origin.chatId}`;
    const owner = billingScope.getStore()?.turn;
    const metadata: Record<string, any> = {
      ...(owner ? { subagentBillingTurnId: owner.id } : {}),
      injectedEvent: "subagentResult",
      subagentTaskId: taskId,
      subagentParentTurnId: record?.parentTurnId,
      ...(origin.modelPreset
        ? {
            model_preset: origin.modelPreset,
            model_provider: origin.modelProvider ?? null,
            model: origin.model ?? null,
          }
        : {}),
    };
    if (originMessageId) metadata.originMessageId = originMessageId;
    const msg = new InboundMessage({
      channel: "system",
      senderId: "subagent",
      subagentBillingTurn: owner,
      chatId: `${origin.channel}:${origin.chatId}`,
      content,
      sessionKeyOverride: override,
      metadata,
    });
    try { await this.bus.publishInbound(msg); }
    catch (error) { console.warn("Subagent report is saved; notification delivery failed", error); }
  }

  private publishState(parentSessionKey: string): void {
    this.onStateChange?.(parentSessionKey, this.store.list(parentSessionKey));
  }

  listTasks(parentSessionKey: string): SubagentRecord[] {
    return this.store.list(parentSessionKey);
  }

  /** Mark the whole group before yielding. Even reports already on the bus must stay held. */
  async pauseTurn(sessionKey: string, turnId: string): Promise<number> {
    const records = this.store.list(sessionKey);
    const parents = new Set([turnId]);
    for (const record of records) {
      if (record.resultTurnId === turnId && record.parentTurnId) parents.add(record.parentTurnId);
    }
    const group = records.filter(record => record.parentTurnId && parents.has(record.parentTurnId)
      && !record.pausedByTurnId && record.state !== "cancelled");
    if (!group.length) return 0;
    const running: string[] = [];
    for (const record of group) {
      if (record.state === "running") running.push(record.taskId);
      this.store.update(record.taskId, {
        pausedByTurnId: turnId,
        ...(record.state === "running" ? { state: "interrupted" } : {}),
      });
    }
    const cancellations = running.map(taskId => this.cancelTask(taskId, sessionKey));
    this.publishState(sessionKey);
    await Promise.all(cancellations);
    return group.length;
  }

  continueTurn(sessionKey: string, pausedTurnId: string, turnId: string): void {
    let changed = false;
    for (const record of this.store.list(sessionKey)) {
      if (record.pausedByTurnId !== pausedTurnId) continue;
      this.store.update(record.taskId, { pausedByTurnId: null, parentTurnId: turnId });
      changed = true;
    }
    if (changed) this.publishState(sessionKey);
  }

  shouldSkipResult(message: InboundMessage): boolean {
    const record = this.store.get(message.metadata?.subagentTaskId);
    const parent = message.metadata?.subagentParentTurnId;
    return Boolean(record && (record.consumed || record.pausedByTurnId
      || (parent && parent !== record.parentTurnId)));
  }

  pendingResults(parentSessionKey: string): SubagentRecord[] {
    return this.store.list(parentSessionKey).filter(record => record.report !== null && !record.consumed && !record.pausedByTurnId);
  }

  async replayPendingResults(parentExists: (key: string) => boolean): Promise<void> {
    const records = this.store.list();
    // Keep completed siblings available for the explicit continuation, without starting a result turn.
    const paused = new Set(records.filter(record => record.state === "interrupted" && record.parentTurnId
      && record.parentSessionKey.startsWith("websocket:"))
      .map(record => record.parentSessionKey + "\0" + record.parentTurnId));
    const scheduled = new Set<string>();
    for (const record of records) {
      if (paused.has(record.parentSessionKey + "\0" + record.parentTurnId)) continue;
      if (record.pausedByTurnId || !record.report || record.consumed || scheduled.has(record.parentSessionKey) || !parentExists(record.parentSessionKey)) continue;
      scheduled.add(record.parentSessionKey);
      await this.bus.publishInbound(new InboundMessage({
        channel: "system", senderId: "subagent", chatId: `${record.channel}:${record.chatId}`,
        content: record.report, sessionKeyOverride: record.parentSessionKey,
        metadata: { injectedEvent: "subagentResult", subagentTaskId: record.taskId, subagentParentTurnId: record.parentTurnId,
          subagentBillingTurnId: record.billingTurnId, originMessageId: record.originMessageId },
      }));
    }
  }

  acknowledgeResults(parentSessionKey: string, messages: Record<string, any>[], resultTurnId: string | null = null): void {
    const texts = messages.filter(message => message.role === "user" || message.role === "assistant")
      .flatMap(message => typeof message.content === "string" ? [message.content]
        : Array.isArray(message.content) ? message.content.filter(block => block?.type === "text").map(block => block.text) : []);
    let changed = false;
    for (const record of this.pendingResults(parentSessionKey)) {
      if (texts.some(text => typeof text === "string" && text.includes(record.report!))) {
        this.store.update(record.taskId, { consumed: true, resultTurnId });
        changed = true;
      }
    }
    if (changed) this.publishState(parentSessionKey);
  }

  static formatPartialProgress(result: any): string {
    const events = result.toolEvents ?? [];
    const completed = events.filter((event: any) => event.status === "ok");
    const failure = [...events].reverse().find((event: any) => event.status === "error");
    const lines: string[] = [];
    if (completed.length) {
      lines.push("Completed steps:");
      for (const event of completed.slice(-3)) lines.push(`- ${event.name}: ${event.detail}`);
    }
    if (failure) {
      if (lines.length) lines.push("");
      lines.push("Failure:");
      lines.push(`- ${failure.name}: ${failure.detail}`);
    }
    const error = result.error;
    if (error && !failure) {
      if (lines.length) lines.push("");
      lines.push("Failure:");
      lines.push(`- ${error}`);
    }
    return lines.join("\n") || error || "Error: subagent execution failed.";
  }

  buildSubagentPrompt(workspace: string = this.workspace): string {
    const skillsSummary = new SkillsLoader(this.workspace, null, this.disabledSkills).buildSkillsSummary();
    const template = renderSkillsSummaryBlock(
      readTemplate("agent/subagent-system.md")
        .replace(/\{%\s*include 'agent\/snippets\/untrusted-content\.md'\s*%\}/g, readTemplate("agent/snippets/untrusted-content.md"))
        .replace(/\{%\s*include 'agent\/verification-contract\.md'\s*%\}/g, readTemplate("agent/verification-contract.md")),
      skillsSummary,
    );
    return renderInlineTemplate(template, {
      timeContext: ContextBuilder.buildRuntimeContext?.(null, null) ?? "",
      workspace,
      skillsSummary,
    });
  }

  async cancelTask(taskId: string, sessionKey?: string): Promise<boolean> {
    if (sessionKey && !this.sessionTasks.get(sessionKey)?.has(taskId)) return false;
    const starting = this.startingTasks.get(taskId);
    if (starting) {
      starting.abort();
      return true;
    }
    const task = this.runningTasks.get(taskId);
    const done = typeof task?.done === 'function' ? task.done() : Boolean((task as any)?.settled);
    if (!task || done) return false;
    const didCancel = typeof task.cancel === 'function' ? task.cancel() !== false
      : typeof task.abort === 'function' ? task.abort() !== false : false;
    if (!didCancel) return false;
    const status = this.taskStatuses.get(taskId);
    if (status) {
      status.phase = SubagentStatus.CANCELLED;
      await this.emitSubagentStop(taskId, status.taskDescription, status.label,
        this.taskOrigins.get(taskId) ?? { sessionKey }, status,
        { reason: 'cancelled', finalStatus: 'cancelled', result: null, error: null });
    }
    await Promise.resolve(task).catch(() => undefined);
    this.runningTasks.delete(taskId);
    this.taskStatuses.delete(taskId);
    this.tasks.delete(taskId);
    this.taskOrigins.delete(taskId);
    this.taskComputerUseContexts.delete(taskId);
    if (sessionKey) {
      const ids = this.sessionTasks.get(sessionKey);
      ids?.delete(taskId);
      if (ids?.size === 0) this.sessionTasks.delete(sessionKey);
    }
    return true;
  }

  async cancelBySession(sessionKey: string): Promise<number> {
    const ids = [...(this.sessionTasks.get(sessionKey) ?? [])].filter((id) => this.runningTasks.has(id) || this.startingTasks.has(id));
    const outcomes = await Promise.all(ids.map(id => this.cancelTask(id, sessionKey)));
    this.sessionTasks.delete(sessionKey);
    return outcomes.filter(Boolean).length;
  }

  getRunningCount(): number {
    return this.runningTasks.size;
  }

  getRunningCountBySession(sessionKey?: string | null): number {
    if (!sessionKey) return 0;
    const ids = this.sessionTasks.get(sessionKey) ?? new Set<string>();
    return [...ids].filter((id) => this.runningTasks.has(id) || this.startingTasks.has(id)).length;
  }
}
