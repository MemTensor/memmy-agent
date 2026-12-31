import { Tool, type ToolExecutionContext } from "./base.js";
import { RequestContextStore } from "./context.js";
import { delegateSubagentComputerUse } from "../subagent-computer-use-context.js";

export class SpawnTool extends Tool {
  static scopes = new Set(["core"]);
  manager: any;
  originChannel = "cli";
  originChatId = "direct";
  sessionKey = "cli:direct";
  originMessageId: string | null = null;
  workspace: string | null = null;
  readonlySkillRoots: readonly string[];
  protected readonly requestContext = new RequestContextStore();

  constructor(options: { manager?: any; readonlySkillRoots?: readonly string[] } | any = {}) {
    super();
    this.manager = options && typeof options === "object" && "manager" in options ? options.manager : options;
    this.readonlySkillRoots = Object.freeze(
      options && typeof options === "object" && Array.isArray(options.readonlySkillRoots)
        ? [...options.readonlySkillRoots]
        : [],
    );
  }

  static enabled(ctx: any): boolean {
    return Boolean(ctx?.subagentManager);
  }

  static create(ctx: any): Tool {
    return new SpawnTool({
      manager: ctx?.subagentManager,
      readonlySkillRoots: ctx?.readonlySkillRoots ?? [],
    });
  }

  get name(): string {
    return "spawn";
  }

  get description(): string {
    return "Spawn an independent subagent task. For parallel work in different native application windows, assign one task per window. Current-turn attachments are inherited. Use list_subagents to inspect saved tasks and resume_task_id to explicitly continue an interrupted task. Each task has its own Computer Use state and Stop control; stopping or failing one task leaves sibling tasks running.";
  }

  get parameters(): Tool["parameters"] {
    return {
      type: "object",
      properties: {
        task: { type: "string" },
        label: { type: "string" },
        resume_task_id: { type: "string", description: "Continue this interrupted child from its saved conversation; task is optional when continuing." },
        temperature: { type: "number", minimum: 0, maximum: 2 },
      },
      required: [],
    };
  }

  setContext(ctx: any): void {
    this.requestContext.set(ctx);
    this.originChannel = ctx.channel ?? "cli";
    this.originChatId = ctx.chatId ?? "direct";
    this.sessionKey = ctx.sessionKey ?? `${this.originChannel}:${this.originChatId}`;
    this.originMessageId = ctx.messageId ?? null;
    this.workspace = ctx.workspace ?? null;
  }

  async execute(params: { task?: string; label?: string; temperature?: number; resume_task_id?: string } = {}, context?: ToolExecutionContext): Promise<string> {
    if (!this.manager || typeof this.manager.spawn !== "function") {
      return "Error: subagent manager is unavailable; cannot spawn subagent.";
    }
    const requestContext = this.requestContext.get();
    const originChannel = requestContext?.channel ?? this.originChannel;
    const originChatId = requestContext?.chatId ?? this.originChatId;
    const sessionKey = requestContext
      ? (requestContext.sessionKey ?? `${originChannel}:${originChatId}`)
      : this.sessionKey;
    const originMessageId = requestContext?.messageId ?? this.originMessageId;
    const workspace = requestContext?.workspace ?? this.workspace;
    const previous = params.resume_task_id
      ? this.manager.listTasks?.(sessionKey)?.find((record: any) => record.taskId === params.resume_task_id)
      : null;
    if (params.resume_task_id && previous?.state !== "interrupted") return "Error: interrupted subagent not found in this parent session.";
    if (!params.task && !previous) return "Error: missing task";
    const running = this.manager.getRunningCountBySession?.(sessionKey) ?? this.manager.getRunningCount?.() ?? 0;
    const limit = this.manager.maxConcurrentSubagents ?? this.manager.maxConcurrent;
    if (limit != null && running >= limit) {
      return (
        `Cannot spawn subagent: concurrency limit reached (${running}/${limit} running). ` +
        "Wait for a running subagent to complete before spawning a new one."
      );
    }
    return String(
      await this.manager.spawn({
        task: params.task ?? previous?.task,
        resumeTaskId: params.resume_task_id,
        parentTurnId: requestContext?.metadata?.turnId ?? requestContext?.metadata?.turn_id ?? null,
        label: params.label ?? previous?.label,
        originChannel,
        originChatId,
        sessionKey,
        originMessageId,
        temperature: params.temperature,
        workspace: previous?.workspace ?? workspace,
        media: previous?.media ?? requestContext?.metadata?.turnAttachments ?? [],
        readonlySkillRoots: this.readonlySkillRoots,
        computerUseAuthorization: delegateSubagentComputerUse(requestContext),
        outputLocation: context?.outputLocation,
      }),
    );
  }
}

export class ListSubagentsTool extends SpawnTool {
  static override create(ctx: any): Tool { return new ListSubagentsTool({ manager: ctx?.subagentManager }); }
  override get name(): string { return "list_subagents"; }
  override get description(): string { return "List this parent session's saved subagent tasks and statuses. Interrupted tasks can be explicitly continued with spawn(resume_task_id)."; }
  override get parameters() { return { type: "object", properties: {}, required: [] }; }
  override async execute(): Promise<string> {
    return JSON.stringify(this.manager?.listTasks?.(this.requestContext.get()?.sessionKey ?? this.sessionKey) ?? []);
  }
}
