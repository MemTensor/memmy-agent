/**
 * The executor picked Memmy itself: create a new Memmy task under the matching project on this computer and
 * hand the request to it.
 *
 * <p>Unlike external Agents, no child process is spawned here: the runtime executes the task along the same
 * path the UI uses (see memmy-agent's `/api/webui/assist/runs`). The executor opens the project and sees this
 * task, with progress visible live and stoppable from inside the task. The backend only starts it, reads
 * progress once per second, and delivers the result back up to the caller to deliver back to the requester.</p>
 *
 * <p>Follow-up requests in the same investigation continue in the same task (the session id is the task id),
 * so Memmy remembers what was already found.</p>
 */
import type {
  AssistRunSnapshot,
  AssistTranscriptItem,
  MemmyAgentAdminClient
} from "../../adapters/outbound/memmy-agent-admin-client/index.js";
import type { AssistRunner } from "../collab-assist-service.js";
import { ACP_TIMEOUT_MS, AcpError, type AssistStep } from "./acp-client.js";
import { ASSIST_RESULT_FORMAT } from "./prompt.js";

export interface MemmyAssistRunnerOptions {
  client: Pick<MemmyAgentAdminClient, "startAssistRun" | "readAssistRun" | "stopAssistRun">;
  /**
   * The Memmy project on this computer that matches the cloud project; without one the task becomes a standalone task.
   */
  localProjectId: (cloudProjectId: string) => Promise<string | null>;
  /** Progress read interval; defaults to 1 second. */
  pollIntervalMs?: number;
  /** Per-request upper bound, matching external Agents; defaults to 30 minutes. */
  timeoutMs?: number;
}

const DEFAULT_POLL_MS = 1_000;
/** Only after this many consecutive failed reads (the runtime briefly unavailable) does it count as a failure. */
const MAX_READ_FAILURES = 10;

export function createMemmyAssistRunner(options: MemmyAssistRunnerOptions): AssistRunner {
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const timeoutMs = options.timeoutMs ?? ACP_TIMEOUT_MS;
  const { client } = options;
  return {
    async run(input) {
      if (!client.startAssistRun || !client.readAssistRun) {
        throw new AcpError("这台电脑上的 Memmy 还不支持执行协助请求，需要更新到新版本", "unavailable");
      }
      const request = input.request;
      const projectId = await options.localProjectId(request.projectId).catch(() => null);
      let current: AssistRunSnapshot;
      try {
        current = await client.startAssistRun({
          projectId,
          ...(input.sessionId ? { chatId: input.sessionId } : {}),
          title: request.title,
          content: input.prompt,
          assist: {
            requestId: request.id,
            threadId: request.threadId,
            cloudProjectId: request.projectId,
            requesterName: request.requester.name,
            requesterId: request.requester.userId,
            via: request.via,
            attempt: request.attempt,
            title: request.title,
            // The result format and execution boundary go to the model and never appear in the task: the task page
            // shows only the request card.
            context: [ASSIST_RESULT_FORMAT, input.boundary].filter(Boolean).join("\n\n"),
            // How tool calls are handled for this run: Memory has no "approve for me", so the runtime's rule checks
            // take over (see memmy-agent's assist-request).
            approval: input.approval ?? "deny"
          }
        });
      } catch (error) {
        throw new AcpError(`Memmy 没能开始执行：${error instanceof Error ? error.message : String(error)}`, "unavailable");
      }
      const chatId = current.chatId;
      input.onSession(chatId);
      // The format requirement actually handed to the model that is not shown in the task: displayed separately from
      // the prompt in the assist session.
      if (current.promptContext) input.onPromptContext?.(current.promptContext);
      if (current.status === "failed") throw new AcpError(failureText(current.error), "failed");

      let stopRequested = false;
      const onAbort = () => {
        stopRequested = true;
        void client.stopAssistRun?.(chatId).catch(() => undefined);
      };
      if (input.signal.aborted) onAbort();
      else input.signal.addEventListener("abort", onAbort, { once: true });

      const deadline = Date.now() + timeoutMs;
      let shownSteps = "";
      let shownTranscript = "";
      let readFailures = 0;
      const publishSteps = (snapshot: AssistRunSnapshot) => {
        const steps = toSteps(snapshot);
        const key = JSON.stringify(steps);
        if (key !== shownSteps) {
          shownSteps = key;
          input.onSteps?.(steps);
        }
        const transcript = snapshot.transcript ?? [];
        const transcriptKey = JSON.stringify(transcript);
        if (transcriptKey !== shownTranscript) {
          shownTranscript = transcriptKey;
          input.onTranscript?.(transcript);
        }
      };
      const failWith = (error: AcpError): AcpError => Object.assign(error, { transcript: current.transcript ?? [] });
      try {
        publishSteps(current);
        while (!isFinished(current.status)) {
          if (Date.now() > deadline) {
            await client.stopAssistRun?.(chatId).catch(() => undefined);
            throw failWith(new AcpError("执行超过 30 分钟，已停止", "timeout"));
          }
          await sleep(pollMs);
          let next: AssistRunSnapshot | null;
          try {
            next = await client.readAssistRun(chatId);
            readFailures = 0;
          } catch {
            readFailures += 1;
            if (readFailures >= MAX_READ_FAILURES) throw failWith(new AcpError("读不到 Memmy 的执行进度，这次没有完成", "failed"));
            continue;
          }
          // The runtime does not know this task: it most likely restarted mid-run, and this run's result is gone.
          if (!next) throw failWith(new AcpError("Memmy 在执行中重新启动了，这次没有完成", "failed"));
          current = next;
          publishSteps(current);
        }
      } finally {
        input.signal.removeEventListener("abort", onAbort);
      }

      if (current.status === "stopped") {
        throw failWith(new AcpError(stopRequested ? "已停止当前执行" : "执行方在任务里停止了这次执行", "cancelled"));
      }
      if (current.status === "failed") throw failWith(new AcpError(failureText(current.error), "failed"));
      return {
        reply: current.reply,
        steps: toSteps(current),
        transcript: current.transcript ?? [],
        skipped: skippedFromTranscript(current.transcript ?? []),
        sessionId: chatId
      };
    }
  };
}

