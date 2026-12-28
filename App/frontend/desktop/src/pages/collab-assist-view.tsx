/**
 * Widgets and wording shared across member assist surfaces: the executor agent's name and icon, the UI wording for
 * states, times and durations.
 *
 * Board entries, assist detail, the assist chip and cards on the task page all use the same wording, matching
 * the state and request card: waiting for authorization, running, waiting for confirmation, finished, not allowed,
 * withdrawn, expired, did not finish.
 */
import { useEffect, useState } from "react";
import type {
  AssistAgentChoice,
  AssistGrantInfo,
  AssistGrantMinutes,
  AssistRequest,
  AssistStatus,
  CollabClient
} from "../api/collab-client.js";
import type { MessageKey } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import { agentSourceSquareLogoUrl } from "./agent-source-logos.js";
import { SKIPPED_PREFIX } from "./collab-assist-protocol.js";
import grantStyles from "./collab-assist-grant.module.css";

type Translate = (key: MessageKey, values?: Record<string, string>) => string;

/**
 * The four time-limited grant durations in minutes. No permanent option and no 10 minutes: a single run lasts at most
 * 30 minutes, and a shorter grant would not reach the next request.
 */
export const ASSIST_GRANT_MINUTES: readonly AssistGrantMinutes[] = [30, 60, 120, 240];
/** 1 hour by default. */
export const DEFAULT_GRANT_MINUTES: AssistGrantMinutes = 60;

const GRANT_MINUTE_KEYS: Record<AssistGrantMinutes, MessageKey> = {
  30: "collab.assist.grantMinutes.30",
  60: "collab.assist.grantMinutes.60",
  120: "collab.assist.grantMinutes.120",
  240: "collab.assist.grantMinutes.240"
};

/**
 * Human-readable size of a body, used for items and attachments. Under 1KB it prints bytes, otherwise one decimal
 * place.
 * Measured in UTF-8 bytes, where one Chinese character is three bytes — the same measure used for attachment uploads.
 */
export function assistTextSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** The wording for one duration step: 30 minutes, 1 hour…; outside the four steps it prints minutes. */
export function grantDurationLabel(minutes: number | null, t: Translate): string {
  if (minutes && minutes in GRANT_MINUTE_KEYS) return t(GRANT_MINUTE_KEYS[minutes as AssistGrantMinutes]);
  return minutes ? t("collab.assist.duration.minutes", { minutes: String(minutes) }) : "";
}

/**
 * One sentence for a time-limited grant: "runs directly within 1 hour (until 08:45)"; once it has ended it reads
 * "time-limited grant ended". Shared by the executor's assist chip, the board detail and the requester's card.
 */
export function grantSummary(grant: AssistGrantInfo, t: Translate, now: Date = new Date()): string {
  const ended = !grant.active || new Date(grant.expiresAt).getTime() <= now.getTime();
  if (ended) return t("collab.assist.grantTimedEnded");
  const time = assistClock(grant.expiresAt, true);
  return grant.minutes
    ? t("collab.assist.grantTimed", { duration: grantDurationLabel(grant.minutes, t), time })
    : t("collab.assist.grantTimedShort", { time });
}

/** Time remaining: "42 minutes left", "1 hour 12 minutes left". Used by the grant list in project settings. */
export function grantRemaining(expiresAt: string | null, t: Translate, now: Date = new Date()): string {
  if (!expiresAt) return "";
  const left = Math.ceil((new Date(expiresAt).getTime() - now.getTime()) / 60_000);
  if (!Number.isFinite(left)) return "";
  if (left <= 0) return t("collab.assist.left.ending");
  if (left < 60) return t("collab.assist.left.minutes", { minutes: String(left) });
  const hours = Math.floor(left / 60);
  const minutes = left % 60;
  return minutes
    ? t("collab.assist.left.hoursMinutes", { hours: String(hours), minutes: String(minutes) })
    : t("collab.assist.left.hours", { hours: String(hours) });
}

