/**
 * The member assist host: polls the inbox, opens the authorization dialog and takes people to where the assist
 * lives.
 *
 * Mounted at the app root: collaboration projects work only in account mode, so this runs under the same
 * condition. The executor's requests are polled every 5 seconds — the cloud has no push channel, and invites and
 * approvals work the same way.
 *
 * Assist lives in a project: when Memmy executes, it is a Memmy task in that project and the app enters it
 * directly after approval; when an external agent executes, it opens the project board and expands this assist on
 * the right. Requests that need her decision are put in front of her through the dialog itself, so nothing floats
 * over the window for them; once a request is handled elsewhere (allowed in another place, run automatically under
 * a grant, withdrawn, expired), the open dialog closes by itself.
 *
 * The requester is notified here too: for requests sent from an external agent, the agent often does not wait
 * for the result in that round, since the other side may be offline. When the result arrives and the agent has
 * not taken it, a notification tells the requester to go back to that agent for it, or to check assist in the project.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AssistInboxItem, AssistOutcome, CollabClient } from "../api/collab-client.js";
import { requestAssistFocus } from "../app/collab-assist-focus.js";
import { registerAssistInboxRefresh } from "../app/collab-assist-refresh.js";
import { dispatchDemoGuide, getDemoGuideState, isDemoGuideActive, subscribeDemoGuide } from "../app/collab-demo-guide-store.js";
import { getCollabProjectsSnapshot } from "../app/collab-projects-store.js";
import { useOptionalNotificationCenter } from "../components/notification-center.js";
import type { MessageKey } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import { CollabAssistDialog } from "./collab-assist-dialog.js";

/** Inbox polling interval: the same as the board, fast without being intrusive. */
export const ASSIST_POLL_MS = 5_000;

/** Requests waiting on her: waiting for authorization or waiting for confirmation. */
function waitingForHer(item: AssistInboxItem): boolean {
  return item.status === "pending" || item.status === "confirm";
}

/**
 * Whether this request has to be put in front of her in the authorization dialog right now.
 *
 * <p>Two cases, both decided by the cloud and neither needing an extra announcement:</p>
 * <ul>
 *   <li>{@code pending}: either no grant is in effect, or the grant is valid but the check verdict says she should
 *       look first. The verdict case only counts once the verdict has landed — a request that just arrived has none,
 *       and a dialog then would make her sit through an empty run with no reason line. A check that could not
 *       complete (unavailable) counts here as well.</li>
 *   <li>{@code confirm}: the same investigation asks again after a one-off grant, with no time-limited grant in
 *       effect. When Memmy ran it and the task still exists the confirmation lives at the bottom of that task
 *       instead, so only the rest opens the dialog.</li>
 * </ul>
 */
function needsHerDecisionHere(item: AssistInboxItem): boolean {
  if (item.status === "confirm") return !confirmsInTask(item);
  if (item.status !== "pending" || item.autoRun) return false;
  if (!item.granted) return true;
  const check = item.safety?.executor;
  return check != null && check.status !== "auto";
}

/** The result notification the requester receives: title and body follow the outcome. */
function outcomeNotice(
  outcome: AssistOutcome,
  t: (key: MessageKey, values?: Record<string, string>) => string
): { variant: "success" | "info" | "warning"; title: string; body: string } {
  const name = outcome.executor.name;
  const title = outcome.title;
  switch (outcome.status) {
    case "done":
      return {
        variant: "success",
        title: t("collab.assist.outcome.doneTitle", { name }),
        body: t("collab.assist.outcome.doneBody", { title, via: outcome.via, name })
      };
    case "rejected":
      // When she turned off receiving assist requests, the reason is in failure: state it as given.
      return {
        variant: "warning",
        title: t("collab.assist.outcome.rejectedTitle", { name }),
        body: outcome.failure ?? t("collab.assist.outcome.rejectedBody", { title })
      };
    case "expired":
      return {
        variant: "warning",
        title: t("collab.assist.outcome.expiredTitle"),
        body: t("collab.assist.outcome.expiredBody", { name, title })
      };
    case "stopped":
      return {
        variant: "info",
        title: t("collab.assist.outcome.stoppedTitle", { name }),
        body: t("collab.assist.outcome.stoppedBody", { title })
      };
    default:
      return {
        variant: "warning",
        title: t("collab.assist.outcome.failedTitle", { name }),
        body: t("collab.assist.outcome.failedBody", { title, reason: outcome.failure ?? t("collab.assist.state.failed") })
      };
  }
}

/**
 * Waiting for confirmation, last run by Memmy and the task still exists: confirmation happens at the bottom of that
 * task, without a separate dialog.
 */
function confirmsInTask(item: AssistInboxItem): boolean {
  return item.status === "confirm" && item.lastAgent === "memmy" && Boolean(item.conversationId);
}

