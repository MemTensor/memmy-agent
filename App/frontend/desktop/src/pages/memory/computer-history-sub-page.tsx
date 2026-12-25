import {readMemoryPanelDetail} from "../../api/memory-runtime-client.js";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { FileText } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ChevronDown, Info } from "lucide-react";
import { Button } from "../../components/button.js";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import { HistoryLaunchCard } from "../../components/history-launch-card.js";
import { Tooltip } from "../../components/tooltip.js";
import type {
  ComputerHistoryEntry,
  ComputerHistorySnapshot,
  MemmyAgentClient
} from "../../api/memmy-agent-client.js";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { MemoryMarkdown } from "./memory-markdown.js";
import { AppIcon } from "./app-icon.js";
import { BrainCircuit, Trash2, Wand2 } from "./memory-prototype-icons.js";
import { ComputerHistoryPermissionGuide } from "./computer-history-permission-guide.js";
import { readHistoryPermissionSetup, saveHistoryPermissionSetup } from "./computer-history-permission-state.js";
import { ComputerHistoryRecordingConfirmation } from "./computer-history-recording-confirmation.js";
import { ComputerHistoryWeChatConfirmation } from "./computer-history-wechat-confirmation.js";
import { ComputerHistoryWeChatRiskConfirmation } from "./computer-history-wechat-risk-confirmation.js";
import { clearWeChatPermissionReturn, shouldReturnToWeChatSettings } from "./computer-history-wechat-permission-state.js";
import { weChatConnectionError } from "./computer-history-wechat-error.js";
import { PanelVisibilityContext } from "./panel-visibility.js";
import { ComputerHistorySources } from "./computer-history-sources.js";
import { ComputerHistoryBrowserEnhancement } from "./computer-history-browser-enhancement.js";
import { ComputerHistorySourceDialog } from "./computer-history-source-dialog.js";
import {
  consumeComputerHistoryLaunchEnable,
  hasComputerHistoryLaunchEnable,
  onComputerHistoryLaunchEnable,
} from "../../app/computer-history-launch-intent.js";
import { readComputerHistoryTrayIndicator, refreshComputerHistoryTrayIndicator, writeComputerHistoryTrayIndicator } from "../../app/computer-history-tray-indicator.js";

export interface ComputerHistorySubPageProps {
  client: MemmyAgentClient | null;
  memoryClient?: MemoryRuntimeClient | null;
  quotaExhausted?: boolean;
  onOpenSkill?: (skillId: string) => void;
  onOpenMemory?: (memoryId: string) => void;
}

interface HistorySkillSource {
  id: string;
  histories: Array<{ id: string; title: string }>;
}

function historySkillSources(histories: ComputerHistoryEntry[]): HistorySkillSource[] {
  const bySkill = new Map<string, HistorySkillSource>();
  for (const history of histories) {
    for (const id of history.skillMemoryIds ?? []) {
      const item: HistorySkillSource = bySkill.get(id) ?? { id, histories: [] };
      item.histories.push({ id: history.id, title: history.title });
      bySkill.set(id, item);
    }
  }
  return [...bySkill.values()];
}

interface HistoryDay {
  key: string;
  label: string;
  entries: ComputerHistoryEntry[];
}

const DAY_MS = 86_400_000;

// These macOS system helpers use the generic app icon and add no useful
// application identity to the timeline. Keep their recorded history intact.
const HIDDEN_SYSTEM_APPLICATIONS = new Set([
  "com.apple.loginwindow",
  "com.apple.UserNotificationCenter",
  "com.apple.accessibility.universalAccessAuthWarn",
]);

function startOfDay(value: Date): number {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
}

type Translate = ReturnType<typeof useTranslation>["t"];

