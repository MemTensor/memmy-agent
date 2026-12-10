/**
 * Host of the guide: mounted at the app root, it advances the guide and calls the cloud collaboration APIs.
 *
 * The overlay and cards live in {@link CollabDemoGuideOverlay}; four things happen here:
 * 1. poll the assist APIs according to the current sub-state — the step-two result, the step-three request
 *    and its outcome — instead of letting a timer guess the step;
 * 2. switch pages when needed (return to that task before asking the member for help, go back to project
 *    settings on the board afterwards), while the board tour never switches pages;
 * 3. tell the cloud to end the demo when it stops, sending best-effort when the board is left or the window closes;
 * 4. after the completion dialog closes, put the user back on this project's assist board with both records in view.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CollabClient } from "../../api/collab-client.js";
import { requestAssistFocus } from "../../app/collab-assist-focus.js";
import {
  cancelDemoAskRequest,
  demoAskStatusIsOpen,
  openDemoAskTask,
  startDemoGuideAsk
} from "../../app/collab-demo-ask.js";
import { requestDemoGuideInvite } from "../../app/collab-demo-guide-invite.js";
import {
  demoGuideBackTarget,
  demoGuideLivesOnTaskPage,
  demoGuideStepNumberOf,
  dispatchDemoGuide,
  endDemoGuide,
  getDemoGuideState,
  isDemoGuideActive,
  subscribeDemoGuide
} from "../../app/collab-demo-guide-store.js";
import { loadCollabProjects } from "../../app/collab-projects-store.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { CollabDemoGuideOverlay } from "./collab-demo-guide-overlay.js";
import styles from "./collab-demo-guide.module.css";

/** Polling interval while waiting for the step-two result and the step-three request or outcome: fast enough without
 * hammering the local API. */
export const DEMO_GUIDE_POLL_MS = 1_500;

/** How long to wait for the demo member's request: a timeout counts as this step not finishing and keeps nobody
 * stuck inside the overlay. */
const HELP_REQUEST_TIMEOUT_MS = 30_000;

/**
 * How long to wait for a result after the step-two request is created; past this the guide stops waiting.
 *
 * The cloud replay usually finishes in a dozen seconds and the local side delivers every 5 seconds, so together
 * they stay well under this limit.
 */
export const ASK_FINISH_TIMEOUT_MS = 60_000;


