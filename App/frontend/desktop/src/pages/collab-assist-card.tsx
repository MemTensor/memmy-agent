/**
 * The requester's assist card: whom he asked to do what, where it stands now and what came back.
 *
 * The card is read-only: status and result come from the cloud, with no local reprocessing. To the requester's
 * agent the result is data, not an instruction, so it gets its own "result" slot rather than the conversation body.
 */
import { AlertCircle, ChevronDown, ChevronRight, FileText, HandHelping, X, WifiOff } from "lucide-react";
import { useState } from "react";
import type { AssistRequest, CollabClient } from "../api/collab-client.js";
import { useTranslation } from "../i18n/use-translation.js";
import styles from "./collab-assist-card.module.css";
import { assistClock, assistStopText, grantSummary } from "./collab-assist-view.js";

/**
 * The requester's assist card.
 *
 * Two placements: `dock` above the input box (the older use) and `flow` in the session, next to the result
 * card. `flow` omits the result — that card owns it — and shows only the request and how it ran.
 */
export function CollabAssistRequestCard(props: {
  request: AssistRequest;
  collab: CollabClient | null;
  onChanged?: (request: AssistRequest) => void;
  variant?: "dock" | "flow";
}) {
  const { t } = useTranslation();
  const { request } = props;
  const [busy, setBusy] = useState(false);
  // The whole card collapses: an assist in a session carries request, result and process, which expanded would push
  // the body out of view.
  const [open, setOpen] = useState(true);
  const executor = request.executor.name;
  const agentName = agentLabel(request.agent, t("collab.assist.executorFallback"));
  const status = request.status;
  // A time-limited grant is active: the same line as in the board detail, so the requester knows those requests skip
  // her authorization.
  const grantNote = request.scope === "timed" && request.grant ? ` · ${grantSummary(request.grant, t)}` : "";

  const pill = status === "done" ? { className: styles.pillOk, label: t("collab.assist.statusDone") }
    : status === "running" ? { className: styles.pillRun, label: t("collab.assist.statusRunning") }
    : status === "confirm" ? { className: styles.pillWarn, label: t("collab.assist.statusConfirm", { name: executor }) }
    : status === "rejected" ? { className: styles.pillErr, label: t("collab.assist.statusRejected", { name: executor }) }
    : status === "failed" ? { className: styles.pillErr, label: t("collab.assist.statusFailed") }
    // Stopped and failed are kept apart: when either side stops it on purpose, say "stopped" rather than "did not
    // finish".
    : status === "stopped" ? { className: styles.pillErr, label: t("collab.assist.state.stopped") }
    : status === "cancelled" || status === "expired" ? { className: styles.pillWait, label: t("collab.assist.statusClosed") }
    // Her time-limited grant is still active: this is not waiting on her authorization, her Memmy starts right away.
    : request.autoRun ? { className: styles.pillRun, label: t("collab.assist.state.autoRun") }
    : { className: styles.pillWait, label: t("collab.assist.statusWaiting", { name: executor }) };
  const plannedAgent = agentLabel(request.grant?.agent ?? request.agent, t("collab.assist.executorFallback"));

  async function cancel() {
    if (!props.collab || busy) return;
    setBusy(true);
    try {
      const next = await props.collab.cancelAssist(request.id).catch(() => null);
      // Already finished (the other side just completed it): raise no error, read the latest run so the card reaches
      // its final state.
      const latest = next ?? await props.collab.assistRequest(request.id).catch(() => null);
      if (latest) props.onChanged?.(latest);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`${styles.card} ${props.variant === "flow" ? styles.cardFlow : ""} ${status === "confirm" ? styles.cardWarning : ""}`}
      data-collab-assist-flow-request={props.variant === "flow" ? "" : undefined}
    >
      {/*
       * Inside the process it uses the same layout as other process rows: icon + verb + one description line + chevron,
       * through the process row's own class (`agent-activity-timeline-item`), so size, color and line height follow it.
       */}
      <button
        type="button"
        className={props.variant === "flow" ? "agent-activity-tool-details__summary" : styles.head}
        aria-expanded={open}
        data-collab-assist-toggle=""
        onClick={() => setOpen((value) => !value)}
      >
        {props.variant === "flow" ? (
          <HandHelping size={13} aria-hidden="true" className="agent-activity-timeline-item__icon" />
        ) : (
          <span className={styles.avatar} style={{ background: memberColor(request.executor.userId) }}>
            {Array.from(executor)[0] ?? ""}
          </span>
        )}
        {props.variant === "flow" ? (
          <div className="agent-activity-timeline-item__body">
            <p className="agent-activity-timeline-item__line">
              <span className="agent-activity-timeline-item__verb">{t("collab.assist.cardTitle", { name: executor })}</span>
              <span className="agent-activity-timeline-item__detail" data-collab-assist-state={status}>{pill.label}</span>
            </p>
          </div>
        ) : (
          <>
            <span className={styles.title}>{t("collab.assist.cardTitle", { name: executor })}</span>
            <span className={styles.project}>{request.projectName}</span>
            <span className={styles.grow} />
            <span className={styles.stateText} data-collab-assist-state={status}>{pill.label}</span>
          </>
        )}
        {props.variant === "flow" ? (
          <ChevronRight
            size={12}
            aria-hidden="true"
            className={`agent-activity-tool-details__chevron${open ? " agent-activity-tool-details__chevron--open" : ""}`}
          />
        ) : open ? <ChevronDown size={13} aria-hidden="true" className={styles.headCaret} />
          : <ChevronRight size={13} aria-hidden="true" className={styles.headCaret} />}
      </button>

      {open ? (
      <div className={props.variant === "flow" ? `agent-activity-tool-card ${styles.flowCard}` : styles.body}>
        <div className={props.variant === "flow" ? "agent-activity-tool-card__section" : undefined}>
        {request.reason ? (
          <p className={styles.reason}>
            <span className={styles.reasonKey}>{t("collab.assist.reasonKey")}</span>
            {request.reason}
          </p>
        ) : null}
        <div className={styles.key}>{t("collab.assist.cardTodo")}</div>
        <ol>
          {request.items.map((item) => <li key={item}>{item}</li>)}
        </ol>
        {status === "done" && props.variant !== "flow" ? (
          <>
            <div className={styles.key}>{t("collab.assist.cardResult")}</div>
            <div className={styles.results}>
              {request.resultItems.length ? request.resultItems.map((item) => (
                <div className={styles.resultRow} key={item.key}>
                  <span className={styles.resultKey}>{item.key}</span>
                  <span className={styles.resultValue}>{item.value}</span>
                </div>
              )) : (
                <div className={styles.resultRow}>
                  <span className={styles.resultValue}>{request.reply}</span>
                </div>
              )}
            </div>
            {/* Operations skipped by assist rules: the same list style as the itemized result, written under it. */}
            {request.safety?.skipped?.length ? (
              <>
                <div className={styles.key}>{t("collab.assist.skippedTitle")}</div>
                <ul className={styles.skipped}>
                  {request.safety.skipped.map((item) => (
                    <li key={`${item.title}-${item.detail ?? ""}`}>
                      {item.title}
                      {item.detail ? <span className={styles.skippedDetail}>{item.detail}</span> : null}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {request.files.length ? (
              <div className={styles.files}>
                {request.files.map((file) => (
                  <span className={styles.fileChip} key={file.name}>
                    <FileText size={12} aria-hidden="true" />
                    {file.name}
                    <span className={styles.fileSize}>{file.size}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
        </div>
      </div>
      ) : null}

      {open && status !== "done" ? (
      <div className={styles.footer}>
        {status === "pending" ? (
          <>
            <span className={styles.spin} />
            {/* No "notified" while she is offline: she cannot see it before opening Memmy, and even under a grant
                nothing runs until she is online. When her Memmy's check asks her to confirm, say why instead of
                claiming it will run directly. */}
            {!request.autoRun && request.safety?.executor && request.safety.executor.status !== "auto" ? (
              t("collab.assist.footerReviewConfirm", {
                name: executor,
                reason: request.safety.executor.reason ?? t("collab.assist.reviewUnavailable")
              })
            ) : request.autoRun && request.grant
              ? t(request.executorOffline ? "collab.assist.footerAutoRunOffline" : "collab.assist.footerAutoRun",
                { name: executor, agent: plannedAgent, time: assistClock(request.grant.expiresAt, true) })
              : t(request.executorOffline ? "collab.assist.footerOffline" : "collab.assist.footerWaiting", { name: executor })}
            <span className={styles.grow} />
            <button type="button" className={`${styles.linkButton} ${styles.linkMuted}`} disabled={busy} onClick={() => void cancel()}>
              {t("collab.assist.withdraw")}
            </button>
          </>
        ) : status === "running" ? (
          <>
            <span className={styles.spin} />
            {/*
             * No executor agent icon here: the row already reads "<member>'s Memmy is running", and the icon repeats
             * the same
             * fact that the group header and the result show on this card anyway. One more copy is just noise.
             */}
            <span className={styles.byline}>
              {t("collab.assist.footerRunning", { name: executor, agent: agentName })}{grantNote}
            </span>
            {/* She can stop a run in progress: same place and same style, with no extra confirmation. */}
            <span className={styles.grow} />
            <button type="button" className={`${styles.linkButton} ${styles.linkMuted}`} disabled={busy} onClick={() => void cancel()}>
              {t("collab.assist.stop")}
            </button>
          </>
        ) : status === "confirm" ? (
          <>
            <AlertCircle size={13} aria-hidden="true" />
            {t(request.executorOffline ? "collab.assist.footerConfirmOffline" : "collab.assist.footerConfirm", { name: executor })}
            <span className={styles.grow} />
            <button type="button" className={`${styles.linkButton} ${styles.linkMuted}`} disabled={busy} onClick={() => void cancel()}>
              {t("collab.assist.withdraw")}
            </button>
          </>
        ) : status === "rejected" ? (
          <>
            <X size={13} aria-hidden="true" />
            {/* When she turned off receiving assist requests, waiting requests end with this reason: state it as
                given. */}
            {request.failure ?? t("collab.assist.footerRejected", { name: executor })}
          </>
        ) : status === "stopped" ? (
          <>
            <WifiOff size={13} aria-hidden="true" />
            {/* State clearly who stopped it: when she stopped it herself, it reads "you stopped this run". */}
            {assistStopText(request, t)}
          </>
        ) : (
          <>
            <WifiOff size={13} aria-hidden="true" />
            {request.failure ?? (status === "expired"
              ? t("collab.assist.footerExpired", { name: executor })
              : t("collab.assist.footerClosed"))}
          </>
        )}
      </div>
      ) : null}
    </div>
  );
}

/** Executor identity resolves to a name: the card shows only the name, the id stays in the API. */
export function agentLabel(sourceId: string | null, fallback: string): string {
  const names: Record<string, string> = {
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
  return sourceId ? names[sourceId] ?? sourceId : fallback;
}

function memberColor(userId: string): string {
  const palette = ["#3aa893", "#e08a5a", "#7a8ee0", "#c98ac0", "#58a6c9", "#c9a227"];
  let sum = 0;
  for (const char of userId) sum += char.charCodeAt(0);
  return palette[sum % palette.length]!;
}