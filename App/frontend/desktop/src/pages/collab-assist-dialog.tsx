/**
 * The member assist authorization dialog.
 *
 * It preselects the agent last used for that member and defaults the authorization scope to this once.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, ChevronDown, X } from "lucide-react";
import type {
  AssistAgent,
  AssistGrantMinutes,
  AssistInboxItem,
  AssistRequest,
  AssistSafety,
  AssistScope,
  CollabClient
} from "../api/collab-client.js";
import { Button } from "../components/button.js";
import { Modal } from "../components/modal.js";
import { Select } from "../components/Select.js";
import { useTranslation } from "../i18n/use-translation.js";
import { agentSourceSquareLogoUrl } from "./agent-source-logos.js";
import { AssistAttachments } from "./collab-assist-attachments.js";
import { AssistItems } from "./collab-assist-items.js";
import { DEFAULT_GRANT_MINUTES, GrantDurationPicker, assistReviewLine, assistWaitedText, grantDurationLabel } from "./collab-assist-view.js";
import projectStyles from "./collab-page.module.css";
import styles from "./collab-assist-dialog.module.css";

export function CollabAssistDialog(props: {
  open: boolean;
  /** The request that arrived: who sent it, what to do, which project it came from. */
  request: AssistInboxItem | null;
  /**
   * The latest safety check for this request: the host passes it in on every inbox poll. When the check finishes
   * after the dialog opened, the reason line relies on it; the `request` object stays the same, so her choice here is
   * never reset.
   */
  safety?: AssistSafety | null;
  collab: CollabClient | null;
  /**
   * She has chosen: on allow it carries the agent and the authorization mode (a time-limited grant adds
   * the duration); on deny it carries only the action.
   */
  onDecided: (decision: { action: "allow" | "reject"; agent?: string; scope?: AssistScope; minutes?: AssistGrantMinutes }) => Promise<void> | void;
  /**
   * Guide demo in progress: the dialog is the lit area and "allow" is the outlined target, and its own scrim yields
   * to the guide's.
   */
  demoAnchor?: boolean;
  /** Close the dialog without deciding: the request stays in the inbox waiting for her. */
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const scopeId = useId();
  const [agents, setAgents] = useState<AssistAgent[] | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [scope, setScope] = useState<AssistScope>("once");
  const [minutes, setMinutes] = useState<AssistGrantMinutes>(DEFAULT_GRANT_MINUTES);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * The inbox carries no attachment body: once the detail with bodies arrives, it replaces the request used for
   * display.
   */
  const [detail, setDetail] = useState<AssistRequest | null>(null);
  const durationRef = useRef<HTMLDivElement | null>(null);
  const { collab, open, request } = props;
  const options = useMemo(() => (agents ?? []).map((item) => {
    const logo = agentSourceSquareLogoUrl(item.sourceId);
    return {
      value: item.sourceId,
      label: item.name,
      icon: logo
        ? <img className={styles.agentLogo} src={logo} alt="" />
        : <span className={styles.agentMark}>{Array.from(item.name)[0] ?? "A"}</span>
    };
  }), [agents]);

  // In a short window, scroll the newly opened duration choice into view.
  useEffect(() => {
    if (scope === "timed") durationRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [scope]);

  useEffect(() => {
    if (!open || !collab || !request) return;
    let cancelled = false;
    setAgents(null);
    setAgent(null);
    setScope("once");
    setMinutes(DEFAULT_GRANT_MINUTES);
    setBusy(false);
    setError(null);
    void collab.assistAgents(request.projectId, request.requester.userId)
      .then((choice) => {
        if (cancelled) return;
        const usable = choice.agents.filter((item) => item.available);
        setAgents(usable);
        const preferred = usable.find((item) => item.sourceId === choice.defaultAgent) ?? usable[0] ?? null;
        setAgent(preferred?.sourceId ?? null);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [collab, open, request]);

  // Inbox requests carry no attachment body, so the dialog fetches the detail on open. If that fails, the attachment
  // section is simply not shown and no error interrupts her.
  useEffect(() => {
    setDetail(null);
    if (!open || !collab || !request || request.attachments !== null) return;
    let cancelled = false;
    void collab.assistRequest(request.id, { withAttachments: true })
      .then((full) => {
        if (!cancelled) setDetail(full);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [collab, open, request]);

  if (!request) return null;
  const shown = detail && detail.id === request.id ? detail : request;
  const attachments = shown.attachments ?? [];
  const requester = request.requester.name;
  const title = t("collab.assist.title", { name: requester });
  const chosen = agents?.find((item) => item.sourceId === agent) ?? null;
  const agentName = chosen?.name ?? t("collab.assist.executorFallback");
  const waited = assistWaitedText(request.waitingSeconds, t);
  // The copy from the host is the newest; the detail was fetched for attachments and may lag behind the inbox,
  // so whichever one carries a verdict is used.
  const safety = props.safety?.executor ? props.safety : shown.safety;
  const reviewLine = assistReviewLine({ safety }, t);
  const detailsLabel = attachments.length
    ? shown.reason ? t("collab.assist.dialog.backgroundAndAttachments") : t("collab.assist.dialog.viewAttachments")
    : t("collab.assist.dialog.background");

  async function submit(action: "allow" | "reject") {
    if (busy) return;
    if (action === "allow" && !agent) return;
    setBusy(true);
    setError(null);
    try {
      await props.onDecided({
        action,
        ...(action === "allow" && agent ? { agent, scope, ...(scope === "timed" ? { minutes } : {}) } : {})
      });
    } catch {
      setError(t("collab.assist.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={title}
      showHeader={false}
      onClose={busy ? undefined : props.onClose}
      closeLabel={t("common.close")}
      className={styles.dialog}
      bodyClassName={styles.body}
      footerClassName={styles.footer}
      backdropClassName={props.demoAnchor ? `${styles.backdrop} ${styles.backdropYield}` : styles.backdrop}
      demoGuideAnchor={props.demoAnchor ? "assist-dialog" : undefined}
      footer={(
        <div className={projectStyles.footerButtons}>
          <Button
            variant="ghost"
            className={projectStyles.simpleCreateFooterButton}
            disabled={busy}
            onClick={() => void submit("reject")}
          >
            {t("collab.assist.reject")}
          </Button>
          <Button
            variant="primary"
            className={projectStyles.simpleCreateFooterButton}
            disabled={busy || !agent}
            data-demo-guide={props.demoAnchor ? "assist-allow" : undefined}
            onClick={() => void submit("allow")}
          >
            {scope === "timed"
              ? t("collab.assist.dialog.allowTimed", { duration: grantDurationLabel(minutes, t) })
              : t("collab.assist.dialog.allowOnce")}
          </Button>
        </div>
      )}
    >
      <header className={styles.header}>
        <span className={styles.avatar} aria-hidden="true">{Array.from(requester)[0]}</span>
        <div className={styles.requester}>
          <h2>{title}</h2>
          <p>{waited ? t("collab.assist.dialog.projectWaited", { project: request.projectName, waited }) : request.projectName}</p>
        </div>
        <button type="button" className={styles.close} onClick={props.onClose} disabled={busy} aria-label={t("collab.assist.dialog.postpone")}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {reviewLine && (
        <p className={styles.review}>
          <AlertCircle size={16} aria-hidden="true" />
          <span>{reviewLine}</span>
        </p>
      )}
      <div className={styles.scroll}>
        <div className={styles.request} key={shown.id}>
          {shown.title && <h3>{shown.title}</h3>}
          <AssistItems items={shown.items} showSummary={false} />
          {(shown.reason || attachments.length > 0) && (
            <details className={styles.details}>
              <summary>
                <ChevronDown size={14} aria-hidden="true" />
                {detailsLabel}
                {attachments.length > 0 && (
                  <span className={styles.attachmentCount}>
                    · {t("collab.assist.dialog.attachmentCount", { count: String(attachments.length) })}
                  </span>
                )}
              </summary>
              <div className={styles.detailsBody}>
                {shown.reason && <p>{shown.reason}</p>}
                <AssistAttachments attachments={attachments} />
              </div>
            </details>
          )}
        </div>
        <div className={styles.settings}>
          <Select
            label={t("collab.assist.dialog.executor")}
            placeholder={t(agents === null ? "collab.assist.dialog.loading" : "collab.assist.dialog.noAgents")}
            value={agent ?? ""}
            options={options}
            onValueChange={setAgent}
            disabled={busy || options.length === 0}
            labelClassName={styles.fieldLabel}
            buttonClassName={styles.selectButton}
            menuClassName={styles.selectMenu}
          />
          <div>
            <span className={styles.fieldLabel} id={scopeId}>{t("collab.assist.dialog.scope")}</span>
            <div className={styles.scopes} role="radiogroup" aria-labelledby={scopeId}>
              <label>
                <input type="radio" name={scopeId} checked={scope === "once"} onChange={() => setScope("once")} disabled={busy} />
                <span>{t("collab.assist.scopeOnce")}</span>
              </label>
              <label>
                <input type="radio" name={scopeId} checked={scope === "timed"} onChange={() => setScope("timed")} disabled={busy} />
                <span>{t("collab.assist.dialog.timed")}</span>
              </label>
            </div>
          </div>
          {scope === "timed" && (
            <div className={styles.timed} ref={durationRef}>
              <div className={styles.duration}>
                <span>{t("collab.assist.dialog.duration")}</span>
                <GrantDurationPicker value={minutes} onChange={setMinutes} disabled={busy} />
              </div>
              <p>{t("collab.assist.dialog.timedDescription", { name: requester, agent: agentName })}</p>
            </div>
          )}
        </div>
        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    </Modal>
  );
}
