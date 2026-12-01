/**
 * "Execution process" inside the task session: whichever agent the other side uses, the requester can expand
 * every step in his own Memmy task instead of switching to the assist record on the board.
 *
 * The data exists only in the detail of one assist (the transcript is not in the list, the inbox or the polling
 * payload), so it is read on demand and cached per request: read on expand, every 3 seconds while running,
 * and once after it finishes (the result write-back carries the final process). This section is UI only and
 * never enters the task message, so the model still reads just the result.
 */
import { ChevronRight, Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { AssistRequest, AssistTranscriptItem, CollabClient } from "../api/collab-client.js";
import { useTranslation } from "../i18n/use-translation.js";
import { assistAgentName } from "./collab-assist-view.js";
import { TranscriptLine } from "./collab-assist-conversation.js";
import styles from "./collab-assist-task.module.css";

/** How often the process is re-read while running: the same cadence as the assist panel. */
export const ASSIST_PROCESS_POLL_MS = 3_000;

/** States that are still moving: the process keeps growing and needs another read. */
const LIVE_STATUS: ReadonlySet<AssistRequest["status"]> = new Set(["pending", "confirm", "running"]);

/**
 * Read the full execution process of one request. A falsy `enabled` sends no request: a collapsed card costs no
 * bandwidth. A failed read keeps the previous result and only notes in the UI that this read did not land.
 */
export function useAssistTranscript(props: {
  collab: CollabClient | null;
  request: Pick<AssistRequest, "id" | "projectId" | "threadId" | "status">;
  enabled: boolean;
}): { items: AssistTranscriptItem[]; loading: boolean; failed: boolean } {
  const { collab, enabled } = props;
  const { id, projectId, threadId, status } = props.request;
  const live = LIVE_STATUS.has(status);
  const [items, setItems] = useState<AssistTranscriptItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const read = useCallback(async (): Promise<AssistTranscriptItem[] | null> => {
    if (!collab) return null;
    try {
      const detail = await collab.assistThread(projectId, threadId);
      const found = detail.thread.requests.find((item) => item.id === id);
      setFailed(false);
      return found?.transcript ?? [];
    } catch {
      setFailed(true);
      return null;
    }
  }, [collab, id, projectId, threadId]);

  useEffect(() => {
    if (!enabled || !collab) return;
    let cancelled = false;
    const load = async () => {
      const next = await read();
      if (cancelled) return;
      if (next !== null) setItems(next);
      setLoading(false);
    };
    setLoading(true);
    void load();
    if (!live) {
      return () => { cancelled = true; };
    }
    const timer = setInterval(() => {
      // Do not refresh while the window is in the background: the same trade-off as other polling on the task page.
      if (document.visibilityState === "visible") void load();
    }, ASSIST_PROCESS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [collab, enabled, live, read]);

  return { items, loading, failed };
}

/** States with a process to show: no entry point while waiting to be accepted, so expanding never shows "nothing yet". */
const PROCESS_STATUS: ReadonlySet<AssistRequest["status"]> = new Set(["running", "done", "failed", "stopped"]);

/**
 * The execution process inside the card: an entry line stating the step count, expanding into descriptions,
 * thinking and tool calls in the order they happened. Collapsed by default, since it sits in the session and
 * expanded would push the model body out of view.
 */
export function AssistProcessBlock(props: { collab: CollabClient | null; request: AssistRequest; inline?: boolean }) {
  const { t } = useTranslation();
  const available = PROCESS_STATUS.has(props.request.status);
  /*
   * The title states who, using which agent: this section sits right under the requester's own "ran N steps",
   * where a bare "execution process" would read as something his machine did. Member and agent names come from
   * the request itself; before an executor is chosen, fall back to a generic wording rather than an empty title.
   */
  const executorName = props.request.executor?.name?.trim() ?? "";
  const executorAgent = assistAgentName(
    props.request.grant?.agent ?? props.request.agent,
    t("collab.assist.executorFallback")
  );
  const processTitle = executorName
    ? t("collab.assist.process.titleOnTheirMachine", { name: executorName, agent: executorAgent })
    : t("collab.assist.process.title");
  const running = props.request.status === "running";
  const [open, setOpen] = useState(false);
  const { items, loading, failed } = useAssistTranscript({
    collab: props.collab,
    request: props.request,
    enabled: open && available
  });

  if (!available) return null;

  return (
    <div className={`${styles.process} ${props.inline ? styles.processInline : ""}`} data-collab-assist-process="">
      <button
        type="button"
        className={styles.processToggle}
        aria-expanded={open}
        data-collab-assist-process-toggle=""
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRight size={12} aria-hidden="true" className={open ? styles.processChevronOpen : styles.processChevron} />
        <span>{processTitle}</span>
        {items.length ? <span className={styles.processCount}>· {t("collab.assist.process.count", { count: String(items.length) })}</span> : null}
      </button>
      {open ? (
        <div className={styles.processBody}>
          {loading ? (
            <p className={styles.processNote}>
              <Loader2 size={12} aria-hidden="true" className={styles.processSpin} />
              {t("collab.assist.process.loading")}
            </p>
          ) : failed ? (
            <p className={styles.processNote}>{t("collab.assist.process.failed")}</p>
          ) : items.length ? (
            <>{items.map((item, index) => <TranscriptLine key={index} item={item} t={t} />)}</>
          ) : running ? (
            <p className={styles.processNote}>
              <Loader2 size={12} aria-hidden="true" className={styles.processSpin} />
              {t("collab.assist.conv.running")}
            </p>
          ) : (
            <p className={styles.processNote}>{t("collab.assist.process.empty")}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