function dayLabel(at: Date, t: Translate): string {
  const today = startOfDay(new Date());
  const day = startOfDay(at);
  if (day === today) return t("computerHistory.today");
  if (day === today - DAY_MS) return t("computerHistory.yesterday");
  return at.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

/**
 * When an entry happened, at the resolution that entry deserves.
 *
 * A ten-minute segment is a moment, so it keeps the clock. A six-hour rollup
 * covers a stretch no clock time honestly describes, so it reads as the part of
 * the day it spans — which is also what makes older history legible: by then
 * the rollups are all that is shown. Rollup windows start at 00, 06, 12 and 18
 * on the local clock, so each part of the day names exactly one of them.
 */
function whenLabel(entry: ComputerHistoryEntry, t: Translate): string {
  const at = new Date(entry.createdAt);
  if (Number.isNaN(at.getTime())) return "";
  if (entry.summaryWindow !== "6h") {
    return at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  const hour = at.getHours();
  if (hour < 6) return t("computerHistory.night");
  if (hour < 12) return t("computerHistory.morning");
  return hour < 18 ? t("computerHistory.afternoon") : t("computerHistory.evening");
}

const SIX_HOUR_MS = 6 * 60 * 60_000;

/**
 * Hides every summary that a closed six-hour rollup already accounts for.
 *
 * A rollup and the segments beneath it describe the same stretch, so showing
 * both says the same hours twice and puts a six-hour account in the middle of
 * the ten-minute ones it covers. The rollup only earns that place once its
 * window has ended: while the window is current it is still being rewritten,
 * and the segments are the finer, truer account of what just happened. A
 * window whose rollup never ran keeps its segments rather than losing them.
 */
function withoutCoveredSegments(histories: ComputerHistoryEntry[]): ComputerHistoryEntry[] {
  const now = Date.now();
  const coveredIds = new Set<string>();
  for (const entry of histories) {
    if (entry.sourceType !== "rollup" || entry.summaryWindow !== "6h") continue;
    const start = new Date(entry.createdAt).getTime();
    if (Number.isNaN(start) || now < start + SIX_HOUR_MS) continue;
    for (const id of entry.coveredHistoryIds) coveredIds.add(id);
  }
  return histories.filter((entry) => {
    if (entry.sourceType === "rollup" && entry.summaryWindow === "6h") {
      const start = new Date(entry.createdAt).getTime();
      return Number.isNaN(start) || now >= start + SIX_HOUR_MS;
    }
    // Sharing a timestamp does not mean an imported or late-written entry
    // contributed to this rollup. Only its explicit source IDs can prove that.
    // Kept recordings must retain their own controls so they can be unpinned.
    return entry.pinned || entry.sourceType !== "captured" || entry.summaryWindow !== "10min" || !coveredIds.has(entry.id);
  });
}

/** Groups the visible feed by the day each entry happened on, newest first. */
function groupByDay(histories: ComputerHistoryEntry[], t: Translate): HistoryDay[] {
  const days = new Map<number, { at: Date; entries: ComputerHistoryEntry[] }>();
  for (const entry of withoutCoveredSegments(histories)) {
    const at = new Date(entry.createdAt);
    if (Number.isNaN(at.getTime())) continue;
    const key = startOfDay(at);
    const day = days.get(key) ?? { at, entries: [] };
    day.entries.push(entry);
    days.set(key, day);
  }
  return [...days.entries()]
    .sort(([left], [right]) => right - left)
    .map(([, day]) => ({
      key: String(startOfDay(day.at)),
      label: dayLabel(day.at, t),
      entries: [...day.entries].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    }));
}

/**
 * The gap between two entries, as the rail should draw it.
 *
 * Consecutive windows are a continuous stretch of attention; a gap means the
 * machine was not being watched, and drawing that as one unbroken line would
 * claim a continuity the recording does not have.
 */
function isContinuous(newer: ComputerHistoryEntry, older: ComputerHistoryEntry): boolean {
  const from = new Date(older.createdAt).getTime();
  const to = new Date(newer.createdAt).getTime();
  if (Number.isNaN(from) || Number.isNaN(to)) return true;
  const window = newer.summaryWindow === "6h" ? 6 * 60 * 60_000 : 10 * 60_000;
  return to - from <= window * 1.5;
}

/** The description, which carries inline code the model wrote into it. */
function Prose(props: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[[remarkGfm, { singleTilde: false }]]}
      skipHtml
      components={{
        p: ({ children }) => <>{children}</>,
        a: ({ children }) => <>{children}</>,
        code: ({ children }) => <code className="ch-entry__code">{children}</code>
      }}
    >
      {props.text}
    </ReactMarkdown>
  );
}

function readerDiskIssue(wechat: ComputerHistorySnapshot["wechat"]) {
  if (wechat?.error === "wechat_read_access_denied") return "needed";
  if (wechat?.error === "wechat_disk_check_failed") return "error";
  return null;
}

async function checkWeChatDiskAccess(): Promise<"needed" | "error" | null> {
  try {
    const granted = await window.memmy?.getFullDiskAccessStatus?.();
    return granted ? null : granted === false ? "needed" : "error";
  } catch {
    return "error";
  }
}

