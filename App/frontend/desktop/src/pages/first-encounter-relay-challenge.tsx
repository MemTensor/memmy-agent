import { useEffect, useRef, useState } from "react";
import type { AgentSourceStatus, ScanPermission } from "@memmy/local-api-contracts";
import { ArrowRightLeft, Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { useTranslation } from "../i18n/use-translation.js";
import type { MessageKey, MessageValues } from "../i18n/messages.js";
import type { DiscoveredAgent } from "./first-encounter-protocol.js";
import { agentSourceDisplayName, agentSourceLogoUrl, normalizeAgentSourceId } from "./agent-source-logos.js";

export interface RelayAgentOption {
  sourceId: string;
  displayName?: string;
  available: boolean;
  builtin: boolean;
  messageCount: number;
  status: AgentSourceStatus;
}

export interface FirstEncounterRelayChallengeProps {
  agents: RelayAgentOption[];
  prompt: string;
  onOpenAgent?: (sourceId: string, prompt: string) => Promise<boolean>;
  onCopyPrompt?: (prompt: string) => Promise<void>;
  onVerifyMemory?: (sourceId: string, startedAt: string) => Promise<boolean>;
  onLifecycle?: (event: "relay_clicked" | "memory_verified", sourceId: string, action: string) => void;
}

export interface FirstEncounterRelayOptInProps {
  /** When omitted, the card stays informational without a connect CTA. */
  onOpenConnections?: () => void;
}

const RELAY_AGENT_IDS = new Set(["cursor", "claude_code", "codex", "antigravity", "opencode", "openclaw", "hermes", "workbuddy"]);
type RelayFeedback =
  | { kind: "copied" }
  | { kind: "copy_failed" }
  | { kind: "opened_and_copied"; agent: RelayAgentOption }
  | { kind: "opened_copy_failed"; agent: RelayAgentOption }
  | { kind: "copy_fallback"; agent: RelayAgentOption }
  | { kind: "failed"; agent: RelayAgentOption }
  | { kind: "waiting"; agent: RelayAgentOption }
  | { kind: "verified"; agent: RelayAgentOption }
  | { kind: "verify_timeout"; agent: RelayAgentOption };

export function FirstEncounterRelayChallenge(props: FirstEncounterRelayChallengeProps) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState<RelayFeedback | null>(null);
  const [launchingSourceId, setLaunchingSourceId] = useState<string | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const { agents } = props;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  function showTemporaryFeedback(nextFeedback: RelayFeedback) {
    setFeedback(nextFeedback);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null);
      feedbackTimerRef.current = null;
    }, 2_400);
  }

  async function selectAgent(agent: RelayAgentOption) {
    if (launchingSourceId) {
      return;
    }
    setLaunchingSourceId(agent.sourceId);
    const startedAt = new Date().toISOString();
    try {
      const outcome = await launchFirstEncounterRelay({
        sourceId: agent.sourceId,
        prompt: props.prompt,
        openAgent: props.onOpenAgent,
        copyPrompt: props.onCopyPrompt
      });
      props.onLifecycle?.(
        "relay_clicked",
        agent.sourceId,
        outcome.opened ? "opened" : outcome.copied ? "copied_fallback" : "failed"
      );
      if (outcome.copied && props.onVerifyMemory) {
        beginMemoryVerification(agent, startedAt);
      } else if (outcome.opened) {
        showTemporaryFeedback({ agent, kind: outcome.copied ? "opened_and_copied" : "opened_copy_failed" });
      } else {
        showTemporaryFeedback({ agent, kind: outcome.copied ? "copy_fallback" : "failed" });
      }
    } catch {
      showTemporaryFeedback({ agent, kind: "failed" });
    } finally {
      setLaunchingSourceId(null);
    }
  }

  function beginMemoryVerification(agent: RelayAgentOption, startedAt: string) {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback({ kind: "waiting", agent });
    void props.onVerifyMemory?.(agent.sourceId, startedAt).then((verified) => {
      if (!mountedRef.current) {
        return;
      }
      setFeedback({ kind: verified ? "verified" : "verify_timeout", agent });
      if (verified) {
        props.onLifecycle?.("memory_verified", agent.sourceId, "memory_search");
      }
    }).catch(() => {
      if (mountedRef.current) {
        setFeedback({ kind: "verify_timeout", agent });
      }
    });
  }

  async function copyInstruction() {
    try {
      await (props.onCopyPrompt ?? copyRelayPrompt)(props.prompt);
      props.onLifecycle?.("relay_clicked", "", "copy_prompt");
      showTemporaryFeedback({ kind: "copied" });
    } catch {
      showTemporaryFeedback({ kind: "copy_failed" });
    }
  }

  if (agents.length === 0) {
    return null;
  }

  const status = relayFeedbackStatus(feedback, t);

  return (
    <div className="mt-4 rounded-xl border border-action-sky/20 bg-action-sky/6 px-4 py-3.5">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-action-sky/12">
          <ArrowRightLeft size={17} className="text-action-sky" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-text-ink/85">{t("onboarding.relay.title")}</div>
          <p className="mt-0.5 text-xs leading-relaxed text-text-ink/50">{t("onboarding.relay.body")}</p>
        </div>
        <button
          type="button"
          onClick={() => void copyInstruction()}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border-stone/20 bg-background-paper px-2.5 text-[11px] font-medium text-text-ink/55 transition-colors hover:border-border-stone/35 hover:bg-canvas-oat hover:text-text-ink/80"
        >
          {feedback?.kind === "copied"
            ? <Check size={13} className="text-action-sky" aria-hidden="true" />
            : <Copy size={13} aria-hidden="true" />}
          {feedback?.kind === "copied" ? t("onboarding.relay.copiedPrompt") : t("onboarding.relay.copyPrompt")}
        </button>
      </div>

      <div className="mt-3 grid gap-2 pl-12" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
        {agents.map((agent) => {
          const logoUrl = agentSourceLogoUrl(agent.sourceId);
          const agentName = relayAgentName(agent);
          const launching = launchingSourceId === agent.sourceId;
          return (
            <button
              key={agent.sourceId}
              type="button"
              disabled={Boolean(launchingSourceId)}
              onClick={() => void selectAgent(agent)}
              className="inline-flex w-full items-center justify-start gap-2 rounded-lg border border-border-stone/20 bg-background-paper px-3.5 py-2 text-xs font-normal text-text-ink/60 transition-all hover:border-border-stone/35 hover:bg-canvas-oat hover:text-text-ink/80 disabled:cursor-wait disabled:opacity-60"
            >
              {logoUrl ? <img src={logoUrl} alt="" className="h-4 w-4 rounded-sm" /> : null}
              <span className="truncate">{t("onboarding.relay.openAgent", { agent: agentName })}</span>
              {launching
                ? <Loader2 size={13} className="ml-auto shrink-0 animate-spin text-action-sky" aria-hidden="true" />
                : <ExternalLink size={13} className="ml-auto shrink-0 text-text-ink/35" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      {status ? (
        <p
          className={`mt-2 pl-12 text-[11px] ${status.tone === "danger" ? "text-status-danger" : "text-text-ink/50"}`}
          role="status"
          aria-live="polite"
        >
          {status.text}
        </p>
      ) : null}
    </div>
  );
}

export function FirstEncounterRelayOptIn(props: FirstEncounterRelayOptInProps) {
  const { t } = useTranslation();
  const showAction = Boolean(props.onOpenConnections);
  return (
    <div className="mt-4 rounded-xl border border-action-sky/20 bg-action-sky/6 px-4 py-3.5">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-action-sky/12">
          <ArrowRightLeft size={17} className="text-action-sky" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-text-ink/85">{t("onboarding.relay.optInTitle")}</div>
          <p className="mt-0.5 text-xs leading-relaxed text-text-ink/50">
            {t(showAction ? "onboarding.relay.optInBody" : "onboarding.relay.optInHint")}
          </p>
        </div>
        {showAction ? (
          <button
            type="button"
            onClick={props.onOpenConnections}
            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-action-sky px-3 text-[11px] font-semibold text-white transition-colors hover:bg-action-sky-hover"
          >
            {t("onboarding.relay.optInAction")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function relayAgentOptions(agents: RelayAgentOption[]): RelayAgentOption[] {
  const seen = new Set<string>();
  return agents.filter((agent) => {
    const sourceId = normalizeAgentSourceId(agent.sourceId);
    if (!agent.available || agent.messageCount <= 0 || !RELAY_AGENT_IDS.has(sourceId) || seen.has(sourceId)) {
      return false;
    }
    seen.add(sourceId);
    return true;
  });
}

/** Use sampled counts while the live source list is still catching up. */
export function resolveReportRelayAgents(sources: RelayAgentOption[], reportAgents: DiscoveredAgent[]): RelayAgentOption[] {
  const live = relayAgentOptions(sources);
  if (live.length > 0) {
    return live;
  }

  const unavailable = new Set(sources.filter((agent) => !agent.available).map((agent) => normalizeAgentSourceId(agent.sourceId)));
  return relayAgentOptions(reportAgents.map((agent) => ({
    sourceId: agent.sourceId,
    displayName: agent.name,
    available: !unavailable.has(normalizeAgentSourceId(agent.sourceId)),
    builtin: true,
    messageCount: agent.conversations,
    status: "not_connected" as const
  })));
}

export function firstEncounterFollowUpMode(permission: ScanPermission): "relay" | "connect" | null {
  if (permission === "scan_and_write_skill") {
    return "relay";
  }
  if (permission === "scan_only") {
    return "connect";
  }
  return null;
}

function relayAgentName(agent: RelayAgentOption): string {
  return agent.displayName?.trim() || agentSourceDisplayName(agent.sourceId);
}

function relayFeedbackStatus(
  feedback: RelayFeedback | null,
  t: (key: MessageKey, values?: MessageValues) => string
): { tone: "info" | "danger"; text: string } | null {
  if (!feedback || feedback.kind === "copied") {
    return null;
  }
  if (feedback.kind === "copy_failed") {
    return { tone: "danger", text: t("onboarding.relay.copyPromptFailed") };
  }
  const agent = relayAgentName(feedback.agent);
  switch (feedback.kind) {
    case "waiting":
      return { tone: "info", text: t("onboarding.relay.waiting", { agent }) };
    case "verified":
      return { tone: "info", text: t("onboarding.relay.verified", { agent }) };
    case "verify_timeout":
      return { tone: "info", text: t("onboarding.relay.verifyTimeout") };
    case "opened_and_copied":
      return { tone: "info", text: t("onboarding.relay.openedCopied", { agent }) };
    case "copy_fallback":
      return { tone: "info", text: t("onboarding.relay.openFallback", { agent }) };
    case "opened_copy_failed":
      return { tone: "danger", text: t("onboarding.relay.openedCopyFailed", { agent }) };
    case "failed":
      return { tone: "danger", text: t("onboarding.relay.openFailed", { agent }) };
  }
}

export interface LaunchFirstEncounterRelayInput {
  sourceId: string;
  prompt: string;
  openAgent?: (sourceId: string, prompt: string) => Promise<boolean>;
  copyPrompt?: (prompt: string) => Promise<void>;
}

export async function launchFirstEncounterRelay(input: LaunchFirstEncounterRelayInput): Promise<{ opened: boolean; copied: boolean }> {
  const prompt = formatRelayAgentPrompt(input.sourceId, input.prompt);
  let copied = false;
  try {
    await (input.copyPrompt ?? copyRelayPrompt)(prompt);
    copied = true;
  } catch {
    copied = false;
  }

  let opened = false;
  try {
    opened = await input.openAgent?.(input.sourceId, prompt) ?? false;
  } catch {
    opened = false;
  }

  return { opened, copied };
}

const WORKBUDDY_MEMORY_COMMAND = "/memmy-memory";

/** WorkBuddy invokes memmy-memory as a slash command before the continuation text. */
export function formatRelayAgentPrompt(sourceId: string, prompt: string): string {
  const trimmed = prompt.trim();
  if (normalizeAgentSourceId(sourceId) !== "workbuddy") {
    return trimmed;
  }
  if (!trimmed) {
    return WORKBUDDY_MEMORY_COMMAND;
  }
  if (
    trimmed === WORKBUDDY_MEMORY_COMMAND
    || trimmed.startsWith(`${WORKBUDDY_MEMORY_COMMAND} `)
    || trimmed.startsWith(`${WORKBUDDY_MEMORY_COMMAND}\n`)
  ) {
    return trimmed;
  }
  return `${WORKBUDDY_MEMORY_COMMAND} ${trimmed}`;
}

async function copyRelayPrompt(prompt: string): Promise<void> {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    await navigator.clipboard.writeText(prompt);
    return;
  }
  if (typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.value = prompt;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (copied) {
      return;
    }
  }
  throw new Error("Clipboard API unavailable");
}