/** The duration segmented picker: shared by the authorization dialog and the in-task confirm card. */
export function GrantDurationPicker(props: {
  value: AssistGrantMinutes;
  onChange: (minutes: AssistGrantMinutes) => void;
  disabled?: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={grantStyles.picker} role="radiogroup" aria-label={props.label ?? t("collab.assist.durationLabel")}>
      {ASSIST_GRANT_MINUTES.map((minutes) => (
        <button
          key={minutes}
          type="button"
          role="radio"
          aria-checked={props.value === minutes}
          disabled={props.disabled}
          className={`${grantStyles.option} ${props.value === minutes ? grantStyles.optionOn : ""}`}
          onClick={() => props.onChange(minutes)}
        >
          {t(GRANT_MINUTE_KEYS[minutes])}
        </button>
      ))}
    </div>
  );
}

/**
 * Read the executor candidates once (the authorization dialog, in-task confirm and the "switch agent" action in
 * project settings all share it). A falsy `enabled` reads nothing; on failure it yields an empty list and the caller
 * falls back to a known agent.
 */
export function useAssistAgentChoice(
  collab: CollabClient | null,
  projectId: string | null,
  requester: string | null,
  enabled: boolean
): AssistAgentChoice | null {
  const [choice, setChoice] = useState<AssistAgentChoice | null>(null);
  useEffect(() => {
    setChoice(null);
    if (!collab || !projectId || !enabled) return;
    let cancelled = false;
    void collab.assistAgents(projectId, requester ?? undefined)
      .then((next) => {
        if (!cancelled) setChoice(next);
      })
      .catch(() => {
        if (!cancelled) setChoice({ agents: [], defaultAgent: null });
      });
    return () => {
      cancelled = true;
    };
  }, [collab, projectId, requester, enabled]);
  return choice;
}

/**
 * Pick one executor from the candidates: use the wanted one if it can still run, otherwise the candidate default, and
 * only then fall back to the wanted one.
 */
export function pickAssistAgent(choice: AssistAgentChoice | null, preferred: string | null): string | null {
  if (!choice) return preferred;
  if (preferred && choice.agents.some((agent) => agent.sourceId === preferred)) return preferred;
  return choice.defaultAgent ?? choice.agents[0]?.sourceId ?? preferred;
}

const AGENT_NAMES: Record<string, string> = {
  memmy: "Memmy",
  claude_code: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
  openclaw: "OpenClaw",
  hermes: "Hermes",
  workbuddy: "WorkBuddy",
  qwenwork: "QwenWork",
  deepseek_harness: "DeepSeek Harness",
  pi: "Pi"
};

/** Executor identity resolves to a name: the UI shows only the name, the id stays in the API. */
export function assistAgentName(sourceId: string | null | undefined, fallback: string): string {
  return sourceId ? AGENT_NAMES[sourceId] ?? sourceId : fallback;
}

/** The UI wording for a state: shared by board entries, assist detail and cards. */
export const ASSIST_STATUS_KEYS: Record<AssistStatus, MessageKey> = {
  pending: "collab.assist.state.pending",
  running: "collab.assist.state.running",
  confirm: "collab.assist.state.confirm",
  done: "collab.assist.state.done",
  rejected: "collab.assist.state.rejected",
  cancelled: "collab.assist.state.cancelled",
  expired: "collab.assist.state.expired",
  failed: "collab.assist.state.failed",
  stopped: "collab.assist.state.stopped"
};

/**
 * The state wording for one request, or for one investigation (latest request). While it is still waiting but the
 * executor's time-limited grant is still valid, say "runs under a time-limited grant" rather than "waiting for
 * authorization" — her Memmy starts right away.
 */
export function assistStatusKey(target: { status: AssistStatus; autoRun?: boolean; requests?: Array<{ autoRun?: boolean }> }): MessageKey {
  const autoRun = target.autoRun ?? target.requests?.[0]?.autoRun ?? false;
  if (target.status === "pending" && autoRun) return "collab.assist.state.autoRun";
  return ASSIST_STATUS_KEYS[target.status];
}

