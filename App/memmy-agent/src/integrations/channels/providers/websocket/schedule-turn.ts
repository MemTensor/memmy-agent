import { formatMessageTimestamp, type ScheduleExecutionRequest, type ScheduleTurnObservation } from "@memmy/local-api-contracts";
import { loadConfig } from "../../../../config/loader.js";
import { collectScheduleRunArtifacts, type ScheduleRunToolReceipt } from "../../../../cron/schedule-run-artifacts.js";
import { AssistRunRecorder } from "./assist-run.js";

function formatScheduledAt(value: string, timeZone?: string): string {
  try {
    return formatMessageTimestamp(new Date(value), timeZone ?? loadConfig().agents.defaults.timezone);
  } catch {
    // A display error must not prevent the scheduled turn from starting.
    return value;
  }
}

export function schedulePrompt(request: ScheduleExecutionRequest) {
  const images = request.attachments.filter(attachment => attachment.mime.startsWith("image/"));
  const files = request.attachments.filter(attachment => !attachment.mime.startsWith("image/"));
  const instruction = files.length
    ? `${request.prompt}\n\n附件：\n${files.map(file => `- ${file.name} ${file.reference}`).join("\n")}`
    : request.prompt;
  const text = request.ordinal != null
    ? `${instruction}\n\n[自动定时执行信息]\n任务 ID：${request.scheduleId}\n本次为自动执行第 ${request.ordinal} 次；${request.maxRuns == null ? "未设置次数上限" : `自动执行上限 ${request.maxRuns} 次`}。${request.scheduledAt ? `\n原计划时间：${formatScheduledAt(request.scheduledAt, request.timeZone)}` : ""}\n序号由调度器提供。runningCount 仅表示当前并发数，不是累计次数；不要从名称或提示词推断任务已结束。`
    : instruction;
  return { text, media: images.map(image => image.reference) };
}

function turnPhase(status: string): ScheduleTurnObservation["phase"] | null {
  if (status === "accepted" || status === "running" || status === "stop" || status === "cancel" || status === "error" || status === "denied" || status === "interrupted") return status;
  return null;
}

export class ScheduleTurn extends AssistRunRecorder {
  private terminalPhase: ScheduleTurnObservation["phase"] | null = null;
  private readonly receipts = new Map<string, ScheduleRunToolReceipt>();
  private readonly media: { path: string }[] = [];

  constructor(chatId: string, readonly executionId: string, private readonly cwd?: string) {
    super({ chatId, clientRequestId: executionId });
    this.turnId = executionId;
  }

  override consume(event: Record<string, any>) {
    if (this.finished || (event.turn_id && event.turn_id !== this.executionId)) return;
    if (event.event === "turn_end" || event.event === "message" || event.event === "error") {
      const phase = turnPhase(event.metadata?.stopReason ?? event.stop_reason ?? event.status ?? event.reason);
      if (phase && phase !== "accepted" && phase !== "running" && phase !== "stop") {
        this.terminalPhase = phase;
        if (typeof event.error === "string") this.error = event.error;
      }
    }
    if (event.event === "message") {
      for (const file of event.media_paths ?? event.media ?? []) {
        if (typeof file === "string") this.media.push({ path: file });
      }
      for (const tool of event.tool_events ?? []) {
        const key = tool.ui_tool_call_id ?? tool.call_id ?? tool.name;
        const receipt = this.receipts.get(key) ?? {};
        receipt.name ??= tool.name ?? tool.tool;
        receipt.args ??= tool.args ?? tool.arguments ?? tool.input;
        if (tool.phase === "end" || tool.phase === "error") {
          receipt.result = { ok: tool.phase === "end", output: typeof tool.result === "string" ? tool.result : JSON.stringify(tool.result ?? "") };
        }
        this.receipts.set(key, receipt);
      }
    }
    super.consume(event);
  }

  observation(): ScheduleTurnObservation {
    const phase = this.terminalPhase ?? (this.status === "done" ? "stop" : this.status === "stopped" ? "cancel" : "error");
    return {
      sessionId: this.chatId, turnId: this.executionId, phase,
      summary: this.error ?? (this.reply || null),
      ...(phase === "stop" ? { artifacts: collectScheduleRunArtifacts({ cwd: this.cwd, tools: [...this.receipts.values()], media: this.media }) } : {}),
    };
  }
}
