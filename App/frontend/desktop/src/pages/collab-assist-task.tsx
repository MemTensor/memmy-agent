/**
 * The member assist parts of the Memmy task page.
 *
 * Executor: when Memmy executes the assist, the assist is itself a Memmy task in the project. A breathing chip
 * above the input box says whose request it is and how this run is going — who stopped it, or its current state;
 * it can stop the run and end a time-limited grant. How far the authorization goes
 * (this once, or "runs directly within 1 hour (until 08:45)") is in the hover tooltip. If a later request in the
 * same investigation needs her confirmation, the confirm card appears at the bottom of the task and the run
 * continues there once she confirms; after the result is sent, a bottom line says who it went to and expands to
 * the content that was sent.
 * Requester: after asking a member for help from a Memmy task, the request card appears at the bottom of that
 * task and its status follows progress; once the result comes back, the card gives way to the result card in the
 * message stream.
 */
import { useCallback, useEffect, useState } from "react";
import type { AssistTaskView, CollabClient } from "../api/collab-client.js";
import { useTranslation } from "../i18n/use-translation.js";
import { ConfirmCard, type ConfirmDecision } from "./collab-assist-detail.js";
import {
  AssistAgentLogo,
  assistAgentName,
  assistStatusKey,
  assistStopText,
  grantSummary,
  pickAssistAgent,
  useAssistAgentChoice
} from "./collab-assist-view.js";
import styles from "./collab-assist-task.module.css";

/** How often the task page reads assist state: the same as the inbox. */
export const ASSIST_TASK_POLL_MS = 5_000;

const EMPTY_VIEW: AssistTaskView = { executing: null, requested: [] };

/**
 * Keep the previous object when the content is unchanged, so other parts of the task page need not repaint on every
 * poll.
 */
function sameView(left: AssistTaskView, right: AssistTaskView): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Read the assist state of one Memmy task. Only read while collaboration is available; a task that is not an
 * assist and has never sent a request gets an empty view and nothing extra appears on the page.
 */
export function useAssistTask(collab: CollabClient | null, chatId: string | null, enabled: boolean) {
  const [view, setView] = useState<AssistTaskView>(EMPTY_VIEW);
  const refresh = useCallback(async () => {
    if (!collab || !chatId || !enabled) return;
    try {
      const next = await collab.assistTask(chatId);
      setView((current) => (sameView(current, next) ? current : next));
    } catch {
      // The local interface is briefly unavailable: keep the previous copy and read again next round.
    }
  }, [collab, chatId, enabled]);

  useEffect(() => {
    setView(EMPTY_VIEW);
    if (!collab || !chatId || !enabled) return;
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, ASSIST_TASK_POLL_MS);
    return () => clearInterval(timer);
  }, [collab, chatId, enabled, refresh]);

  return { view, refresh };
}

/**
 * The assist chip above the input box: it names whose agent sent the request and puts this run's state on the
 * same line rather than a second one. Three appearances carry the state — mint and gently breathing while
 * running, steady mint once it finishes, red only when stopped or failed; details such as the authorization mode
 * and the attempt count go into the hover tooltip instead of the chip.
 */