export function CollabDemoGuideHost(props: {
  collab: CollabClient | null;
  /** Current route: only moving between the board and the conversation page does not count as leaving. */
  route: string;
  /** Opens the board of a local project. */
  openBoard: (localProjectId: string) => void;
  /** Returns to the conversation page of the current task, since messages continue there after linking tasks. */
  openTaskPage: () => void;
  /** Local project whose board is open, empty elsewhere: switching to another project counts as leaving. */
  boardProjectId: string | null;
  /** One-off notice such as the demo has ended: the guide spans pages, so it shows notices itself. */
  onNotice: (message: string) => void;
}) {
  const { t } = useTranslation();
  const state = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  /** The parent passes a new function on every render, so it goes into a ref and polling does not restart. */
  const openBoardRef = useRef(props.openBoard);
  openBoardRef.current = props.openBoard;
  const openTaskPageRef = useRef(props.openTaskPage);
  openTaskPageRef.current = props.openTaskPage;
  const noticeRef = useRef(props.onNotice);
  noticeRef.current = props.onNotice;
  const collabRef = useRef(props.collab);
  collabRef.current = props.collab;
  /** Id of the step-three request: it identifies the task to open after allowing, and the detail to expand on the
  * board once it finishes. */
  const helpThreadRef = useRef<string | null>(null);
  const helpSinceRef = useRef<number | null>(null);
  /** When this request was first seen: once the limit passes without a result the guide stops waiting. */
  const askRequestSinceRef = useRef<{ id: string; at: number } | null>(null);
  /** Whether the demo carries a cloud project: when that goes from true to false, through completion, exiting,
  * leaving or a heartbeat timeout, the board data is reloaded at once. */
  const demoOwnedProjectRef = useRef(false);
  /** Whether the cloud-ended demo was already reported, so a repaint does not report it again. */
  const cloudEndedNoticedRef = useRef(false);
  /** A one-line notice from the guide, such as the demo has ended: the overlay can be on any page, so the notice
  * does not depend on the board. */
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (notice === null) return undefined;
    const timer = setTimeout(() => setNotice(null), 2_400);
    return () => clearTimeout(timer);
  }, [notice]);

  // Leaving the board and the conversation page during the demo (settings, home and so on) or switching to another
  // project on the board ends it as leaving, and the demo member leaves with it.
  // This is judged only after the demo project's board has really opened: right after creation the local project
  // is not bound yet and the page still sits on an old board or elsewhere,
  // and that short stretch is not leaving, or a demo started from another project's board would end within a second.
  const demoBoardSeenRef = useRef(false);
  useEffect(() => {
    if (state.status !== "active") {
      demoBoardSeenRef.current = false;
      return;
    }
    if (!demoBoardSeenRef.current) {
      if (props.route === "/collab" && state.localProjectId && props.boardProjectId === state.localProjectId) {
        demoBoardSeenRef.current = true;
      }
      return;
    }
    if (props.route !== "/collab" && props.route !== "/main") {
      void endDemoGuide("left");
      return;
    }
    if (props.route === "/collab" && props.boardProjectId && props.boardProjectId !== state.localProjectId) {
      void endDemoGuide("left");
    }
  }, [props.route, props.boardProjectId, state.status, state.localProjectId]);

  // Closing the window or quitting Memmy sends one best-effort ending; a failure relies on the cloud heartbeat
  // timeout.
  useEffect(() => {
    if (state.status !== "active") return undefined;
    const leave = () => {
      void endDemoGuide("left");
    };
    window.addEventListener("beforeunload", leave);
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("beforeunload", leave);
      window.removeEventListener("pagehide", leave);
    };
  }, [state.status]);

  // Step two sends inside that task: the one left by step one, or a demo project draft opened when step one was
  // skipped.
  // Each phase navigates once, so stepping away briefly and coming back does not drag the user back again.
  const navigatedPhaseRef = useRef<string | null>(null);
  useEffect(() => {
    if (state.status !== "active") {
      navigatedPhaseRef.current = null;
      return;
    }
    // The step-two input box, request card and result all live in that task, so switching the route is not enough:
    // the task has to be really opened.
    // Switching tasks takes back the sentence already typed, so it is filled in again after opening.
    if (state.phase === "ask-compose" && navigatedPhaseRef.current !== "ask-compose") {
      navigatedPhaseRef.current = "ask-compose";
      void openDemoAskTask({ taskChatId: state.taskChatId, localProjectId: state.localProjectId })
        .then((opened) => {
          if (opened) dispatchDemoGuide({ type: "refill" });
        });
    }
  }, [state.status, state.phase, state.taskChatId, state.localProjectId]);

  // Leaving step two, asking the member for help, returns to the board: the step-three request is accepted there.
  // Only the moment the wait-for-request screen appears is considered, so stepping away is not undone.
  const openedBoardForWaitRef = useRef<string | null>(null);
  useEffect(() => {
    if (state.status !== "active" || state.phase !== "help-waiting") {
      openedBoardForWaitRef.current = null;
      return;
    }
    if (!state.localProjectId) return;
    if (openedBoardForWaitRef.current === state.localProjectId) return;
    openedBoardForWaitRef.current = state.localProjectId;
    if (props.route === "/collab") return;
    openBoardRef.current(state.localProjectId);
  }, [state.phase, state.status, state.localProjectId, props.route]);

  // Waiting for the step-two result or the step-three request: read at a fixed interval and advance on a hit.
  useEffect(() => {
    if (state.status !== "active" || !props.collab) return undefined;
    const phase = state.phase;
    if (phase !== "ask-waiting" && phase !== "help-waiting" && phase !== "help-dialog" && phase !== "help-running") return undefined;
    if (!state.projectId) return undefined;
    const client = props.collab;
    const projectId = state.projectId;
    const memberUserId = state.memberUserId;
    /** The request step two sent this time: only it counts, instead of guessing the latest investigation. */
    const askRequestId = state.askRequestId;
    const askThreadId = state.askThreadId;
    let cancelled = false;

    /** Step two: how far the request the guide itself sent has got. */
    const readAskOutcome = async (requestId: string, threadId: string) => {
      const detail = await client.assistThread(projectId, threadId);
      const latest = detail.thread.requests.find((item) => item.id === requestId);
      if (!latest) {
        // The request is gone, through the demo ending or cloud cleanup: this step has no result to wait for.
        dispatchDemoGuide({ type: "fail", reason: t("collab.demo.failed.request") });
        return;
      }
      const seen = askRequestSinceRef.current;
      // This request is read for the first time, so record the time and start the limit from there.
      const first = seen?.id !== latest.id;
      const since = first ? Date.now() : seen!.at;
      askRequestSinceRef.current = { id: latest.id, at: since };
      if (latest.status === "done") {
        // Being written does not make the step succeed: the local side delivers the result to that task every 5 seconds,
        // and `deliveredAt` only has a value after delivery,
        // which is also when the Agent turn in that task starts replying. Delivery is the evidence that the result
        // really arrived.
        if (latest.deliveredAt) dispatchDemoGuide({ type: "assist-delivered" });
      } else if (!demoAskStatusIsOpen(latest.status)) {
        // Finished without a result: cancelled, stopped, rejected, failed and expired all mean it did not succeed.
        const stopped = latest.status === "stopped" || latest.status === "cancelled";
        dispatchDemoGuide({
          type: "fail",
          reason: t(stopped ? "collab.demo.failed.stopped" : "collab.demo.failed.request")
        });
        return;
      }
      // The replay usually finishes in a dozen seconds; without a result the guide stops waiting, and a turn
      // that already delivered is not treated as timed out.
      if (!latest.deliveredAt && Date.now() - since > ASK_FINISH_TIMEOUT_MS) {
        dispatchDemoGuide({ type: "fail", reason: t("collab.demo.failed.timeout") });
      }
    };

    /** Step three: the request the demo member sent, and its outcome. */
    const readHelp = async () => {
      const listing = await client.assistThreads(projectId);
      const thread = listing.threads.find((item) => item.executor.mine && item.requester.userId === memberUserId);
      if (!thread) return;
      helpThreadRef.current = thread.threadId;
      const latest = thread.requests[0];
      if (!latest) return;
      if (phase === "help-dialog") {
        if (latest.status === "running" || latest.status === "confirm") {
          dispatchDemoGuide({ type: "help-decided", allow: true });
          // After allowing, the guide enters that Memmy task, opened by the assist host, which knows its id:
          // the user is no longer kept on the assist board here.
          if (isDemoGuideActive()) return;
          // An external Agent runs it without a Memmy task, so go back to the board and expand this assist.
          requestAssistFocus({ projectId, threadId: thread.threadId });
          if (state.localProjectId) openBoardRef.current(state.localProjectId);
          return;
        }
        if (latest.status === "rejected" || latest.status === "expired" || latest.status === "cancelled") {
          dispatchDemoGuide({ type: "help-decided", allow: false });
        }
        return;
      }
      if (phase === "help-running") {
        if (latest.status === "done") {
          dispatchDemoGuide({ type: "help-finished" });
          return;
        }
        if (latest.status === "failed" || latest.status === "stopped") {
          dispatchDemoGuide({ type: "fail", reason: latest.failure || t("collab.demo.failed.help") });
        }
      }
    };

    /** Step three: wait for the demo member to send that request. */
    const readHelpRequest = async () => {
      const inbox = await client.assistInbox();
      const found = inbox.requests.some((item) => item.requester.userId === memberUserId);
      if (found) {
        helpSinceRef.current = null;
        dispatchDemoGuide({ type: "help-request-seen" });
        return;
      }
      // Thirty seconds without a request means this step failed, so a retry and a skip are offered to keep nobody stuck.
      const started = helpSinceRef.current ?? Date.now();
      helpSinceRef.current = started;
      if (Date.now() - started > HELP_REQUEST_TIMEOUT_MS) {
        dispatchDemoGuide({ type: "fail", reason: t("collab.demo.failed.noRequest", { name: state.memberName }) });
      }
    };

    const run = async () => {
      try {
        if (phase === "ask-waiting") {
          // Without a recorded request id nothing is guessed: the guide creates the request itself, so no id means it has
          // not been sent.
          if (askRequestId && askThreadId) await readAskOutcome(askRequestId, askThreadId);
        } else if (phase === "help-waiting") await readHelpRequest();
        else await readHelp();
      } catch {
        // The local API is briefly unavailable; the next round reads again.
      }
    };

    void run();
    const timer = setInterval(() => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void run();
    }, DEMO_GUIDE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state.status, state.phase, state.projectId, state.memberUserId, state.localProjectId, state.memberName, state.askRequestId, state.askThreadId, props.collab, t]);

  /**
   * The demo carried a cloud project and then ended, through completion, exiting, leaving or a heartbeat timeout:
   * reload the project list at once,
   * so the member count and task list need not wait for the next poll and the stale member count does not linger
   * under the overlay.
   */
  useEffect(() => {
    const owning = (state.status === "active" || state.status === "complete") && Boolean(state.projectId);
    const ended = demoOwnedProjectRef.current && !owning;
    demoOwnedProjectRef.current = owning;
    if (!ended) return;
    const client = collabRef.current;
    if (client) void loadCollabProjects(client);
  }, [state.status, state.projectId]);

  // A heartbeat or request says the demo ended, because the cloud returned `demo: null`: wind down and tell the
  // user the demo has ended.
  useEffect(() => {
    if (!state.cloudEnded || cloudEndedNoticedRef.current) return;
    cloudEndedNoticedRef.current = true;
    setNotice(t("collab.demo.ended"));
    noticeRef.current(t("collab.demo.ended"));
  }, [state.cloudEnded, t]);

  // A step change restarts the clock: step three counts from turning receiving on.
  // A retry, which clears the error, also restarts it, otherwise the same message would show right after a retry.
  useEffect(() => {
    helpSinceRef.current = null;
  }, [state.phase, state.error]);

  // A screen change or another step-two send makes the previous request's appearance time irrelevant.
  // It is not cleared with the error: after a wait-too-long report every tick still reads the same request, and
  // clearing it would start the wait over.
  useEffect(() => {
    askRequestSinceRef.current = null;
  }, [state.phase, state.askAttempt]);

  // The second line pre-fills exactly what the user sees: the ask-<member>-to-do part comes from the cloud script
  // and is not duplicated here.
  const askPrefill = () => t("collab.demo.prefill.ask", { name: state.memberName, ask: state.copy.askSentence });

  /** The line to fill into the input box again after going back: each target screen supplies its own and other
  * screens supply none. */
  const backPrefill = () => {
    const target = demoGuideBackTarget(state);
    if (target === "compose") return t("collab.demo.prefill.task", { name: state.memberName, next: state.copy.taskNext });
    if (target === "ask-compose") return askPrefill();
    return undefined;
  };

  /**
   * Cancels the request step two already sent.
   *
   * @param tellWhenFailed Whether to speak up when the cancellation fails: going back has to tell the user it may
   *   already have been sent, while skipping this step needs no further warning.
   */
  const recallAskRequest = async (tellWhenFailed: boolean) => {
    const client = props.collab;
    const projectId = state.projectId;
    const memberUserId = state.memberUserId;
    if (!client || !projectId || !memberUserId) return;
    const cancelled = await cancelDemoAskRequest(client, projectId, memberUserId);
    // Say so when the cancellation fails, because it already ran or the local API is unreachable; never pretend it
    // was withdrawn.
    if (!cancelled && tellWhenFailed) setNotice(t("collab.demo.recallFailed"));
  };

  /**
   * Re-sends the step-two request after a failure, taking the same path as the first send, as `collab-demo-ask` has.
   *
   * A resend after a cancel counts as already sent and the replay costs nothing, so another send is fine; the task
   * stays the recorded one,
   * the result goes back to the same task, exactly as with the first send.
   */
  const retryAsk = async () => {
    const client = props.collab;
    if (!client) return;
    await startDemoGuideAsk({
      client,
      sentence: askPrefill(),
      failureReason: t("collab.demo.failed.request")
    });
  };

  /**
   * Going back undoes what this step already did and restores the page and dialog to what that screen expects.
   *
   * The screen changes before anything is undone, since undoing is asynchronous and no stopping message should
   * flash first.
   * The Agent turn is stopped afterwards, on the home page, so when it ends it matches no screen and cannot read as
   * done or as failed.
   */
  const onBack = () => {
    const phase = state.phase;
    const target = demoGuideBackTarget(state);
    dispatchDemoGuide({ type: "back", prefill: backPrefill() });
    // Put the user back on the page that screen belongs to first: a task screen left on the board, or a board
    // screen left on the task page,
    // leaves the overlay blank because its anchors are missing, which looks like the guide vanished.
    if (target) {
      if (demoGuideLivesOnTaskPage(target)) {
        if (props.route !== "/main") openTaskPageRef.current();
      } else if (props.route !== "/collab" && state.localProjectId) {
        openBoardRef.current(state.localProjectId);
      }
    }
    // The step-two request exists, so cancel it; otherwise the cloud writes the result back anyway and a resend adds
    // another copy.
    if (phase === "ask-waiting") {
      void recallAskRequest(true);
      return;
    }
    // Receive-assist is not undone here: it is on by default and step three turns it on again when waiting,
    // so turning it off on the way back would break the user's own setting.
  };

  return (
    <>
    <CollabDemoGuideOverlay
      state={state}
      onSkipJoinEntry={() => dispatchDemoGuide({ type: "skip-join-entry" })}
      onBack={onBack}
      onNext={() => {
        dispatchDemoGuide(state.phase === "joined"
          // The primary button on the joined screen continues, using the same event that used to start the demo, and
          // enters the board tour.
          ? { type: "joined-confirmed" }
          : {
            type: "next",
            // Step one done leads straight to asking the member for help, filling that line on entering the step;
            // the tour and pre-project screens pre-fill nothing.
            prefill: state.phase === "reply-done" ? askPrefill() : undefined
          });
      }}
      onSkip={() => {
        const phase = state.phase;
        dispatchDemoGuide(phase === "tour-associate-pick"
          // The linked-session stop is not a step but a tour stop: skipping moves on without ending the whole run.
          ? { type: "pass" }
          : {
            type: "skip",
            // Skipping step one goes straight to asking the member for help and fills that line; the tour and the later
            // steps pre-fill nothing.
            prefill: demoGuideStepNumberOf(phase) === 1 ? askPrefill() : undefined
          });
        // The step-two request may already run in the cloud, so cancel it too, or its result would return to the task
        // by itself.
        // A failed cancellation must not block the user, who has already skipped.
        if (phase === "ask-compose" || phase === "ask-waiting") void recallAskRequest(false);
      }}
      onGrant={() => dispatchDemoGuide({ type: "grant-access" })}
      onExit={() => void endDemoGuide("exited")}
      onRetry={() => {
        // After a step-two failure the request is sent again through the same path as the first send, and the replay
        // costs nothing.
        if (state.phase === "ask-compose" || state.phase === "ask-waiting") {
          void retryAsk();
          return;
        }
        dispatchDemoGuide({ type: "retry" });
      }}
      onCloseComplete={() => {
        // The completion dialog closes and the user returns to this project's board.
        // The assist detail is not expanded again: once the demo ends the demo member's sessions and assist records are
        // deleted,
        // and expanding something just deleted would only show an empty view.
        const localProjectId = state.localProjectId;
        dispatchDemoGuide({ type: "close-complete" });
        if (!localProjectId) return;
        openBoardRef.current(localProjectId);
      }}
      onInvite={() => {
        requestDemoGuideInvite();
        if (state.localProjectId) openBoardRef.current(state.localProjectId);
        dispatchDemoGuide({ type: "close-complete" });
      }}
    />
    {notice ? <div className={styles.notice} role="status">{notice}</div> : null}
    </>
  );
}

/** Whether the demo currently sits on this project; the board uses it to hold back authorization prompts. */
export function useDemoGuideActiveFor(localProjectId: string | null): boolean {
  const state = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  if (!localProjectId || state.status !== "active") return false;
  return state.localProjectId === localProjectId;
}

/** Whether any demo is running globally; other launch cards and notices stay away while it is. */
export function useDemoGuideActive(): boolean {
  const state = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  return state.status === "active";
}

export { isDemoGuideActive };