function isFinished(status: AssistRunSnapshot["status"]): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

/**
 * Tool calls skipped by the assist rules during the run: the runtime's hook marks them as skipped (see
 * memmy-agent's assist-request). The title comes from this step's description and the detail from the command
 * or arguments, same format as on the external Agent side.
 */
export function skippedFromTranscript(items: readonly AssistTranscriptItem[]): Array<{ title: string; detail?: string }> {
  return items
    .filter((item): item is Extract<AssistTranscriptItem, { kind: "tool" }> => item.kind === "tool" && item.status === "skipped")
    .map((item) => ({
      title: item.name || "一项操作",
      ...(item.input ? { detail: item.input.replace(/\s+/gu, " ").trim().slice(0, 300) } : {})
    }));
}

/**
 * Steps delivered to the requester carry only what was done and the output; the step still running carries no output.
 */
function toSteps(snapshot: AssistRunSnapshot): AssistStep[] {
  return snapshot.steps.map((step) => ({
    text: step.text,
    ...(step.output
      ? {
          output: step.status === "failed" ? `${step.output}（失败）`
            : step.status === "skipped" ? `未执行（按协助规则跳过）：${step.output}`
              : step.output
        }
      : step.status === "skipped" ? { output: "未执行（按协助规则跳过）" } : {})
  }));
}

/** Turn the runtime's reason codes into one sentence both sides can understand. */
export function failureText(error: string | null): string {
  switch (error) {
    case "project_not_found":
    case "project_removed":
      return "执行方的电脑上找不到这个项目";
    case "project_unavailable":
    case "workspace_unavailable":
    case "workspace_missing":
      return "执行方电脑上的项目文件夹不可用";
    case "model_selection_unavailable":
      return "执行方的 Memmy 没有可用的模型";
    case "quota_exhausted":
      return "执行方的 Memmy 模型额度已用完";
    case "empty_final_response":
      return "执行方的 Memmy 没能给出回答";
    case "run_in_progress":
      return "上一次请求还在执行，稍后再试";
    case null:
    case "":
      return "Memmy 执行失败";
    default:
      return `Memmy 执行失败：${error}`;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