/**
 * How long the request has been waiting, used for "requested 18 hours ago" in the executor dialog. Under 10
 * minutes nothing is written, since a request just sent needs no explanation. The cloud computes the seconds, so
 * neither side's clock or timezone matters.
 */
export function assistWaitedText(
  seconds: number | null | undefined,
  t: (key: MessageKey, values?: Record<string, string>) => string
): string {
  if (typeof seconds !== "number" || seconds < 600) return "";
  if (seconds < 3600) return t("collab.assist.agoMinutes", { count: String(Math.floor(seconds / 60)) });
  return t("collab.assist.agoHours", { count: String(Math.floor(seconds / 3600)) });
}

/**
 * The executor verdict line: explain why she needs to look at it.
 *
 * <p>Three wordings with distinct jobs: when the last run skipped operations the backend already writes
 * "skipped last time: …", shown as is (not wrapped again, to avoid two colons); when the check could not
 * complete it is replaced with a full sentence; otherwise it wraps "needs your confirmation: {reason}". A verdict of
 * "can run automatically", or no verdict at all, shows nothing.</p>
 */
export function assistReviewLine(
  request: Pick<AssistRequest, "safety">,
  t: (key: MessageKey, values?: Record<string, string>) => string
): string | null {
  const executor = request.safety?.executor;
  if (!executor || executor.status === "auto") return null;
  if (executor.status === "unavailable") return t("collab.assist.reviewUnavailable");
  const reason = executor.reason?.trim();
  if (!reason) return null;
  if (reason.startsWith(SKIPPED_PREFIX)) return reason;
  return t("collab.assist.reviewConfirm", { reason });
}

/** The request has not ended: waiting for authorization, running, waiting for confirmation. */
export function assistIsOpen(status: AssistStatus): boolean {
  return status === "pending" || status === "running" || status === "confirm";
}

/**
 * Who stopped this run, in the viewer's words: when she stopped it herself it reads "you stopped this run",
 * otherwise it names the other side. When an older backend omits stoppedBy, treat it as the executor (before V1.0.19
 * only the executor could stop).
 */
export function assistStopText(
  request: Pick<AssistRequest, "stoppedBy" | "status" | "mine" | "requester" | "executor">,
  t: (key: MessageKey, values?: Record<string, string>) => string
): string {
  const byRequester = request.status === "stopped" && request.stoppedBy === "requester";
  const stopperIsMe = byRequester ? request.mine : !request.mine;
  return stopperIsMe
    ? t("collab.assist.stoppedByMe")
    : t("collab.assist.stoppedBy", { name: byRequester ? request.requester.name : request.executor.name });
}

/**
 * Elapsed time: from the other side's authorization to the result coming back; without a grant, from the request.
 * Wording is left to the caller's t().
 */
export function assistDuration(
  request: Pick<AssistRequest, "decidedAt" | "createdAt" | "finishedAt">,
  t: (key: MessageKey, values?: Record<string, string>) => string
): string {
  const from = request.decidedAt ?? request.createdAt;
  if (!from || !request.finishedAt) return "";
  const start = new Date(from).getTime();
  const end = new Date(request.finishedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "";
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return t("collab.assist.duration.seconds", { seconds: String(seconds) });
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest
    ? t("collab.assist.duration.minutesSeconds", { minutes: String(minutes), seconds: String(rest) })
    : t("collab.assist.duration.minutes", { minutes: String(minutes) });
}

export function assistClock(value: string | null, padHours = false): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const hours = padHours ? String(date.getHours()).padStart(2, "0") : String(date.getHours());
  return `${hours}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The executor agent's icon: a built-in icon when available, otherwise the first character of the name. */
export function AssistAgentLogo(props: { agent: string | null; name: string; className?: string; markClassName?: string }) {
  const url = props.agent ? agentSourceSquareLogoUrl(props.agent) : null;
  return (
    <span className={props.className}>
      {url ? <img src={url} alt="" /> : <span className={props.markClassName}>{Array.from(props.name)[0] ?? "A"}</span>}
    </span>
  );
}