export function CollabAssistHost(props: {
  collab: CollabClient | null;
  /** Collaboration projects are available in account mode; once off, no more polling. */
  enabled: boolean;
  /**
   * Open a Memmy task: when the executor picked Memmy the assist is a real task in the project, so enter it
   * directly. The parameter is the task's chat id.
   */
  onOpenTask?: (conversationId: string) => void;
  /**
   * Open the board of a local project: assists run by an external agent expand their detail on the right of the
   * board.
   */
  onOpenBoard?: (localProjectId: string) => void;
}) {
  const { t } = useTranslation();
  const notifications = useOptionalNotificationCenter();
  /**
   * The guide's current state: the authorization dialog is the lit area and the scrim yields to the guide; stepping
   * back also has to close the dialog.
   */
  const demoGuide = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  const demoGuideActive = demoGuide.status === "active";
  const demoMemberUserId = demoGuide.memberUserId;
  const { collab, enabled } = props;
  /** The parent passes new functions on every render: keep them in a ref so polling does not restart because of it. */
  const openTaskRef = useRef(props.onOpenTask);
  openTaskRef.current = props.onOpenTask;
  const openBoardRef = useRef(props.onOpenBoard);
  openBoardRef.current = props.onOpenBoard;
  const [inbox, setInbox] = useState<AssistInboxItem[]>([]);
  const [dialogRequest, setDialogRequest] = useState<AssistInboxItem | null>(null);
  /** Requests whose authorization dialog has already opened automatically. */
  const prompted = useRef(new Set<string>());
  /** Requester results already notified: no duplicate even when local deletion fails. */
  const announcedOutcomes = useRef(new Set<string>());

  /**
   * Take the person to this assist: enter that task when Memmy executes, otherwise open the project board and expand
   * the detail.
   */
  const openAssist = useCallback((item: { projectId: string; threadId: string; conversationId?: string | null }, viaMemmy: boolean) => {
    if (viaMemmy && item.conversationId && openTaskRef.current) {
      openTaskRef.current(item.conversationId);
      return;
    }
    const project = (getCollabProjectsSnapshot().projects ?? []).find((candidate) => candidate.id === item.projectId);
    if (!project?.localProjectId || !openBoardRef.current) return;
    requestAssistFocus({ projectId: item.projectId, threadId: item.threadId });
    openBoardRef.current(project.localProjectId);
  }, []);

  /**
   * Requester side: a request sent by an external agent has a result the agent has not taken yet; notify once per
   * request and delete the local one afterwards.
   */
  const announceOutcomes = useCallback(async () => {
    if (!collab?.assistOutcomes || !notifications) return;
    let outcomes: AssistOutcome[];
    try {
      outcomes = await collab.assistOutcomes();
    } catch {
      return;
    }
    for (const outcome of outcomes) {
      if (announcedOutcomes.current.has(outcome.requestId)) continue;
      announcedOutcomes.current.add(outcome.requestId);
      const notice = outcomeNotice(outcome, t);
      notifications.notify({
        variant: notice.variant,
        title: notice.title,
        body: notice.body,
        actionLabel: t("collab.assist.outcome.action"),
        onAction: () => openAssist({ projectId: outcome.projectId, threadId: outcome.threadId }, false)
      });
      void collab.dismissAssistOutcome?.(outcome.requestId).catch(() => undefined);
    }
  }, [collab, notifications, t, openAssist]);

  const poll = useCallback(async (requestId?: string): Promise<boolean> => {
    if (!collab || !enabled) return false;
    void announceOutcomes();
    let next: AssistInboxItem[] = [];
    try {
      next = (await collab.assistInbox()).requests;
    } catch {
      return false;
    }
    setInbox(next);
    // The request was handled elsewhere: the open authorization dialog no longer means anything, so close it.
    setDialogRequest((current) => (
      current && !next.some((item) => item.id === current.id && waitingForHer(item)) ? null : current
    ));
    const requested = next.find((item) => item.id === requestId && item.status === "pending" && !item.autoRun);
    if (requested) {
      prompted.current.add(requested.id);
      setDialogRequest(requested);
    }
    // Requests that need her decision all go through the same dialog, once each: a first request waiting for
    // authorization, the same investigation asking again after a one-off grant, and a time-limited grant whose
    // verdict demands a look. No separate announcement tells her to come and look, because the dialog already is
    // that announcement.
    const asking = next.find((item) => needsHerDecisionHere(item) && !prompted.current.has(item.id));
    if (asking) {
      prompted.current.add(asking.id);
      // Do not switch while a dialog is open: the choice she is making must not be interrupted.
      setDialogRequest((current) => current ?? asking);
    }
    // Confirmation after a one-off grant, when Memmy ran the investigation and that task still exists: the
    // confirmation belongs at the bottom of that task, so she is not pulled out of what she is doing. Opening that
    // task shows the card; the board's waiting strip states it as well.
    return Boolean(requested);
  }, [collab, enabled, announceOutcomes]);

  useEffect(() => {
    prompted.current.clear();
    setInbox([]);
    setDialogRequest(null);
  }, [collab, enabled]);

  /**
   * How the demo member's request opens and closes during the guide: open when it should, close as soon as this stop
   * is left.
   *
   * The "wait for request" stop (including retry and back) clears the "already opened" record, so the dialog
   * returns when the person reaches the authorization screen again.
   * At every other moment — screen change, "skip this step", leaving the guide, the cloud ending it — the dialog
   * closes immediately. Otherwise it would linger until the next inbox poll (5 seconds), and the person would see
   * "I clicked skip and the window is still there".
   * The request itself is not denied or withdrawn on her behalf: denying is a separate decision, and the guide
   * withdraws it in "back".
   */
  useEffect(() => {
    if (!demoMemberUserId) return;
    if (demoGuideActive && demoGuide.phase === "help-waiting") {
      for (const item of inbox) {
        if (item.requester.userId === demoMemberUserId) prompted.current.delete(item.id);
      }
      return;
    }
    if (demoGuideActive && demoGuide.phase === "help-dialog") return;
    setDialogRequest((current) => (current && current.requester.userId === demoMemberUserId ? null : current));
    for (const item of inbox) {
      if (item.requester.userId !== demoMemberUserId) continue;
      // Record it as "already shown" rather than deleting it: the request stays in the inbox for a second or two
      // after the demo finishes, and deleting it would open the dialog again.
      prompted.current.add(item.id);
    }
  }, [demoGuideActive, demoGuide.phase, demoMemberUserId, inbox]);

  useEffect(() => {
    registerAssistInboxRefresh(poll);
    return () => registerAssistInboxRefresh(null);
  }, [poll]);

  useEffect(() => {
    if (!collab || !enabled) return;
    void poll();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void poll();
    }, ASSIST_POLL_MS);
    return () => clearInterval(timer);
  }, [collab, enabled, poll]);

  if (!collab || !enabled) return null;

  return (
    <CollabAssistDialog
      open={dialogRequest !== null}
      request={dialogRequest}
      // When the check completes after the dialog opened, the reason line relies on this copy; the request object is
      // untouched, so the choice is not reset.
      safety={inbox.find((item) => item.id === dialogRequest?.id)?.safety ?? dialogRequest?.safety ?? null}
      collab={collab}
      demoAnchor={demoGuideActive}
      onDecided={async (decision) => {
        if (!dialogRequest) return;
        const request = dialogRequest;
        const decided = await collab.decideAssist(request.id, decision);
        setDialogRequest(null);
        void poll();
        if (decision.action !== "allow") return;
        // During the guide, allow also enters that task: the demo has to show the assist chip, the process and "sent
        // to",
        // on the same path as production. The only difference is that a missing task counts as "this step did not
        // finish" instead of falling back to the board. The assist detail on the right (technical detail, injected
        // prompts) is not meant for people to read and must never stop there.
        if (isDemoGuideActive()) {
          dispatchDemoGuide({ type: "help-decided", allow: true });
          if (decision.agent === "memmy" && openTaskRef.current) {
            const conversationId = await waitForMemmyTask(collab, decided.id);
            if (conversationId) {
              openTaskRef.current(conversationId);
              return;
            }
            // 15 seconds without that task: this step counts as unfinished, and the guide offers retry and skip.
            dispatchDemoGuide({ type: "fail", reason: t("collab.demo.failed.help") });
          }
          // Executed by an external agent (or no task to enter): open the project board and expand this assist on the
          // right.
          openAssist({ projectId: request.projectId, threadId: request.threadId }, false);
          return;
        }
        // Executed by Memmy: wait for the task to appear in the project (usually a second or two), and enter it.
        if (decision.agent === "memmy" && openTaskRef.current) {
          const conversationId = await waitForMemmyTask(collab, decided.id);
          if (conversationId) {
            openTaskRef.current?.(conversationId);
            return;
          }
        }
        // Executed by an external agent: open the project board and expand this assist on the right.
        openAssist({ projectId: request.projectId, threadId: request.threadId }, false);
      }}
      onClose={() => setDialogRequest(null)}
    />
  );
}

/**
 * When Memmy executes, wait for it to create that task in the project; wait at most 15 seconds and then fall back to
 * the board.
 */
async function waitForMemmyTask(collab: CollabClient, requestId: string): Promise<string | null> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const execution = (await collab.assistExecutions()).find((item) => item.requestId === requestId);
      if (execution?.conversationId) return execution.conversationId;
      if (execution?.status === "failed") return null;
    } catch {
      // The local interface is briefly unavailable: try again next time.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}
