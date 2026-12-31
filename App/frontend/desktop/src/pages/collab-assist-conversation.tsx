/**
 * One assist opened from the board: it shows the full context of both sides as a session, matching the position and
 * layout of the read-only member task panel.
 *
 * Each request is one round, and in time order they form a chain: the conversation in the requester's agent where
 * the request originated (user messages, thinking, descriptions and tool calls) → the request → the executor's
 * decision → the prompt the executor's agent received (Memmy also injects hidden format requirements) and its
 * process and reply → the result the requester received, plus any further process and reply. The requester's two
 * segments exist only for requests initiated by Memmy or the DeepSeek Harness; older requests and requests from
 * other agents still show "received content + the reply afterwards". Requester and executor see the same
 * content, other project members do not. While running it re-reads every 3 seconds; after the request ends it
 * reads every 5 seconds for 30 minutes, since the requester side keeps uploading received content and later process.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Brain, ChevronRight, FileText, Inbox, Loader2, Terminal, X } from "lucide-react";
import type { AssistRequest, AssistThread, AssistThreadDetail, AssistTranscriptItem, CollabClient } from "../api/collab-client.js";
import { ApiRequestError } from "../api/http.js";
import type { MessageKey } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import { AgentMessageContent } from "./agent-message-content.js";
import { ConfirmCard } from "./collab-assist-detail.js";
import { AssistAttachments } from "./collab-assist-attachments.js";
import { AssistItems } from "./collab-assist-items.js";
import { agentSourceIdOf, AssistMessageCard, parseAssistEnvelope } from "./collab-assist-message.js";
import {
  AssistAgentLogo,
  assistAgentName,
  assistClock,
  assistIsOpen,
  assistStopText,
  grantDurationLabel,
  pickAssistAgent,
  useAssistAgentChoice
} from "./collab-assist-view.js";
import frame from "./collab-page.module.css";
import { ASSIST_PANEL_WIDTH_STORAGE_KEY, useReaderPanelWidth } from "./collab-reader-resize.js";
import detailStyles from "./collab-assist-detail.module.css";
import styles from "./collab-assist-conversation.module.css";

export type Translate = (key: MessageKey, values?: Record<string, string>) => string;

/** How often to re-read while running. */
const LIVE_POLL_MS = 3_000;
/** How often to re-read after the request ended: the same cadence as the requester's Memmy following the local record. */
const SYNC_POLL_MS = 5_000;
/**
 * How long to wait for the requester's follow-up uploads after the request ended: the same as the local backend's
 * limit for following the requester's record and waiting for the reply after Memmy receives it (30 minutes). Past
 * that nothing new arrives and the panel stops re-reading.
 */
const SYNC_WINDOW_MS = 30 * 60_000;
/** How many lines of the prompt and received content are shown by default. */
const PREVIEW_LINES = 6;

/** The old reference point: the width constant moved to collab-reader-resize. */
export { ASSIST_PANEL_WIDTH_STORAGE_KEY };