export function CollabAssistTaskChip(props: { view: AssistTaskView; collab: CollabClient | null; onChanged: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const thread = props.view.executing?.thread;
  if (!thread) return null;
  const latest = thread.requests[0];
  const runningRequest = latest?.status === "running" ? latest : null;
  const running = runningRequest !== null;
  /**
   * This run finished cleanly: mint like the running state, just not breathing — red is reserved for stopped and
   * failed.
   */
  const finished = latest?.status === "done";
  const tone = running ? "running" : finished ? "done" : "stopped";
  const grantLive = thread.scope === "timed" && Boolean(thread.grant?.active);
  const label = t("collab.assist.requestFrom", { name: thread.requester.name, via: thread.via });
  // Leave error details in the conversation. The chip only shows the outcome, or who stopped the run.
  const outcome = latest && !running
    ? latest.status === "stopped"
      ? assistStopText(latest, t)
      : latest.status === "failed"
        ? t("collab.assist.task.executionFailed")
        : t(assistStatusKey(latest))
    : "";
  // The stop sentence already carries the name ("<member> stopped this run"), so the chip does not repeat "<member>'s
  // Memmy request".
  const chipText = !outcome || latest?.status === "stopped" ? outcome || label : `${label} · ${outcome}`;
  // Details only worth a hover: the attempt count, how far the authorization goes and how this run ended.
  const detail = [
    latest && thread.attempt > 1 ? t("collab.assist.attemptLabel", { attempt: String(thread.attempt) }) : "",
    thread.scope === "timed" && thread.grant
      ? grantSummary(thread.grant, t)
      : thread.scope && latest?.status !== "confirm" && latest?.status !== "pending" ? t("collab.assist.scopeOnce") : "",
    latest && latest.status !== "stopped" ? outcome : ""
  ].filter(Boolean).join(" · ");

  async function act(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await run();
    } catch {
      // On failure the chip stays as it is, and the next read reports the real state.
    } finally {
      setBusy(false);
      props.onChanged();
    }
  }

  const collab = props.collab;
  return (
    <div className={styles.chipRow}>
      <div
        className={`${styles.chip} ${tone === "running" ? styles.chipRunning : tone === "done" ? styles.chipDone : styles.chipStopped}`}
        role="status"
        data-collab-assist-chip=""
        data-state={tone}
        title={detail ? `${label} · ${detail}` : label}
      >
        <span className={styles.pulse} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className={styles.chipText}>{chipText}</span>
        {runningRequest && collab ? (
          <button type="button" className={styles.chipAction} disabled={busy} onClick={() => void act(() => collab.stopAssist(runningRequest.id))}>
            {t("collab.assist.stop")}
          </button>
        ) : null}
        {grantLive && collab ? (
          <button
            type="button"
            className={styles.chipAction}
            disabled={busy}
            onClick={() => void act(() => collab.revokeAssistGrant(thread.projectId, thread.requester.userId))}
          >
            {t("collab.assist.endGrant")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Bottom of the task: the confirm card the executor has to act on.
 *
 * The requester's request and its execution process both sit in the session (see assistFlow in home-page), so
 * they are not repeated here; "sent to" is left out as well, since the result and process are already visible in the
 * session and that line would only be noise.
 */
export function CollabAssistTaskDock(props: { view: AssistTaskView; collab: CollabClient | null; onChanged: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const { view, collab } = props;
  const executing = view.executing;
  const thread = executing?.thread ?? null;
  const pendingConfirm = executing?.confirm ?? null;
  // The candidate list has to be requested on every render: this dock is mounted from the very first render of the
  // task page and only shows its card once a request is waiting for confirmation, so a hook called after the early
  // return below would change the number of hooks between renders and throw React error #310 on arrival.
  const choice = useAssistAgentChoice(
    collab,
    pendingConfirm?.projectId ?? null,
    pendingConfirm?.requester.userId ?? null,
    pendingConfirm !== null
  );
  if (!thread || !pendingConfirm) return null;
  // No more switching after this screen: the closure works on the same request.
  const confirm = pendingConfirm;
  // Who executes on confirm: the same candidates as the authorization dialog — reuse the previous agent if it can
  // still run, otherwise the default one.
  const confirmAgent = pickAssistAgent(choice, confirm.lastAgent ?? thread.agent ?? null);

  async function decide(decision: ConfirmDecision) {
    if (!collab || busy) return;
    setBusy(true);
    try {
      const agent = confirmAgent ?? "memmy";
      await collab.decideAssist(confirm.id, decision.action === "allow"
        ? { action: "allow", agent, scope: decision.scope, ...(decision.scope === "timed" ? { minutes: decision.minutes } : {}) }
        : { action: "reject" });
    } catch {
      // The request may already have been handled elsewhere: the next read updates it.
    } finally {
      setBusy(false);
      props.onChanged();
    }
  }

  const agentName = choice?.agents.find((item) => item.sourceId === confirmAgent)?.name
    ?? assistAgentName(confirmAgent, t("collab.assist.executorFallback"));
  return (
    <div className={styles.dock} data-collab-assist-dock="">
      <ConfirmCard
        requesterName={thread.requester.name}
        attempt={confirm.attempt}
        agentName={agentName}
        busy={busy}
        onDecide={(decision) => void decide(decision)}
      />
    </div>
  );
}

/** The request and result cards in the message stream need the executor agent icon too. */
export { AssistAgentLogo };

/**
 * Background color of a member avatar: a stable color picked by id, so the same person looks the same on her own side
 * and on the member side.
 */
export function memberColor(userId: string): string {
  const palette = ["#3aa893", "#e08a5a", "#7a8ee0", "#c98ac0", "#58a6c9", "#c9a227"];
  let sum = 0;
  for (const char of userId) sum += char.charCodeAt(0);
  return palette[sum % palette.length]!;
}