export function ComputerHistorySubPage(props: ComputerHistorySubPageProps) {
  const panelActive = useContext(PanelVisibilityContext);
  const entryCheck = useRef<{ started: boolean } | null>(null);
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<ComputerHistorySnapshot | null>(null);
  const [pendingRecordingAction, setPendingRecordingAction] = useState<"start" | "resume" | null>(null);
  const [sourceSetupMode, setSourceSetupMode] = useState<"start" | "edit" | null>(null);
  const [sourcesRevision, setSourcesRevision] = useState(0);
  const [trayIndicatorEnabled, setTrayIndicatorEnabled] = useState(readComputerHistoryTrayIndicator);
  const [weChatGuide, setWeChatGuide] = useState<"connect" | "needed" | "error" | null>(null);
  const [weChatRiskNoticeOpen, setWeChatRiskNoticeOpen] = useState(false);
  const [weChatPermissionReturned, setWeChatPermissionReturned] = useState(false);
  const weChatSettingsRef = useRef<HTMLDivElement | null>(null);
  const weChatSettingsScrolled = useRef(false);
  const weChatConnectPending = useRef(false);
  const revokedIncompleteWeChat = useRef(false);
  const [permissionSetup, setPermissionSetup] = useState(readHistoryPermissionSetup);
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(() => new Set());
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillDetails, setSkillDetails] = useState<Record<string, { title: string; available: boolean; candidate?: boolean }>>({});
  const [clearMenuOpen, setClearMenuOpen] = useState(false);
  const [pendingClear, setPendingClear] = useState<"today" | "all" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [launchRequestRevision, setLaunchRequestRevision] = useState(0);
  const clearMenuRef = useRef<HTMLDivElement | null>(null);
  const requestVersion = useRef(0);
  const appliedVersion = useRef(0);
  const actionPending = useRef(false);
  const recordingSeen = useRef(false);
  const permissionSetupActive = useRef(!!permissionSetup);
  permissionSetupActive.current = !!permissionSetup;
  const linkedSkills = useMemo(() => historySkillSources(snapshot?.histories ?? []), [snapshot?.histories]);
  const linkedSkillIds = linkedSkills.map((skill) => skill.id).join("\u0000");

  useEffect(() => {
    let active = true;
    void shouldReturnToWeChatSettings().then((returned) => {
      if (!active || !returned) return;
      clearWeChatPermissionReturn();
      setWeChatPermissionReturned(true);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (weChatPermissionReturned && snapshot?.wechat && weChatSettingsRef.current && !weChatSettingsScrolled.current) {
      weChatSettingsScrolled.current = true;
      weChatSettingsRef.current.scrollIntoView?.({ block: "center" });
    }
  }, [weChatPermissionReturned, snapshot?.wechat]);

  useEffect(() => {
    if (!skillsOpen || !props.memoryClient || !linkedSkillIds) return;
    let active = true;
    const ids = linkedSkillIds.split("\u0000");
    void Promise.all(ids.map(async (id) => {
      try {
        const detail = await readMemoryPanelDetail(props.memoryClient!,id);
        return [id, detail.item.memoryLayer === "Skill" && detail.item.status !== "deleted"
          ? { title: detail.item.title || id, available: true, candidate: detail.item.status === "resolving" }
          : { title: id, available: false }] as const;
      } catch {
        return [id, { title: id, available: false }] as const;
      }
    })).then((items) => {
      if (active) setSkillDetails(Object.fromEntries(items));
    });
    return () => { active = false; };
  }, [skillsOpen, props.memoryClient, linkedSkillIds]);

  const refresh = useCallback(async () => {
    if (!props.client || actionPending.current) return;
    const version = ++requestVersion.current;
    const entry = entryCheck.current;
    try {
      const next = await props.client.getComputerHistory();
      // A newer request being in flight does not make this response stale.
      // Reject only responses older than an applied result or a mutation.
      if (version < appliedVersion.current) return;
      appliedVersion.current = version;
      setSnapshot(next);
      setRefreshError(null);
      const permission = next.observation.permissions;
      if (next.observation.state === "running") {
        recordingSeen.current = true;
        saveHistoryPermissionSetup(null);
        setPermissionSetup(null);
      } else if ((readHistoryPermissionSetup() || recordingSeen.current) && permission?.supported && !permission.accessibility) {
        saveHistoryPermissionSetup("start");
        setPermissionSetup("start");
      }
      // Probe once per visit. The reader itself may report a denial on a later
      // snapshot even when the app's own probe passed. Show at most one guide.
      if (entry && entry === entryCheck.current) {
        const issue = readerDiskIssue(next.wechat);
        if (next.observation.state !== "running" || !next.wechat?.enabled) {
          entryCheck.current = null;
        } else if (issue) {
          entryCheck.current = null;
          setWeChatGuide(issue);
        } else if (!entry.started) {
          entry.started = true;
          void checkWeChatDiskAccess().then((guide) => {
            if (!guide || entry !== entryCheck.current) return;
            entryCheck.current = null;
            setWeChatGuide(guide);
          });
        }
      }
      return next;
    } catch (cause) {
      if (version < appliedVersion.current) return;
      appliedVersion.current = version;
      setRefreshError(errorMessage(cause));
    }
  }, [props.client]);

  useEffect(() => {
    actionPending.current = false;
    setBusy(false);
    return () => { appliedVersion.current = ++requestVersion.current; };
  }, [refresh]);

  useEffect(() => {
    // Visited panels stay mounted. Only an explicit visit should prompt.
    if (!panelActive) return;
    if (window.memmy?.platform === "darwin") entryCheck.current = { started: false };
    void refresh();
    return () => { entryCheck.current = null; };
  }, [panelActive, refresh]);

  useEffect(() => {
    setPendingRecordingAction(null);
    setSourceSetupMode(null);
    setWeChatRiskNoticeOpen(false);
    setWeChatGuide(null);
  }, [props.client]);

  useEffect(() => onComputerHistoryLaunchEnable(() => {
    setLaunchRequestRevision((revision) => revision + 1);
  }), []);

  useEffect(() => {
    const state = snapshot?.observation.state;
    const wechatConnecting = snapshot?.wechat?.connection === "connecting";
    const intervalMs = state === "running" || state === "stopping" || wechatConnecting ? 1500 : 5000;
    const timer = window.setInterval(() => void refresh(), intervalMs);
    return () => window.clearInterval(timer);
  }, [refresh, snapshot?.observation.state, snapshot?.wechat?.connection]);

  useEffect(() => {
    if (!clearMenuOpen) return;
    const dismiss = (event: MouseEvent) => {
      if (!clearMenuRef.current?.contains(event.target as Node)) setClearMenuOpen(false);
    };
    document.addEventListener("mousedown", dismiss);
    return () => document.removeEventListener("mousedown", dismiss);
  }, [clearMenuOpen]);

  const days = useMemo(() => groupByDay(snapshot?.histories ?? [], t), [snapshot?.histories, t]);
  const observationState = snapshot?.observation.state ?? "stopped";
  const recording = observationState === "running" || observationState === "stopping";
  const paused = observationState === "paused";
  const diskIssue = readerDiskIssue(snapshot?.wechat);
  const weChatChecked = snapshot?.wechat?.connection === "connected" || (!!diskIssue && !!snapshot?.wechat?.enabled);

  // The repair dialog renders in a portal outside the cached panel.
  useEffect(() => {
    if (!panelActive && recording && weChatGuide !== "connect") setWeChatGuide(null);
  }, [panelActive, recording, weChatGuide]);
  const childSettingsUnavailable = !snapshot || observationState === "failed";
  useEffect(() => {
    if (window.memmy?.platform === "darwin") refreshComputerHistoryTrayIndicator();
  }, [observationState]);
  const showIntroduction = !!snapshot && observationState === "stopped"
    && snapshot.histories.length === 0 && !recordingSeen.current && !snapshot.wechat?.enabled
    && !permissionSetup && !weChatPermissionReturned;
  const showSettings = !showIntroduction || !!snapshot.wechat || window.memmy?.platform === "darwin";

  useEffect(() => {
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    if (!props.client || !snapshot || busy || !hasComputerHistoryLaunchEnable(storage)) return;
    if (observationState === "stopping") return;
    if (!consumeComputerHistoryLaunchEnable(storage)) return;
    // Use the same confirmation as the page switch; never start collection here.
    if (permissionSetup || observationState === "running") return;
    setPendingRecordingAction(observationState === "paused" ? "resume" : "start");
  }, [busy, launchRequestRevision, observationState, permissionSetup, props.client, snapshot]);
  // Recorder output stays in the diagnostic snapshot; the settings page only
  // needs an actionable message, not command output or local file paths.
  const recordingError = observationState === "failed" ? t("computerHistory.recordingFailedUnknown")
    : snapshot?.observation.error ? t("computerHistory.recordingProcessingError") : null;
  const reportedNarrationError = snapshot?.observation.narrationError;
  const isByokBudgetError = reportedNarrationError === "history_summary_budget_unavailable"
    || reportedNarrationError === "history_summary_budget_paused";
  const narrationError = isByokBudgetError && snapshot?.observation.modelSource !== "byok" ? null : reportedNarrationError;
  const narrationErrorMessage = narrationError === "history_summary_accounting_unavailable"
    ? t("computerHistory.narrationAccountingUnavailable")
    : narrationError === "history_summary_budget_unavailable"
      ? t("computerHistory.narrationBudgetUnavailable")
      : narrationError === "history_summary_budget_paused"
        ? t("computerHistory.narrationBudgetPaused")
        : narrationError ? t("computerHistory.narrationFailed", { error: narrationError }) : null;
  const narrationQuotaExhausted = snapshot?.observation.narrationErrorCategory === "quota_exhausted";
  const quotaExhausted = (props.quotaExhausted && snapshot?.observation.modelSource !== "byok") || narrationQuotaExhausted;
  // The window the recorder is still writing into, paused or not.
  const openEntryId = snapshot?.observation.segmentId ? `${snapshot.observation.segmentId}-10min-summary` : null;

  const runAction = useCallback(async (
    kind: "capture" | "history",
    operation: (client: MemmyAgentClient, isCurrent: () => boolean) => Promise<ComputerHistorySnapshot | undefined>,
    failureMessage?: string,
  ) => {
    if (!props.client || actionPending.current) return;
    // Invalidate polls issued before the mutation, and do not start a poll
    // until its response has supplied the new authoritative snapshot.
    if (kind === "capture") entryCheck.current = null;
    actionPending.current = true;
    const version = ++requestVersion.current;
    appliedVersion.current = version;
    setBusy(true);
    setError(null);
    try {
      const next = await operation(props.client, () => version === requestVersion.current);
      if (!next || version !== requestVersion.current) return;
      if (next.observation.state !== "running" || !next.wechat?.enabled) entryCheck.current = null;
      setSnapshot(next);
      setRefreshError(null);
      const permission = next.observation.permissions;
      if (next.observation.state === "running") {
        recordingSeen.current = true;
        saveHistoryPermissionSetup(null);
        setPermissionSetup(null);
      } else if ((readHistoryPermissionSetup() || recordingSeen.current) && permission?.supported && !permission.accessibility) {
        saveHistoryPermissionSetup("start");
        setPermissionSetup("start");
      }
      return next;
    } catch (cause) {
      if (version !== requestVersion.current) return;
      // A genuine start failure must not leave a permission setup intent.
      if (!permissionSetupActive.current) saveHistoryPermissionSetup(null);
      setError(failureMessage ?? errorMessage(cause));
    } finally {
      if (version === requestVersion.current) {
        actionPending.current = false;
        setBusy(false);
      }
    }
  }, [props.client]);

  const beginWeChatConnection = useCallback(() => {
    clearWeChatPermissionReturn();
    weChatConnectPending.current = true;
    revokedIncompleteWeChat.current = false;
    void runAction("capture", async (client) => {
      try {
        await client.setComputerHistoryWeChatAccess(true);
        const next = await client.connectComputerHistoryWeChat();
        const connection = next.wechat?.connection;
        if (connection !== "connecting" && connection !== "connected") {
          weChatConnectPending.current = false;
          return client.setComputerHistoryWeChatAccess(false);
        }
        if (connection === "connected") weChatConnectPending.current = false;
        return next;
      } catch (cause) {
        weChatConnectPending.current = false;
        await client.setComputerHistoryWeChatAccess(false).catch(() => undefined);
        throw new Error(weChatConnectionError(errorMessage(cause), t));
      }
    });
  }, [runAction, t]);

  useEffect(() => {
    const wechat = snapshot?.wechat;
    if (!wechat) return;
    if (weChatConnectPending.current) {
      if (wechat.connection === "connecting" || busy) return;
      weChatConnectPending.current = false;
      if (wechat.connection === "connected" || !wechat.enabled) return;
      const message = wechat.connection === "error"
        ? weChatConnectionError(wechat.error, t)
        : null;
      void runAction("capture", (client) => client.setComputerHistoryWeChatAccess(false)).then(() => {
        if (message) setError(message);
      });
      return;
    }
    if (weChatRiskNoticeOpen || weChatGuide) entryCheck.current = null;
    if (busy || weChatGuide) return;
    if (!wechat.enabled || wechat.connection === "disabled" || wechat.connection === "connected") {
      revokedIncompleteWeChat.current = false;
      return;
    }
    if (wechat.connection === "needs_setup" && !revokedIncompleteWeChat.current) {
      revokedIncompleteWeChat.current = true;
      void runAction("capture", (client) => client.setComputerHistoryWeChatAccess(false));
    }
  }, [busy, weChatGuide, weChatRiskNoticeOpen, runAction, snapshot?.wechat, t]);

  const startRecording = useCallback((action: "start" | "resume") => runAction("capture", async (client, isCurrent) => {
    // Keep the optional reader idle if its grant expired. History still checks Accessibility.
    let diskIssue: "needed" | "error" | undefined;
    if (window.memmy?.platform === "darwin") {
      if (panelActive) entryCheck.current = { started: true };
      // After an Accessibility restart the guide may be ready before the first poll.
      const current = snapshot ?? await client.getComputerHistory();
      if (!isCurrent()) return;
      if (current.wechat?.enabled) {
        diskIssue = await checkWeChatDiskAccess() ?? undefined;
        if (!isCurrent()) return;
      }
    }
    saveHistoryPermissionSetup(action);
    const next = action === "resume"
      ? await client.resumeComputerHistoryObservation(diskIssue)
      : await client.startComputerHistoryObservation(diskIssue);
    if (isCurrent() && entryCheck.current && next.observation.state === "running" && diskIssue) {
      entryCheck.current = null;
      setWeChatGuide(diskIssue);
    }
    return next;
  }, t("computerHistory.recordingStartFailed")), [runAction, panelActive, snapshot, t]);

  const startAfterPermissions = useCallback(async () => {
    const next = await startRecording(permissionSetup === "resume" && paused ? "resume" : "start");
    if (next?.observation.state !== "running") throw new Error(t("computerHistory.recordingStartFailed"));
  }, [startRecording, permissionSetup, paused, t]);

  const deleteHistory = useCallback(async (historyId: string) => {
    if (!props.client) return;
    if (pendingDeleteId !== historyId) {
      setPendingDeleteId(historyId);
      return;
    }
    await runAction("history", (client) => client.deleteComputerHistory(historyId));
    setPendingDeleteId(null);
  }, [pendingDeleteId, props.client, runAction]);

  // The service also knows about pending summaries absent from this snapshot.
  const confirmClearHistories = useCallback(async () => {
    const scope = pendingClear;
    setPendingClear(null);
    if (!scope) return;
    await runAction("history", (client) => client.clearComputerHistories(scope));
    setPendingDeleteId(null);
  }, [pendingClear, runAction]);

  const toggleDay = useCallback((key: string) => {
    setCollapsedDays((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openMarkdown = useCallback(async (entry: ComputerHistoryEntry) => {
    setError(null);
    try {
      const open = window.memmy?.openComputerHistoryMarkdown;
      if (typeof open !== "function") throw new Error(t("computerHistory.openMarkdownUnavailable"));
      await open(entry.filePath);
    } catch (cause) {
      setError(t("computerHistory.openMarkdownFailed", { error: errorMessage(cause) }));
    }
  }, [t]);

  return (
    <section className="memory-panel ch">
      <header className="memory-panel__header">
        <div className="memory-panel__header-main">
          <h3 className="memory-panel__title">
            {t("memory.nav.computerHistory")}
          </h3>
        </div>
      </header>

      {error || refreshError || recordingError || snapshot?.observation.retentionDeferred || (narrationError && !narrationQuotaExhausted) ? (
        <div className="ch__notices">
          {error ? <div className="ch__error" role="alert">{error}</div> : null}
          {refreshError ? <div className="ch__error" role="alert">{refreshError}</div> : null}
          {recordingError ? <div className="ch__error" role="alert">{recordingError}</div> : null}
          {narrationError && !narrationQuotaExhausted ? (
            <div className="ch__error" role="alert">{narrationErrorMessage}</div>
          ) : null}
          {snapshot?.observation.retentionDeferred ? (
            <div className="ch__setting-description" role="status">{t("computerHistory.retentionDeferred")}</div>
          ) : null}
        </div>
      ) : null}

      {showIntroduction ? <div className="ch__intro">
        <HistoryLaunchCard onEnable={() => setPendingRecordingAction("start")} />
      </div> : null}
      {showSettings && <div className="ch__settings-card">
      {!showIntroduction && <div className="ch__recording-setting flex items-center justify-between">
        <div className="flex-1 pr-4">
          <div id="computer-history-record-label" className="ch__setting-label">{t("computerHistory.record")}</div>
          <p id="computer-history-record-description" className="ch__setting-description">{t("computerHistory.recordDescription")}</p>
        </div>
        <div className="ch__head-actions">
          {quotaExhausted || recording || paused ? (
            <span
              className={`memory-pill ch__recording-status${quotaExhausted ? " ch__recording-status--quota" : paused ? "" : " memory-pill--processing"}`}
              role="status"
            >
              <span className="ch__recording-status-dot" aria-hidden="true" />
              {t(quotaExhausted ? "computerHistory.tokensExhausted" : paused ? "computerHistory.paused" : "computerHistory.recording")}
            </span>
          ) : null}
          {paused ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy || !!permissionSetup || !props.client}
              onClick={() => setPendingRecordingAction("resume")}
            >
              {t("computerHistory.resume")}
            </Button>
          ) : null}
          <button
            type="button"
            role="switch"
            aria-checked={recording || paused}
            aria-labelledby="computer-history-record-label"
            aria-describedby="computer-history-record-description"
            disabled={busy || !!permissionSetup || !props.client || !snapshot || observationState === "stopping"}
            className={`ch__recording-switch relative inline-flex shrink-0 h-5 w-9 items-center rounded-full border-0 p-0 cursor-pointer transition-colors ${
              recording || paused ? "bg-action-sky" : "bg-border-stone"
            }`}
            onClick={() => recording || paused
              ? void runAction("capture", (client) => client.stopComputerHistoryObservation())
              : setPendingRecordingAction("start")}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${recording || paused ? "translate-x-[18px]" : "translate-x-0.5"}`} />
          </button>
        </div>
      </div>}

      {snapshot && !recording ? <p id="computer-history-capture-state" className="ch__setting-description px-6 py-3" role="status">
        {t(paused ? "computerHistory.capturePausedSettings" : "computerHistory.captureStoppedSettings")}
      </p> : null}

      <fieldset className="ch__dependent-settings" disabled={childSettingsUnavailable}
        inert={childSettingsUnavailable} aria-label={t("computerHistory.childSettings")}
        aria-describedby={!recording ? "computer-history-capture-state" : undefined}>
      {window.memmy?.platform === "darwin" ? <div className="ch__recording-setting flex items-center justify-between">
        <div className="flex-1 pr-4">
          <div id="computer-history-tray-label" className="ch__setting-label">{t("computerHistory.trayIndicator")}</div>
          <p id="computer-history-tray-description" className="ch__setting-description">{t("computerHistory.trayIndicatorDescription")}</p>
        </div>
        <button type="button" role="switch" aria-checked={trayIndicatorEnabled}
          aria-labelledby="computer-history-tray-label" aria-describedby={`computer-history-tray-description${recording ? "" : " computer-history-capture-state"}`}
          className={`ch__recording-switch relative inline-flex shrink-0 h-5 w-9 items-center rounded-full border-0 p-0 cursor-pointer transition-colors ${!paused && trayIndicatorEnabled ? "bg-action-sky" : "bg-border-stone"}`}
          onClick={() => {
            const enabled = !trayIndicatorEnabled;
            setTrayIndicatorEnabled(enabled);
            writeComputerHistoryTrayIndicator(enabled);
          }}>
          <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${trayIndicatorEnabled ? "translate-x-[18px]" : "translate-x-0.5"}`} />
        </button>
      </div> : null}

      {snapshot?.wechat ? (
        <div ref={weChatSettingsRef} className="ch__recording-setting flex items-center justify-between">
          <div className="flex-1 pr-4">
            <div id="computer-history-wechat-label" className="ch__setting-label">
              {t("computerHistory.wechat.label")}
            </div>
            <p id="computer-history-wechat-description" className="ch__setting-description">
              {t("computerHistory.wechat.description")}
            </p>
            {snapshot.wechat.connection !== "disabled" && snapshot.wechat.connection !== "connected" ? (
              <p className="text-xs text-text-ink/60" role="status">
                {diskIssue ? t(diskIssue === "needed" ? "computerHistory.wechat.readAccessDenied" : "computerHistory.wechat.diskCheckFailed")
                  : snapshot.wechat.connection === "unavailable" ? t("computerHistory.wechat.unavailable")
                  : snapshot.wechat.connection === "connecting"
                    ? t(snapshot.wechat.phase === "awaiting_wechat_login" || snapshot.wechat.phase === "waiting_for_login"
                      ? "computerHistory.wechat.awaitingLogin" : "computerHistory.wechat.connecting")
                    : snapshot.wechat.connection === "error"
                      ? weChatConnectionError(snapshot.wechat.error, t)
                      : t("computerHistory.wechat.needsSetup")}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={weChatChecked}
            aria-labelledby="computer-history-wechat-label"
            aria-describedby={`computer-history-wechat-description${recording ? "" : " computer-history-capture-state"}`}
            disabled={busy || !props.client || snapshot.wechat.connection === "connecting"}
            className={`ch__recording-switch relative inline-flex shrink-0 h-5 w-9 items-center rounded-full border-0 p-0 cursor-pointer transition-colors ${
              !paused && weChatChecked ? "bg-action-sky" : "bg-border-stone"
            }`}
            onClick={() => weChatChecked
              ? void runAction("capture", (client) => client.setComputerHistoryWeChatAccess(false))
              : setWeChatRiskNoticeOpen(true)}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${weChatChecked ? "translate-x-[18px]" : "translate-x-0.5"}`} />
          </button>
        </div>
      ) : null}
      {!showIntroduction && <ComputerHistoryBrowserEnhancement client={props.client}
        captureState={recording ? "recording" : paused ? "paused" : "inactive"} />}
      {!showIntroduction && <ComputerHistorySources key={sourcesRevision} client={props.client} syncStatus={snapshot?.memorySync}
        onChoose={() => setSourceSetupMode("edit")} disabled={!recording && !paused} />}
      </fieldset>
      </div>}

      {permissionSetup && props.client ? <ComputerHistoryPermissionGuide
        client={props.client}
        onStart={startAfterPermissions}
        onCancel={() => {
          saveHistoryPermissionSetup(null);
          recordingSeen.current = false;
          setPermissionSetup(null);
        }}
      /> : null}

      {showIntroduction ? null : <div className="ch__head">
        <h4 className="ch__history-title text-sm font-semibold text-text-ink">
          {t("computerHistory.history")}
          <Tooltip content={t("computerHistory.info")} openOnClick variant="description">
            <button type="button" className="ch__info" aria-label={t("memory.learnMore")}><Info size={16} strokeWidth={1.7} aria-hidden="true" /></button>
          </Tooltip>
        </h4>
        <div className="ch__head-actions ch__history-actions">
          {linkedSkills.length && props.onOpenSkill ? (
            <Button
              type="button"
              size="sm"
              className="ch__skills-button"
              aria-expanded={skillsOpen}
              onClick={() => setSkillsOpen((open) => !open)}
            >
              <Wand2 size={14} />
              {t("computerHistory.memorySkills")} ({linkedSkills.length})
            </Button>
          ) : null}
          <div className="ch__menu" ref={clearMenuRef}>
            <Button
              type="button"
              size="sm"
              className="ch__clear-button"
              disabled={busy || !props.client}
              aria-expanded={clearMenuOpen}
              aria-haspopup="menu"
              onClick={() => setClearMenuOpen((open) => !open)}
            >
              <Trash2 size={14} />
              {t("computerHistory.clear")}
              <ChevronDown size={12} />
            </Button>
            {clearMenuOpen ? (
              <div className="ch__menu-sheet" role="menu">
                <button type="button" role="menuitem" onClick={() => { setClearMenuOpen(false); setPendingClear("today"); }}>
                  {t("computerHistory.clearToday")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ch__menu-item--danger"
                  onClick={() => { setClearMenuOpen(false); setPendingClear("all"); }}
                >
                  {t("computerHistory.clearAll")}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>}

      {quotaExhausted ? <p className="ch__quota-description">{t("computerHistory.tokensExhaustedDescription")}</p> : null}

      {skillsOpen && linkedSkills.length ? (
        <section className="ch__skill-list" aria-label={t("computerHistory.memorySkills")}>
          <h5>{t("computerHistory.memorySkills")}</h5>
          {!props.memoryClient ? <p>{t("computerHistory.skillServiceUnavailable")}</p> : null}
          <ul>
            {linkedSkills.map((skill) => {
              const detail = skillDetails[skill.id];
              return (
                <li key={skill.id}>
                  <button
                    type="button"
                    disabled={!props.memoryClient || detail?.available !== true}
                    onClick={() => props.onOpenSkill?.(skill.id)}
                  >
                    <Wand2 size={14} />
                    {detail?.available ? detail.title : detail ? skill.id : t("computerHistory.skillLoading")}
                    {detail?.candidate ? ` · ${t("computerHistory.skillCandidate")}` : null}
                  </button>
                  {detail?.available === false ? <span>{t("computerHistory.skillUnavailable")}</span> : null}
                  <small>{t("computerHistory.skillSources", { count: skill.histories.length })}: {skill.histories.map((history) => history.title).join(", ")}</small>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {showIntroduction ? null : <div className="ch__feed bg-background-paper rounded-card-lg border-content-panel">
        {days.length ? days.map((day) => {
          const collapsed = collapsedDays.has(day.key);
          return (
            <section key={day.key} className="ch__day">
              <button
                type="button"
                className="ch__day-head"
                aria-expanded={!collapsed}
                onClick={() => toggleDay(day.key)}
              >
                {day.label}
                <ChevronDown
                  size={16}
                  className={collapsed ? "ch__caret ch__caret--collapsed" : "ch__caret"}
                  aria-hidden="true"
                />
              </button>
              {collapsed ? null : day.entries.map((entry, index) => {
                const next = day.entries[index + 1];
                const continuous = next ? isContinuous(entry, next) : true;
                const visibleApplications = (entry.applications ?? []).filter(
                  (bundleId) => !HIDDEN_SYSTEM_APPLICATIONS.has(bundleId),
                );
                return (
                  <article key={entry.id} className="ch-entry">
                    <div className="ch-entry__when">{whenLabel(entry, t)}</div>
                    <div className={continuous ? "ch-entry__rail" : "ch-entry__rail ch-entry__rail--gap"}>
                      <span className="ch-entry__dot" />
                    </div>
                    <div className="ch-entry__body">
                      <div className="ch-entry__title-row">
                        <h3>{entry.title}</h3>
                        <div className="ch-entry__row-actions">
                          {entry.memoryId && props.onOpenMemory ? (
                            <Tooltip content={t("computerHistory.openMemory")}>
                              <button
                                type="button"
                                className="ch-entry__action"
                                aria-label={t("computerHistory.openMemoryLabel", { title: entry.title })}
                                onClick={() => props.onOpenMemory?.(entry.memoryId!)}
                              >
                                <BrainCircuit size={14} aria-hidden />
                              </button>
                            </Tooltip>
                          ) : null}
                          <Tooltip content={t("computerHistory.openMarkdown")}>
                            <button
                              type="button"
                              className="ch-entry__action"
                              aria-label={t("computerHistory.openMarkdownLabel", { title: entry.title })}
                              onClick={() => void openMarkdown(entry)}
                            >
                              <FileText size={14} aria-hidden />
                            </button>
                          </Tooltip>
                          {/* A six-hour summary has no raw events of its own to keep. */}
                          {entry.summaryWindow === "6h" ? null : (
                            <Tooltip content={entry.pinned ? t("computerHistory.unpin") : t("computerHistory.pin")}>
                              <span className="inline-flex">
                                <button
                                  type="button"
                                  className={entry.pinned ? "ch-entry__action ch-entry__action--on" : "ch-entry__action"}
                                  disabled={busy || !props.client}
                                  aria-pressed={entry.pinned}
                                  aria-label={t(entry.pinned ? "computerHistory.unpinLabel" : "computerHistory.pinLabel", { title: entry.title })}
                                  onClick={() => void runAction("history", (client) => client.pinComputerHistory(entry.id, !entry.pinned))}
                                >
                                  {entry.pinned ? "★" : "☆"}
                                </button>
                              </span>
                            </Tooltip>
                          )}
                          <Tooltip content={t(entry.id === openEntryId
                            ? "computerHistory.deleteRecording"
                            : pendingDeleteId === entry.id ? "computerHistory.deleteAgain" : "computerHistory.delete")}>
                            <span className="inline-flex">
                              <button
                                type="button"
                                className={pendingDeleteId === entry.id
                                  ? "ch-entry__action ch-entry__action--delete ch-entry__action--confirm"
                                  : "ch-entry__action ch-entry__action--delete"}
                                disabled={busy || !props.client || entry.id === openEntryId}
                                aria-label={t(pendingDeleteId === entry.id ? "computerHistory.confirmDeleteLabel" : "computerHistory.deleteLabel", { title: entry.title })}
                                onClick={() => void deleteHistory(entry.id)}
                              >
                                {pendingDeleteId === entry.id ? t("computerHistory.confirm") : <Trash2 size={14} />}
                              </button>
                            </span>
                          </Tooltip>
                        </div>
                      </div>
                      {entry.description ? (
                        <p className="ch-entry__summary"><Prose text={entry.description} /></p>
                      ) : null}
                      {entry.summaryStatus === "pending" ? (
                        <p className="ch-entry__summary text-text-ink/60" role="status">{t("computerHistory.summaryPending")}</p>
                      ) : null}
                      {visibleApplications.length ? (
                        <ul className="ch-entry__apps">
                          {visibleApplications.map((bundleId) => (
                            <li key={bundleId}>
                              <AppIcon bundleId={bundleId} client={props.client} />
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </section>
          );
        }) : (
          <p className="ch__empty">
            {t(recording ? "computerHistory.emptyRecording" : "computerHistory.empty")}
          </p>
        )}
      </div>}

      <WorkflowSection snapshot={snapshot} />
      <ConfirmDialog
        open={pendingClear !== null}
        title={t(pendingClear === "all" ? "computerHistory.clearConfirmAllTitle" : "computerHistory.clearConfirmTodayTitle")}
        message={t("computerHistory.clearConfirmMessage")}
        cancelLabel={t("dialog.cancel")}
        closeLabel={t("common.close")}
        confirmLabel={t("computerHistory.clearConfirmAction")}
        confirmVariant="danger"
        onCancel={() => setPendingClear(null)}
        onConfirm={() => void confirmClearHistories()}
      />
      <ComputerHistoryRecordingConfirmation
        open={pendingRecordingAction !== null}
        onCancel={() => setPendingRecordingAction(null)}
        onConfirm={() => {
          const action = pendingRecordingAction;
          setPendingRecordingAction(null);
          if (action) {
            if (action === "start") {
              setSourceSetupMode("start");
            } else {
              void startRecording(action);
            }
          }
        }}
      />
      <ComputerHistorySourceDialog
        client={props.client}
        open={sourceSetupMode !== null}
        mode={sourceSetupMode ?? "edit"}
        onCancel={() => setSourceSetupMode(null)}
        onContinue={() => {
          const mode = sourceSetupMode;
          setSourceSetupMode(null);
          setSourcesRevision((revision) => revision + 1);
          if (mode === "start") {
            void startRecording("start");
          }
        }}
      />
      {weChatRiskNoticeOpen ? <ComputerHistoryWeChatRiskConfirmation
        open
        onCancel={() => setWeChatRiskNoticeOpen(false)}
        onConfirm={() => {
          setWeChatRiskNoticeOpen(false);
          setWeChatGuide("connect");
        }}
      /> : null}
      <ComputerHistoryWeChatConfirmation
        open={weChatGuide !== null}
        restoreDiskAccess={weChatGuide === "connect" ? null : weChatGuide}
        busy={busy}
        connection={snapshot?.wechat?.connection ?? null}
        phase={snapshot?.wechat?.phase ?? null}
        error={snapshot?.wechat?.error ?? error}
        onPrepareReader={async () => {
          if (!props.client) throw new Error("Wechat reader is unavailable");
          return props.client.prepareComputerHistoryWeChatReader();
        }}
        onCancel={() => {
          setWeChatGuide(null);
          if (weChatGuide === "connect" && snapshot?.wechat?.enabled && snapshot.wechat.connection !== "connected") {
            void runAction("capture", (client) => client.setComputerHistoryWeChatAccess(false));
          }
        }}
        onLoggedIn={() => beginWeChatConnection()}
        onClose={() => setWeChatGuide(null)}
      />
    </section>
  );
}

/**
 * Workflows have no counterpart in the Codex feed, but they are a Memmy
 * capability rather than a styling choice, so they keep a home below it.
 */
function WorkflowSection(props: { snapshot: ComputerHistorySnapshot | null }) {
  const { t } = useTranslation();
  const workflows = props.snapshot?.workflows ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = workflows.find((item) => item.id === selectedId) ?? workflows[0] ?? null;
  if (!workflows.length) return null;
  return (
    <section className="ch__workflows">
      <div className="ch__workflows-head">
        <h2>{t("computerHistory.workflow")}</h2>
        <select value={selected?.id ?? ""} onChange={(event) => setSelectedId(event.target.value)}>
          {workflows.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
      </div>
      {selected ? <MemoryMarkdown text={selected.markdown} /> : null}
    </section>
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