export function CollabAssistConversation(props: {
  /** This row in the board list: it draws the title on open, and the session fills in once the detail arrives. */
  thread: AssistThread | null;
  collab: CollabClient | null;
  /**
   * Whether the originating task is still on this computer: "open the originating task" is offered only for tasks
   * that still exist.
   */
  sourceTaskAvailable?: (chatId: string) => boolean;
  onOpenTask?: (chatId: string) => void;
  /** After withdrawing, stopping or confirming: the board re-reads the assist. */
  onChanged?: () => void;
  /**
   * After removal from her own list: hidden for her only (hidden), or deleted when the other side removed it as well
   * (deleted). The board closes the panel and notifies accordingly. When not passed, no "delete" appears. Deleting
   * only removes it from her own list; the other side still sees it.
   */
  onRemoved?: (removed: "hidden" | "deleted") => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  const panelWidth = useReaderPanelWidth(ASSIST_PANEL_WIDTH_STORAGE_KEY, t("collab.assist.conv.resize"));
  const { thread: summary, collab } = props;
  const open = summary !== null;
  const [detail, setDetail] = useState<AssistThreadDetail | null>(null);
  const [offset, setOffset] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** "Delete" was clicked and confirmation is pending: the footer becomes one line plus cancel / delete. */
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  /**
   * The moment used to decide "still waiting for the requester's uploads": updated on open and when a request's wait
   * expires, not on every poll repaint.
   */
  const [clock, setClock] = useState(() => Date.now());
  /** The content read last time: written only when it changed, so the panel does not repaint on every poll. */
  const loadedKey = useRef("");
  /**
   * Which assist is open now (null when closed). Reads are asynchronous: after closing the panel or switching to
   * another assist, a read still in flight must not write back, or the panel would reappear after being closed and
   * could not be closed again.
   */
  const activeThread = useRef<string | null>(null);

  const projectId = summary?.projectId ?? null;
  const threadId = summary?.threadId ?? null;
  activeThread.current = open ? threadId : null;
  // Re-read once when this row in the list changes (new request, different state).
  const changeKey = summary ? `${summary.lastActiveAt ?? ""}|${summary.status}|${summary.attempt}` : "";

  const load = useCallback(async () => {
    if (!collab || !projectId || !threadId) return;
    try {
      const next = await collab.assistThread(projectId, threadId);
      if (activeThread.current !== threadId) return;
      const key = JSON.stringify(next.thread);
      if (key !== loadedKey.current) {
        loadedKey.current = key;
        setDetail(next);
      }
      setLoadFailed(false);
      // The offset between cloud database time and the local clock: session times are shown in local time (the test
      // database is 8 hours off).
      // Each read yields a few tens of milliseconds of jitter, so the offset updates only past one second and the
      // panel does not repaint.
      const server = next.serverTime ? Date.parse(next.serverTime) : Number.NaN;
      const nextOffset = Number.isFinite(server) ? Date.now() - server : 0;
      setOffset((current) => (Math.abs(current - nextOffset) > 1_000 ? nextOffset : current));
    } catch {
      if (activeThread.current === threadId) setLoadFailed(true);
    }
  }, [collab, projectId, threadId]);

  useEffect(() => {
    setDetail(null);
    setError(null);
    setLoadFailed(false);
    setConfirmingRemove(false);
    setClock(Date.now());
    loadedKey.current = "";
  }, [threadId]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load, changeKey]);

  // On reopening, count from the current moment: the moment does not update while the panel is closed.
  useEffect(() => {
    if (open) setClock(Date.now());
  }, [open, changeKey]);

  // Draw nothing while closed; the content read is used only when it belongs to the assist open now.
  const current = open && detail && detail.thread.threadId === threadId ? detail : null;
  const thread = !open ? null : current?.thread ?? summary;
  const live = Boolean(thread?.requests.some((request) => request.status === "running" || request.status === "pending" || request.status === "confirm"));
  useEffect(() => {
    if (!open || !live) return;
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, LIVE_POLL_MS);
    return () => clearInterval(timer);
  }, [open, live, load]);

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") props.onClose();
    }
    document.addEventListener("keydown", handleKeyDown);
    panelRef.current?.focus();
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, props.onClose]);

  const latest = thread?.requests[0] ?? null;
  const confirming = Boolean(thread?.executor.mine && latest?.status === "confirm");
  const choice = useAssistAgentChoice(collab, thread?.projectId ?? null, thread?.requester.userId ?? null, confirming);
  const rounds = useMemo(() => [...(thread?.requests ?? [])].reverse(), [thread]);

  /**
   * After the request ends, the requester side keeps uploading received content and the process and reply that
   * follow. Those uploads do not change the board time or the list row, so the panel keeps reading for 30 minutes
   * after the end. Cloud time is converted to a local moment.
   */
  const syncDeadlines = useMemo(() => {
    const deadlines = new Map<string, number>();
    for (const request of thread?.requests ?? []) {
      if (assistIsOpen(request.status)) continue;
      const end = request.finishedAt ?? request.decidedAt ?? request.createdAt;
      const at = end ? Date.parse(end) : Number.NaN;
      if (Number.isFinite(at)) deadlines.set(request.id, at + offset + SYNC_WINDOW_MS);
    }
    return deadlines;
  }, [thread, offset]);
  const nextDeadline = useMemo(() => {
    const upcoming = [...syncDeadlines.values()].filter((deadline) => deadline > clock);
    return upcoming.length ? Math.min(...upcoming) : null;
  }, [syncDeadlines, clock]);
  const syncing = nextDeadline !== null;

  // Update the moment when the wait expires: stop re-reading and turn "still syncing" into "not read".
  useEffect(() => {
    if (!open || nextDeadline === null) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, nextDeadline - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [open, nextDeadline]);

  useEffect(() => {
    if (!open || live || !syncing) return;
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [open, live, syncing, load]);

  if (!thread || typeof document === "undefined") return null;

  const shift = (iso: string | null) => (iso ? new Date(Date.parse(iso) + offset).toISOString() : null);
  const agentName = assistAgentName(thread.agent, t("collab.assist.executorFallback"));
  const renderParticipant = (name: string, source: string | null, label: string) => (
    <span className={detailStyles.participant}>
      {source ? t("collab.assist.detail.owner", { name }) : name}
      {source && (
        <span className={detailStyles.agentIdentity}>
          <AssistAgentLogo agent={source} name={label} className={detailStyles.agentLogo} markClassName={detailStyles.agentMark} />
          {label}
        </span>
      )}
    </span>
  );
  const confirmAgent = pickAssistAgent(choice, thread.agent);
  const confirmAgentName = choice?.agents.find((item) => item.sourceId === confirmAgent)?.name
    ?? assistAgentName(confirmAgent, t("collab.assist.executorFallback"));
  const sourceTask = current?.thread.sourceTask ?? (thread.mine ? thread.requests.find((request) => request.sourceTask)?.sourceTask ?? null : null);
  const canOpenSource = Boolean(sourceTask && props.onOpenTask && (props.sourceTaskAvailable?.(sourceTask) ?? true));
  const executorTask = thread.executor.mine ? thread.conversationId : null;

  async function remove() {
    if (busy || !collab || !thread) return;
    setBusy(true);
    setError(null);
    try {
      const result = await collab.hideAssistThread(thread.projectId, thread.threadId);
      setConfirmingRemove(false);
      props.onRemoved?.(result.removed);
    } catch {
      setError(t("collab.assist.failed"));
      setConfirmingRemove(false);
    } finally {
      setBusy(false);
    }
  }

  async function act(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (error) {
      // When both stop almost at once, or the other side just finished, the later call gets a 409: not a failure,
      // just refresh the panel.
      if (!(error instanceof ApiRequestError && error.status === 409)) setError(t("collab.assist.failed"));
    } finally {
      props.onChanged?.();
      void load();
      setBusy(false);
    }
  }

  return createPortal(
    <div className={frame.readerLayer}>
      <button type="button" className={frame.readerScrim} aria-label={t("common.close")} tabIndex={-1} onClick={props.onClose} />
      <aside
        ref={panelRef}
        className={frame.readerPanel}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        data-collab-assist-conversation=""
        tabIndex={-1}
        style={panelWidth.style}
      >
        {panelWidth.handle}
        <header className={frame.readerHead}>
          <div className={frame.readerHeadText}>
            <h2 id={titleId} className={frame.readerTitle}>{t("collab.assist.detail.title", { title: thread.title })}</h2>
            <div className={frame.readerHeadMeta}>
              <span className={detailStyles.route}>
                {renderParticipant(thread.requester.name, thread.via, thread.via)}
                <span>→</span>
                {renderParticipant(thread.executor.name, thread.agent, agentName)}
              </span>
            </div>
          </div>
          <div className={frame.readerActions}>
            <button type="button" className={frame.readerAction} aria-label={t("common.close")} title={t("common.close")} onClick={props.onClose}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className={frame.readerBody}>
          {!current && !loadFailed ? <p className={styles.note}>{t("collab.assist.conv.loading")}</p> : null}
          {loadFailed && !current ? <p className={styles.note}>{t("collab.assist.conv.loadFailed")}</p> : null}
          {rounds.map((request) => (
            <AssistRound
              key={request.id}
              request={request}
              thread={thread}
              showIndex={rounds.length > 1}
              withConversation={Boolean(current)}
              syncing={(syncDeadlines.get(request.id) ?? 0) > clock}
              shift={shift}
              t={t}
            />
          ))}
          {thread.executor.mine && latest?.status === "confirm" && collab ? (
            <ConfirmCard
              requesterName={thread.requester.name}
              attempt={latest.attempt}
              agentName={confirmAgentName}
              busy={busy || !confirmAgent}
              onDecide={(decision) => void act(() => collab.decideAssist(latest.id, decision.action === "allow"
                ? {
                  action: "allow",
                  ...(confirmAgent ? { agent: confirmAgent } : {}),
                  scope: decision.scope,
                  ...(decision.scope === "timed" ? { minutes: decision.minutes } : {})
                }
                : { action: "reject" }))}
            />
          ) : null}
          {error ? <p className={detailStyles.error} role="alert">{error}</p> : null}
        </div>

        {confirmingRemove ? (
          <footer className={detailStyles.foot} data-assist-remove-confirm="">
            <span className={detailStyles.footNote}>
              {t("collab.assist.removeConfirm", { other: thread.mine ? thread.executor.name : thread.requester.name })}
            </span>
            <span className={detailStyles.grow} />
            <button type="button" className={detailStyles.button} disabled={busy} onClick={() => setConfirmingRemove(false)}>
              {t("collab.cancel")}
            </button>
            <button
              type="button"
              className={`${detailStyles.button} ${detailStyles.buttonPrimary}`}
              disabled={busy}
              onClick={() => void remove()}
            >
              {t("collab.assist.removeAction")}
            </button>
          </footer>
        ) : (
        <footer className={detailStyles.foot}>
          <span className={detailStyles.footNote}>{t("collab.assist.detail.visibility")}</span>
          <span className={detailStyles.grow} />
          {/* A finished assist can be removed from her own list; one still running is withdrawn or stopped first. */}
          {!live && collab && props.onRemoved ? (
            <button type="button" className={detailStyles.button} disabled={busy} onClick={() => setConfirmingRemove(true)}>
              {t("collab.assist.remove")}
            </button>
          ) : null}
          {thread.mine && latest && (latest.status === "pending" || latest.status === "confirm") && collab ? (
            <button type="button" className={detailStyles.button} disabled={busy} onClick={() => void act(() => collab.cancelAssist(latest.id))}>
              {t("collab.assist.withdraw")}
            </button>
          ) : null}
          {/* The requester can also stop a running request: same place and same style, only the copy changes. */}
          {thread.mine && latest?.status === "running" && collab ? (
            <button type="button" className={detailStyles.button} disabled={busy} onClick={() => void act(() => collab.cancelAssist(latest.id))}>
              {t("collab.assist.stop")}
            </button>
          ) : null}
          {thread.executor.mine && latest?.status === "running" && collab ? (
            <button type="button" className={detailStyles.button} disabled={busy} onClick={() => void act(() => collab.stopAssist(latest.id))}>
              {t("collab.assist.stop")}
            </button>
          ) : null}
          {executorTask && props.onOpenTask ? (
            <button type="button" className={`${detailStyles.button} ${detailStyles.buttonPrimary}`} onClick={() => props.onOpenTask?.(executorTask)}>
              {t("collab.assist.conv.openExecutorTask")}
            </button>
          ) : null}
          {canOpenSource && sourceTask ? (
            <button type="button" className={`${detailStyles.button} ${detailStyles.buttonPrimary}`} onClick={() => props.onOpenTask?.(sourceTask)}>
              {t("collab.assist.detail.openSource")}
            </button>
          ) : null}
        </footer>
        )}
      </aside>
    </div>,
    document.body
  );
}

/**
 * One request: the requester's conversation, request, decision, prompt, process, reply, plus the received result and
 * the process after it.
 */
function AssistRound(props: {
  request: AssistRequest;
  thread: AssistThread;
  showIndex: boolean;
  /**
   * The detail has been read: with no session content, treat it as an older request and show only the parts that
   * exist.
   */
  withConversation: boolean;
  /** This request ended less than 30 minutes ago: the requester side may still be uploading. */
  syncing: boolean;
  shift: (iso: string | null) => string | null;
  t: Translate;
}) {
  const { request, thread, t } = props;
  const executor = thread.executor.name;
  const requester = thread.requester.name;
  const agent = assistAgentName(request.agent ?? request.grant?.agent ?? null, t("collab.assist.executorFallback"));
  const running = request.status === "running";
  const ran = request.status === "running" || request.status === "done" || request.status === "failed" || request.status === "stopped";
  const finished = request.status === "done" || request.status === "failed" || request.status === "stopped"
    || request.status === "rejected" || request.status === "cancelled" || request.status === "expired";
  // New requests carry the full process; older ones have summary steps only, listed by tool call.
  const transcript: AssistTranscriptItem[] = request.transcript
    ?? request.steps.map((step) => ({ kind: "tool" as const, name: step.text, input: "", output: step.output ?? "", status: "done" as const }));
  // The requester's record (present when Memmy or the DeepSeek Harness initiated): render it as a chain when
  // available, otherwise keep the original "received content".
  const chain = props.withConversation && (request.origin != null || request.followup != null);
  // The check verdict: only the executor's one (what it found, why she had to look). Older requests have no safety
  // data and show nothing.
  // The requester's model review was cancelled; even if `safety.requester` remains in old data it is no longer shown.
  const checkLines: Array<{ key: string; text: string }> = [];
  if (request.safety?.executor) {
    const check = request.safety.executor;
    checkLines.push({
      key: "executor",
      text: check.status === "unavailable"
        ? t("collab.assist.checkExecutorMissing")
        : check.status === "auto"
          ? t("collab.assist.checkExecutorClean")
          : t("collab.assist.checkExecutor", { reason: check.reason ?? t("collab.assist.checkExecutorMissing") })
    });
  }
  const redactedCount = request.safety?.redacted ?? 0;
  const requesterSide = (
    <SideHead
      label={t("collab.assist.conv.side.requester", { requester, via: request.via })}
      agent={agentSourceIdOf(request.via)}
      name={request.via}
    />
  );

  return (
    <article className={frame.readerTurn} data-assist-round={request.attempt}>
      {props.showIndex ? (
        <span className={frame.readerTurnIndex}>{t("collab.assist.attemptLabel", { attempt: String(request.attempt) })}</span>
      ) : null}

      {/* 0. The conversation in the requester's agent where this request originated */}
      {chain ? (
        <section className={styles.side} data-assist-part="origin">
          {requesterSide}
          {request.origin?.length
            ? <ChainItems items={request.origin} t={t} />
            : <p className={styles.note}>{t("collab.assist.conv.originPending", { requester, via: request.via })}</p>}
        </section>
      ) : null}

      {/* 1. The request from the requester */}
      <div className={styles.requestSide} data-assist-part="request">
        <span className={styles.byline}>
          {[t("collab.assist.conv.requestBy", { requester, via: request.via }), assistClock(props.shift(request.createdAt))].filter(Boolean).join(" · ")}
        </span>
        <div className={styles.requestBubble}>
          <strong className={styles.requestTitle}>{request.title}</strong>
          {request.reason ? (
            <p className={styles.requestReason}>
              <span className={styles.requestReasonKey}>{t("collab.assist.reasonKey")}</span>
              {request.reason}
            </p>
          ) : null}
          <AssistItems items={request.items} />
          {/* This request comes from the thread detail and carries attachment bodies: list it directly, one
              compact line each. */}
          {request.attachments?.length ? (
            <div className={styles.requestAttachments}>
              <AssistAttachments attachments={request.attachments} />
            </div>
          ) : null}
        </div>
      </div>

      {/* 2. The executor's decision */}
      <p className={styles.decision} data-assist-part="decision">{decisionText(request, thread, agent, props.shift, t)}</p>

      {chain && (request.prompt || request.promptContext || ran) ? (
        <SideHead
          label={t("collab.assist.conv.side.executor", { executor, agent })}
          agent={request.agent ?? request.grant?.agent ?? null}
          name={agent}
        />
      ) : null}

      {/* 2.1 Verdicts of the two checks: whether the requester wrote it clearly, and what the executor concluded.
            Older requests without safety show nothing. */}
      {checkLines.length ? (
        <div className={styles.checks} data-assist-part="checks">
          {checkLines.map((line) => <p key={line.key} className={styles.checkLine}>{line.text}</p>)}
        </div>
      ) : null}

      {/* 3. The prompt the executor's agent received */}
      {request.prompt || request.promptContext ? (
        <section className={styles.section} data-assist-part="prompt">
          <span className={styles.sectionLabel}>{t("collab.assist.conv.prompt", { executor, agent })}</span>
          {request.prompt ? (
            <>
              {request.promptContext ? <span className={styles.subLabel}>{t("collab.assist.conv.promptMessage")}</span> : null}
              <FoldedText text={request.prompt} t={t} />
            </>
          ) : null}
          {request.promptContext ? (
            <>
              <span className={styles.subLabel}>{t("collab.assist.conv.promptContext")}</span>
              <FoldedText text={request.promptContext} t={t} />
            </>
          ) : null}
        </section>
      ) : null}

      {/* 4. The execution process */}
      {ran && (transcript.length || running) ? (
        <section className={styles.section} data-assist-part="process">
          <span className={styles.sectionLabel}>{t("collab.assist.conv.process")}</span>
          <div className={styles.process}>
            {transcript.map((item, index) => <TranscriptLine key={index} item={item} t={t} />)}
            {running ? (
              <p className={styles.runningLine}>
                <Loader2 size={13} aria-hidden="true" className={styles.spinIcon} />
                {t("collab.assist.conv.running")}
              </p>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* 5. The executor's reply */}
      {request.status === "done" ? (
        <div className={frame.readerAgent} data-assist-part="reply">
          <div className={frame.readerAgentHead}>
            <AssistAgentLogo agent={request.agent} name={agent} className={detailStyles.agentLogo} markClassName={detailStyles.agentMark} />
            <span>{t("collab.assist.conv.replyBy", { executor, agent })}</span>
            <span className={styles.byTime}>{assistClock(props.shift(request.finishedAt))}</span>
          </div>
          {request.reply ? <AgentMessageContent content={request.reply} readOnlyFileReferences /> : null}
          {request.resultItems.length ? (
            <dl className={styles.results}>
              {request.resultItems.map((item) => (
                <div key={`${item.key}-${item.value}`} className={styles.resultRow}>
                  <dt>{item.key}</dt>
                  <dd>{item.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {request.files.length ? (
            <div className={detailStyles.files}>
              {request.files.map((file) => (
                <span key={file.name} className={detailStyles.file}>
                  <FileText size={12} aria-hidden="true" />
                  {file.name}
                  <span className={detailStyles.fileSize}>{file.size}</span>
                </span>
              ))}
            </div>
          ) : null}
          {/* Several secrets were hidden before delivering back: explained only when she did hide any. */}
          {redactedCount > 0 ? (
            <p className={styles.redacted}>{t("collab.assist.redacted", { count: String(redactedCount) })}</p>
          ) : null}
        </div>
      ) : null}
      {(request.status === "failed" || request.status === "stopped") ? (
        <p className={detailStyles.failure} data-assist-part="failure">
          <AlertCircle size={13} aria-hidden="true" />
          {request.status === "stopped"
            ? t("collab.assist.conv.notFinished", { reason: assistStopText(request, t) })
            : t("collab.assist.conv.notFinished", { reason: request.failure ?? t("collab.assist.state.failed") })}
        </p>
      ) : null}

      {/* 6. The result the requester received: with a requester record, the process and reply from the step that
            received it; otherwise the received content and the reply */}
      {finished && chain && request.followup?.length ? (
        <section className={styles.side} data-assist-part="followup">
          {requesterSide}
          <ChainItems items={request.followup} t={t} />
        </section>
      ) : finished && props.withConversation ? (
        <>
          {request.delivery ? (
            <section className={styles.section} data-assist-part="delivery">
              <span className={styles.sectionLabel}>
                {[t("collab.assist.conv.delivery", { requester, via: request.via }), assistClock(props.shift(request.deliveredAt))].filter(Boolean).join(" · ")}
              </span>
              <DeliveredText text={request.delivery} t={t} />
              {request.deliveryReply ? (
                <div className={`${frame.readerAgent} ${styles.deliveryReply}`}>
                  <div className={frame.readerAgentHead}>
                    <span>{t("collab.assist.conv.deliveryReply", { requester, via: request.via })}</span>
                  </div>
                  <AgentMessageContent content={request.deliveryReply} readOnlyFileReferences />
                </div>
              ) : null}
            </section>
          ) : request.status !== "cancelled" && !chain ? (
            <p className={styles.note} data-assist-part="delivery">{t("collab.assist.conv.notDelivered", { requester })}</p>
          ) : null}
          {chain && request.status !== "cancelled" ? (
            <p className={styles.note} data-assist-part="followup-pending">
              {t(props.syncing ? "collab.assist.conv.followupPending" : "collab.assist.conv.followupMissing", { requester, via: request.via })}
            </p>
          ) : null}
        </>
      ) : null}
    </article>
  );
}

/** The owner of one segment in the chain: which side, whose agent. */
function SideHead(props: { label: string; agent: string | null; name: string }) {
  return (
    <div className={styles.sideHead}>
      <AssistAgentLogo agent={props.agent} name={props.name} className={detailStyles.agentLogo} markClassName={detailStyles.agentMark} />
      <span>{props.label}</span>
    </div>
  );
}

/**
 * One segment of the requester's record: user messages become their own bubble, while thinking, descriptions and
 * tool calls lay out like the execution process; the step where the result arrives is highlighted as "received result".
 */
export function ChainItems(props: { items: readonly AssistTranscriptItem[]; t: Translate }) {
  const { t } = props;
  const blocks: ReactElement[] = [];
  let group: AssistTranscriptItem[] = [];
  const flush = () => {
    if (!group.length) return;
    const items = group;
    group = [];
    blocks.push(
      <div key={`g${blocks.length}`} className={styles.process}>
        {items.map((item, index) => <TranscriptLine key={index} item={item} t={t} />)}
      </div>
    );
  };
  for (const item of props.items) {
    const delivery = (item.kind === "tool" || item.kind === "user") && item.delivery === true;
    if (item.kind !== "user" && !delivery) {
      group.push(item);
      continue;
    }
    flush();
    const key = `i${blocks.length}`;
    if (delivery) {
      blocks.push(<ReceivedResult key={key} item={item} t={t} />);
    } else if (item.kind === "user") {
      const envelope = parseAssistEnvelope(item.text);
      blocks.push(envelope ? (
        <div key={key} className={styles.received}><AssistMessageCard envelope={envelope} /></div>
      ) : (
        <div key={key} className={styles.userSide} data-assist-item="user">
          <div className={styles.userBubble}>
            <AgentMessageContent content={item.text} readOnlyFileReferences />
          </div>
        </div>
      ));
    }
  }
  flush();
  return <>{blocks}</>;
}

/**
 * The step where the requester receives the result: for an external agent it is the output of that wait / status; for
 * Memmy it is the result message written into the task (shown as a result card).
 */
function ReceivedResult(props: { item: AssistTranscriptItem; t: Translate }) {
  const { item, t } = props;
  const text = item.kind === "tool" ? item.output : item.kind === "user" ? item.text : "";
  return (
    <section className={styles.received} data-assist-item="received">
      <span className={styles.receivedLabel}>
        <Inbox size={13} aria-hidden="true" />
        {t("collab.assist.conv.received")}
      </span>
      {item.kind === "tool" && item.input ? <code className={styles.receivedCommand}>{item.input}</code> : null}
      <DeliveredText text={text} t={t} />
    </section>
  );
}

/**
 * Content the requester received: Memmy's result message shows as a card without exposing its tags; command line
 * output is shown as is.
 */
function DeliveredText(props: { text: string; t: Translate }) {
  const envelope = parseAssistEnvelope(props.text);
  return envelope ? <AssistMessageCard envelope={envelope} /> : <FoldedText text={props.text} t={props.t} />;
}

/** A piece of thinking: collapsed by default showing only the first line, expanding to the full text. */
function ThinkingLine(props: { text: string; truncated?: boolean; t: Translate }) {
  const preview = props.text.trim().split("\n")[0] ?? "";
  return (
    <details className={styles.thinking} data-assist-item="thinking">
      <summary className={styles.thinkingSummary}>
        <Brain size={13} aria-hidden="true" />
        <span className={styles.thinkingLabel}>{props.t("collab.assist.conv.thinking")}</span>
        <span className={styles.thinkingPreview}>{preview}</span>
        <ChevronRight size={12} aria-hidden="true" className={styles.thinkingChevron} />
      </summary>
      <div className={styles.thinkingText}>{props.text}</div>
      {props.truncated ? <p className={styles.truncated}>{props.t("collab.assist.conv.truncated")}</p> : null}
    </details>
  );
}

/** Still waiting on her while she is offline: add that she will see it once she opens Memmy. */
function offlineSuffix(request: AssistRequest, executor: string, t: Translate): string {
  return request.executorOffline ? ` · ${t("collab.assist.conv.offline", { executor })}` : "";
}

/** The executor's decision: one line stating who allowed it, with which agent and to what extent, or why nothing ran. */
function decisionText(
  request: AssistRequest,
  thread: AssistThread,
  agent: string,
  shift: (iso: string | null) => string | null,
  t: Translate
): string {
  const executor = thread.executor.name;
  switch (request.status) {
    case "pending":
      return (request.autoRun
        ? t("collab.assist.conv.decision.autoPending", { executor, agent })
        : t("collab.assist.conv.decision.pending", { executor })) + offlineSuffix(request, executor, t);
    case "confirm":
      return t("collab.assist.conv.decision.confirm", { executor }) + offlineSuffix(request, executor, t);
    case "stopped":
      // Who stopped it, in the viewer's words: when she stopped it herself it reads "you stopped this run".
      return assistStopText(request, t);
    case "rejected":
      return request.failure ?? t("collab.assist.conv.decision.rejected", { executor });
    case "cancelled":
      return t("collab.assist.conv.decision.cancelled");
    case "expired":
      return t("collab.assist.conv.decision.expired", { executor });
    default:
      break;
  }
  if (request.scope === "timed") {
    if (request.decidedMinutes && request.decidedAt) {
      const until = shift(new Date(Date.parse(request.decidedAt) + request.decidedMinutes * 60_000).toISOString());
      return t("collab.assist.conv.decision.timed", {
        executor,
        agent,
        duration: grantDurationLabel(request.decidedMinutes, t),
        time: assistClock(until, true)
      });
    }
    return t("collab.assist.conv.decision.auto", { agent });
  }
  return t("collab.assist.conv.decision.once", { executor, agent });
}

/** A piece of raw text (prompt, received content): the first few lines by default, expandable to the full text. */
export function FoldedText(props: { text: string; t: Translate }) {
  const [open, setOpen] = useState(false);
  const lines = props.text.split("\n");
  const long = lines.length > PREVIEW_LINES || props.text.length > 600;
  const shown = open || !long ? props.text : `${lines.slice(0, PREVIEW_LINES).join("\n").slice(0, 600)}…`;
  return (
    <div className={styles.folded}>
      <pre className={styles.foldedText}>{shown}</pre>
      {long ? (
        <button type="button" className={styles.foldToggle} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? props.t("collab.assist.collapse") : props.t("collab.assist.conv.showAll")}
        </button>
      ) : null}
    </div>
  );
}

/**
 * One entry in the execution process: descriptions render as Markdown; a tool call states what it did in one line,
 * collapsed by default, expanding to the command or arguments and the full output, styled like tool steps on the
 * conversation page.
 */
export function TranscriptLine(props: { item: AssistTranscriptItem; t: Translate }) {
  const { item, t } = props;
  if (item.kind === "omitted") {
    return <p className={styles.omitted}>{t("collab.assist.conv.omitted", { count: String(item.count) })}</p>;
  }
  if (item.kind === "thinking") return <ThinkingLine text={item.text} {...(item.truncated ? { truncated: true } : {})} t={t} />;
  if (item.kind === "text" || item.kind === "user") {
    return (
      <div className={styles.processText}>
        <AgentMessageContent content={item.text} readOnlyFileReferences />
      </div>
    );
  }
  const failed = item.status === "failed";
  // A step skipped by assist rules: the status text becomes "not run (skipped by assist rules)", styled as a tool step.
  const skipped = item.status === "skipped";
  const summary = (
    <>
      {item.status === "running"
        ? <Loader2 size={13} aria-hidden="true" className={`agent-activity-timeline-item__icon ${styles.spinIcon}`} />
        : <Terminal size={13} aria-hidden="true" className="agent-activity-timeline-item__icon" />}
      <div className="agent-activity-timeline-item__body">
        <p className="agent-activity-timeline-item__line">
          <span
            className={skipped ? `${styles.skippedStep} agent-activity-timeline-item__verb` : "agent-activity-timeline-item__verb"}
          >
            {skipped
              ? `${item.name} · ${t("collab.assist.skippedStep")}`
              : failed ? `${item.name} · ${t("collab.assist.state.failed")}` : item.name}
          </span>
        </p>
      </div>
    </>
  );
  const className = "agent-activity-timeline-item agent-activity-timeline-item--tool";
  if (!item.input && !item.output) {
    return <div className={`${className} ${styles.toolRow}`} data-assist-tool="">{summary}</div>;
  }
  return (
    <details className={`${className} agent-activity-tool-details`} data-assist-tool="">
      <summary className="agent-activity-tool-details__summary">
        {summary}
        <ChevronRight size={12} aria-hidden="true" className="agent-activity-tool-details__chevron" />
      </summary>
      <div className="agent-activity-tool-card">
        {item.input ? (
          <div data-detail="arguments" className="agent-activity-tool-card__section">
            <pre className="agent-activity-tool-card__value">{item.input}</pre>
          </div>
        ) : null}
        {item.output ? (
          <div data-detail="result" className="agent-activity-tool-card__section">
            <pre className="agent-activity-tool-card__value">{item.output}</pre>
          </div>
        ) : null}
        {item.truncated ? <p className={styles.truncated}>{t("collab.assist.conv.truncated")}</p> : null}
      </div>
    </details>
  );
}
