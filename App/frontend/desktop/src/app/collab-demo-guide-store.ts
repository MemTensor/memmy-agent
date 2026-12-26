/**
 * In-memory state of the collaboration project onboarding guide, the demo member's walkthrough.
 *
 * It starts only right after a demo project is created and never persists progress: reopening Memmy leaves
 * an ordinary project.
 * The only thing persisted is the this-machine-already-exited marker: exiting, skipping, finishing and aborting
 * all count as exiting, after which new projects no longer start the guide automatically.
 * Everything about the guide defers to the cloud: it starts only when the project view reports `demo.active`,
 * and it winds down as soon as a heartbeat or request says the demo has ended.
 * Two cloud duties live here too: a heartbeat every 30 seconds during the demo, sent immediately on a step
 * change, and asking the cloud to remove the demo member from the project when the demo ends.
 */
import type { CollabClient } from "../api/collab-client.js";
import { markCollabProjectAssistReceiving } from "./collab-projects-store.js";

/** Every sub-state of the guide.
 *
 * Three stretches: the six new-project dialog screens before the project exists, then the board tour
 * (`tour-*`, introduction only, with nothing to operate),
 * and finally the hands-on part, three steps each with several sub-states.
 * This is the only complete flow: people who already used collaboration projects but missed the assist no
 * longer get a guide of their own.
 * {@link demoGuideStepNumberOf} supplies the 1 / 3 shown during the hands-on part; the other stretches have
 * no progress to report.
 */
export type DemoGuidePhase =
  // The stretch before the project exists: the dialog just opened and the six screens run on it, with no
  // cloud project yet.
  | DemoGuideBeforeProjectPhase
  // The demo just started: the board overlay frames the member badge and continuing enters the board tour.
  | "joined"
  // The five tour steps: the task list, requesting assist, linking tasks in the toolbar, the linked-session
  // window, and creating a task from the toolbar.
  // It stays on one board the whole time, only highlights things, clicks nothing, and offers just next and skip.
  | DemoGuideTourPhase
  | "task-row"
  | "reader"
  | "compose"
  | "reply-waiting"
  | "reply-done"
  | "ask-compose"
  | "ask-waiting"
  | "ask-done"
  // Receive-assist requests is on by default and gets no screen of its own: after step two the guide waits
  // directly for the demo member's request.
  | "help-waiting"
  | "help-dialog"
  | "help-running"
  | "help-done"
  | "help-rejected"
  | "complete";

/**
 * The six pre-project screens in order: entrance, project name, folder, collaboration switch, the join-project
 * entry at the bottom left, and finally create project.
 *
 * No cloud project exists yet in this stretch: no heartbeat and no members, while the UI only moves the
 * highlighted area from screen to screen inside the dialog.
 */
export const DEMO_GUIDE_BEFORE_PROJECT_PHASES = [
  /** The demo member's entrance: the overlay lights the whole dialog and draws no outline. */
  "intro",
  /** Project name: a pre-filled field, and the name members see matches this one. */
  "name",
  /** Folder: the local directory the Agent works in. */
  "folder",
  /** Collaboration switch: the difference between on and off. */
  "collab",
  /** The join-project entry at the bottom left: join an existing project here instead of creating one. */
  "join-entry",
  /** The create-project button: the user advances by clicking this real button, since there is no next. */
  "create-project"
] as const;

export type DemoGuideBeforeProjectPhase = (typeof DEMO_GUIDE_BEFORE_PROJECT_PHASES)[number];

/** Whether this phase belongs to the stretch before the project exists, the six screens on the dialog. */
export function demoGuideIsBeforeProjectPhase(phase: DemoGuidePhase): phase is DemoGuideBeforeProjectPhase {
  return (DEMO_GUIDE_BEFORE_PROJECT_PHASES as readonly string[]).includes(phase);
}

/**
 * The next screen within the pre-project stretch; the last one (`create-project`) has no next and returns null.
 * Whether the join-project entry is skipped is up to the UI, which sends `skip-join-entry` when the anchor is
 * absent; nothing is decided here.
 */
export function demoGuideNextBeforeProjectPhase(phase: DemoGuideBeforeProjectPhase): DemoGuideBeforeProjectPhase | null {
  const index = (DEMO_GUIDE_BEFORE_PROJECT_PHASES as readonly string[]).indexOf(phase);
  return DEMO_GUIDE_BEFORE_PROJECT_PHASES[index + 1] ?? null;
}

/**
 * The tour sub-states, in the order they are told.
 *
 * This stretch is introduction only: it highlights regions, the mask blocks all interaction and nothing on the
 * page changes.
 */
export const DEMO_GUIDE_TOUR_PHASES = [
  /** Task list: your tasks and the members' tasks all live here. */
  "tour-board",
  /** The assist tab: records the work you and the members ask each other to do. */
  "tour-tabs",
  /** Linking tasks on the right of the toolbar: brings in work done in other Agents. */
  "tour-associate",
  /**
   * The linked-session window opened by linking tasks: it really scans the session history on this computer and
   * only shows what can be linked.
   *
   * A scan takes a few seconds, so the card offers no next until a result arrives and the user does not think
   * the click did nothing.
   */
  "tour-associate-pick",
  /** The plus next to the current project in the sidebar: create a task. */
  "tour-new-task"
] as const;

export type DemoGuideTourPhase = (typeof DEMO_GUIDE_TOUR_PHASES)[number];

/** Whether this phase belongs to the board tour, introduction only, or to the hands-on part. */
export function demoGuideIsTourPhase(phase: DemoGuidePhase): phase is DemoGuideTourPhase {
  return (DEMO_GUIDE_TOUR_PHASES as readonly string[]).includes(phase);
}

/** Position within the tour, counting from 0; -1 when not in the tour section. */
export function demoGuideTourIndex(phase: DemoGuidePhase): number {
  return (DEMO_GUIDE_TOUR_PHASES as readonly string[]).indexOf(phase);
}

/** The last tour step: its bubble's primary button starts collaboration, and clicking it enters step one. */
export function demoGuideStartsExperience(phase: DemoGuidePhase): boolean {
  return phase === DEMO_GUIDE_TOUR_PHASES[DEMO_GUIDE_TOUR_PHASES.length - 1];
}

/** The next tour step; the first hands-on step follows the last one, and null when not in the tour. */
export function demoGuideNextTourPhase(phase: DemoGuidePhase): DemoGuidePhase | null {
  const index = demoGuideTourIndex(phase);
  if (index < 0) return null;
  return DEMO_GUIDE_TOUR_PHASES[index + 1] ?? "task-row";
}

/**
 * Which screen the back action of each screen returns to.
 *
 * Back goes screen by screen rather than step by step: back and next on the card correspond one to one, so
 * going back lands on the screen just left,
 * never straight from waiting for the demo member's reply back to step one done.
 *
 * Screens missing from this table have no back: the first screen (`intro`), the notice shown once the project
 * exists (`joined`),
 * the first tour screen (`tour-board`), and every screen where the work is done — the reply to step one, the
 * step-two result,
 * and step three running or finished on this machine. All that can be done there is wait or skip,
 * and a back button would suggest the past can be undone.
 */
const DEMO_GUIDE_BACK_TARGET: Partial<Record<DemoGuidePhase, DemoGuidePhase>> = {
  name: "intro",
  folder: "name",
  collab: "folder",
  "join-entry": "collab",
  "create-project": "join-entry",
  "tour-tabs": "tour-board",
  "tour-associate": "tour-tabs",
  "tour-associate-pick": "tour-associate",
  "tour-new-task": "tour-associate-pick",
  "task-row": "tour-new-task",
  reader: "task-row",
  compose: "reader",
  "reply-waiting": "compose",
  "ask-compose": "reply-done",
  "ask-waiting": "ask-compose",
  // Going back from step three (the demo member asking this computer for help) lands on the step-two done
  // screen:
  // receive-assist is on by default there, so going back does not ask the user to turn it on again.
  "help-waiting": "ask-done",
  "help-dialog": "ask-done"
};

/**
 * Which screen the back action of this screen returns to; null when there is none, and the button is then
 * absent.
 *
 * When the previous screen claims the step is done but it was actually skipped, keep going back to the real
 * entry of that step:
 * someone who skipped step one sits on the step-two input screen, and going back should show that task, not
 * a step-one-done card,
 * because they never did it.
 */
export function demoGuideBackTarget(state: Pick<DemoGuideState, "phase" | "skipped">): DemoGuidePhase | null {
  // The first screen of step three normally goes back to step two done; but someone who skipped step two never
  // did it,
  // so going back should show the input box that asks the demo member for help.
  if (state.phase === "help-waiting" && state.skipped.ask) return "ask-compose";
  if (state.phase === "ask-compose" && state.skipped.task) return "task-row";
  return DEMO_GUIDE_BACK_TARGET[state.phase] ?? null;
}

/**
 * Which screens play out inside that task, on the conversation page; the rest are on the project board.
 *
 * Input and results of steps one and two live in the task: coming from the board first brings the page back,
 * and going back works the same way, since a highlight whose anchors — the input box and the conversation —
 * are not on the page can light nothing.
 */
const DEMO_GUIDE_TASK_PAGE_PHASES: DemoGuidePhase[] = [
  "compose",
  "reply-waiting",
  "reply-done",
  "ask-compose",
  "ask-waiting",
  "ask-done",
  // Step three runs and reports inside that Memmy task; if the user stays on the board the highlight falls
  // back to the assist bar, the layout fallback.
  "help-running",
  "help-done"
];

/** Whether this phase plays out inside that task or on the project board. */
export function demoGuideLivesOnTaskPage(phase: DemoGuidePhase): boolean {
  return DEMO_GUIDE_TASK_PAGE_PHASES.includes(phase);
}

/**
 * Every sub-state of the guide in order.
 *
 * It only compares whether this change moves forward or back; the UI uses it to notice a back click and then
 * stop the running turn right away, instead of letting it finish and taking it as a completed step.
 */
const DEMO_GUIDE_PHASE_ORDER: DemoGuidePhase[] = [
  ...DEMO_GUIDE_BEFORE_PROJECT_PHASES,
  "joined",
  ...DEMO_GUIDE_TOUR_PHASES,
  "task-row",
  "reader",
  "compose",
  "reply-waiting",
  "reply-done",
  "ask-compose",
  "ask-waiting",
  "ask-done",
  "help-waiting",
  "help-dialog",
  "help-running",
  "help-done",
  "help-rejected",
  "complete"
];

/** Position of this phase in the guide order; -1 when it is not listed. */
export function demoGuidePhaseOrder(phase: DemoGuidePhase): number {
  return DEMO_GUIDE_PHASE_ORDER.indexOf(phase);
}

/**
 * Whether this change goes back, as when the user clicks back.
 *
 * Only `back` lowers the position: `next`, `skip` and every external event move forward.
 */
export function demoGuideWentBack(previous: DemoGuidePhase, next: DemoGuidePhase): boolean {
  return demoGuidePhaseOrder(next) < demoGuidePhaseOrder(previous);
}

/**
 * Whether this screen can report that a step did not finish.
 *
 * An error only applies to screens really waiting for a result. A late error after going back, reported by a
 * stopped turn
 * or returned by a cancelled request, must not land on the new screen, or the user would see a failure
 * notice right after going back.
 */
export function demoGuideAcceptsFailure(phase: DemoGuidePhase): boolean {
  // `ask-compose` counts too: the guide sends the step-two request itself and a send failure has to be reported
  // right away, without waiting for the Agent turn.
  return phase === "reply-waiting"
    || phase === "ask-compose"
    || phase === "ask-waiting"
    || phase === "help-waiting"
    || phase === "help-running";
}

/** Guide status as seen from outside: running, showing the completion dialog, ended. */
export type DemoGuideStatus = "active" | "complete" | "ended";

/**
 * State of the linked-session stop: authorization, scan, result.
 *
 * Linking sessions is the only place in the guide that needs the use-collaboration-projects-in-other-Agents
 * grant: without it the dialog only explains,
 * the card's authorize-and-look button grants in place, the scan of local history follows, and next appears
 * only once the scan returns a result.
 */
export type DemoGuideScanStatus =
  /** This stop has not started yet. */
  | "idle"
  /** Not authorized: the dialog shows the explanation and the card's primary button offers to authorize and look. */
  | "locked"
  /** Installing the local Agent's collaboration components. */
  | "granting"
  /** Authorization is complete and the local sessions are being read. */
  | "scanning"
  /** The scan finished: `count` is the number of linkable sessions, and 0 still lets the user through. */
  | "done";

export type DemoGuideScan = { status: DemoGuideScanStatus; count: number };

export interface DemoGuideState {
  status: DemoGuideStatus;
  phase: DemoGuidePhase;
  /** Cloud project id. */
  projectId: string | null;
  /** Local project id: the board and the invite dialog both look the project up by it. */
  localProjectId: string | null;
  /** Demo members, all taken from the cloud's `demo` field; no account or nickname is hard-coded. */
  memberUserId: string | null;
  memberName: string;
  /** The script lines that appear in the UI, kept in line with what the cloud sends. */
  copy: DemoGuideCopy;
  /** Reason a step failed, already localized; the card uses it to report that the step did not finish. */
  error: string | null;
  /** The steps the user actually went through: the completion dialog lists only these. */
  done: { task: boolean; ask: boolean; help: boolean };
  /** Which of the three steps were skipped, used to tell whether all of them were. */
  skipped: { task: boolean; ask: boolean; help: boolean };
  /** Session id of the task from step one: the step-two request hangs off it and its result returns there. */
  taskChatId: string | null;
  /**
   * Whether the request step two sent this time has been created.
   *
   * The guide creates the request directly, without the Agent or the CLI, and having it created counts as sent.
   */
  askSeen: boolean;
  /**
   * The task the step-two request was sent from.
   *
   * Once the request finishes in the cloud its result has to reach this task (`sourceTask`) to go anywhere,
   * and a retry creating a new request relies on it too.
   */
  askSourceTask: string | null;
  /**
   * Which attempt step two is on: every send, retries included, adds one.
   *
   * After a cancel and resend or a retry after an error, the investigations left in the cloud do not count as
   * this attempt's result, and polling restarts its clock from it.
   */
  askAttempt: number;
  /** Id of the request step two sent this time: only its result counts. */
  askRequestId: string | null;
  /** The investigation this request belongs to: polling opens it directly instead of guessing the latest one. */
  askThreadId: string | null;
  /** Whether a result for the step-two request has already come back into the conversation. */
  askDelivered: boolean;
  /** Scan progress of the linked-session stop: next stays unavailable until the scan returns a result. */
  scan: DemoGuideScan;
  /** The line pre-filled into the input box; each `nonce` change fills it once, so reading again does not refill. */
  prefill: { text: string; nonce: number } | null;
  /** Why the guide ended, as recorded by the cloud. */
  endReason: DemoGuideEndReason | null;
  /** The demo was ended by the cloud, whose heartbeat returned `demo: null`; the UI reports the end once. */
  cloudEnded: boolean;
}

export type DemoGuideEndReason = "finished" | "exited" | "skipped" | "left";

/**
 * The script lines that appear in the UI, sent by the cloud along with `demo`.
 *
 * Only the cloud knows what the three steps really do. The client kept its own copy, so a script change in
 * the cloud went unnoticed here and one screen could show
 * content from two different scripts at once.
 */
export interface DemoGuideCopy {
  /** Title of the demo member's task. */
  taskTitle: string;
  /** The piece of work that step one continues. */
  taskNext: string;
  /** What step two asks the demo member to do, completing the ask-<member> sentence. */
  askSentence: string;
  /** What step three asks the Agent on your computer to do, completing the ask-your-Agent sentence. */
  helpSentence: string;
}

/**
 * Fallback while the cloud sends no `copy`, matching the cloud's default script.
 *
 * An old cloud only sends the member and the step, so the UI uses these lines: they may lag behind the script
 * but beat a blank or an error.
 */
export const DEMO_GUIDE_COPY_FALLBACK: DemoGuideCopy = {
  taskTitle: "下周五的团队分享会",
  taskNext: "写一段分享会的通知",
  askSentence: "查一下上次分享会一共来了多少人",
  helpSentence: "确认这台电脑的系统版本"
};

export interface DemoGuideStart {
  projectId: string;
  localProjectId: string | null;
  memberUserId: string;
  memberName: string;
  /** Script copy sent by the cloud; {@link DEMO_GUIDE_COPY_FALLBACK} when an old cloud omits it. */
  copy?: DemoGuideCopy | null;
  client: CollabClient;
}

export type DemoGuideEvent =
  | { type: "start"; input: Omit<DemoGuideStart, "client"> }
  /** Entered from the launch card or the sidebar: the six screens run on the dialog first, with no cloud project. */
  | { type: "start-before-project" }
  /** The "{name} joined the project" screen was confirmed, so step one starts. */
  | { type: "joined-confirmed" }
  /** The UI emits this when the join-project screen has no button to highlight (API Key mode): skip to create. */
  | { type: "skip-join-entry" }
  | { type: "task-opened" }
  | { type: "task-continued"; prefill?: string }
  /**
   * Step one was sent: record that task.
   *
   * Step-two requests and results hang off it (`sourceTask`), and only the step-one input box sends this.
   */
  | { type: "composer-sent"; sourceTask?: string | null }
  | { type: "agent-settled" }
  | { type: "assist-delivered" }
  /**
   * The result reached that task and the Agent turn is idle: wrap step two up as a fallback.
   *
   * `agent-settled` arrives only when a turn goes from running back to idle; if that turn ended before
   * delivery and no new turn started afterwards, the UI sends this a few seconds after delivery, so the card
   * does not stay on sent forever.
   */
  | { type: "assist-settled" }
  /** The step-two request now has a task: the one from step one, or the one the guide just created for it. */
  | { type: "ask-task"; chatId: string }
  /**
   * The step-two request has been created: record which one it is.
   *
   * Only this request's result counts afterwards; earlier cancelled, failed or finished ones do not count now.
   */
  | { type: "ask-sent"; requestId: string; threadId: string; sourceTask?: string | null }
  /**
   * Fills that line into the input box again.
   *
   * Entering step two opens that task first, and switching tasks takes back the sentence already typed, so
   * filling it again after opening lets the user click send in that task's input box.
   */
  | { type: "refill" }
  | { type: "next"; prefill?: string }
  /**
   * Goes back to the previous screen.
   *
   * Symmetric to `next`, it returns to the screen just left rather than to the previous step. The UI passes
   * in the line to send again, pre-filled per step, and other screens pass none.
   */
  | { type: "back"; prefill?: string }
  | { type: "skip"; prefill?: string }
  /** The linked-session window finished scanning: `count` is the number of linkable sessions. */
  | { type: "scan-settled"; count: number }
  /** Not authorized yet at this stop: the dialog falls back to the explanation and next becomes authorize and look. */
  | { type: "scan-locked" }
  /** The user clicked authorize and look: the board grants in place and the UI enters the installing state. */
  | { type: "grant-access" }
  /** Authorization is complete: the real scan starts. */
  | { type: "grant-settled" }
  /** Authorization failed: back to the explanation, with the card reporting the reason and offering a retry. */
  | { type: "grant-failed"; reason: string }
  /**
   * Skips this stop and moves exactly one screen.
   *
   * Skipping during the tour ends the whole run, since this stop is not a step and nothing is left to tell,
   * while a failed installation has to let the user pass this one stop and keep going, which is why a
   * separate one-screen event exists.
   */
  | { type: "pass" }
  | { type: "help-request-seen" }
  | { type: "help-decided"; allow: boolean }
  | { type: "help-finished" }
  | { type: "fail"; reason: string }
  | { type: "retry" }
  | { type: "cloud-ended" }
  | { type: "end"; reason: DemoGuideEndReason }
  | { type: "close-complete" };

const IDLE: DemoGuideState = {
  status: "ended",
  phase: "complete",
  projectId: null,
  localProjectId: null,
  memberUserId: null,
  memberName: "",
  copy: DEMO_GUIDE_COPY_FALLBACK,
  error: null,
  done: { task: false, ask: false, help: false },
  skipped: { task: false, ask: false, help: false },
  taskChatId: null,
  askSeen: false,
  askSourceTask: null,
  askAttempt: 0,
  askRequestId: null,
  askThreadId: null,
  askDelivered: false,
  scan: { status: "idle", count: 0 },
  prefill: null,
  endReason: null,
  cloudEnded: false
};

/**
 * Which hands-on step a sub-state belongs to; the 1 / 3 on the card comes from it.
 *
 * The pre-project screens, the joined notice and the tour have no progress to report and return null, so the
 * card shows a label instead of a progress bar.
 */
export function demoGuideStepNumberOf(phase: DemoGuidePhase): 1 | 2 | 3 | null {
  // None of the six pre-project screens has any progress to report.
  if (demoGuideIsBeforeProjectPhase(phase)) return null;
  // Neither the joined screen nor the tour is a step: the former leads into the tour, the latter into step one.
  if (phase === "joined" || demoGuideIsTourPhase(phase)) return null;
  if (phase === "task-row" || phase === "reader" || phase === "compose" || phase === "reply-waiting" || phase === "reply-done") {
    return 1;
  }
  if (phase === "ask-compose" || phase === "ask-waiting" || phase === "ask-done") return 2;
  return 3;
}

/** Step reported by the heartbeat: the cloud accepts only `1`, `2`, `3` and `finish`, one per hands-on step. */
export function demoGuideHeartbeatStep(phase: DemoGuidePhase): "1" | "2" | "3" | "finish" {
  if (phase === "complete") return "finish";
  const step = demoGuideStepNumberOf(phase);
  // Not yet in the hands-on part, so pre-project screens, the joined notice and the tour all count as before
  // step one.
  if (step === null) return "1";
  return String(step) as "1" | "2" | "3";
}

/** Pure state machine of the guide: every advancement rule lives here; the UI only emits events and draws cards. */
export function demoGuideReducer(state: DemoGuideState, event: DemoGuideEvent): DemoGuideState {
  switch (event.type) {
    case "start-before-project":
      return {
        ...IDLE,
        status: "active",
        // Start on the entrance screen and walk the new-project dialog to the end, where the user clicks create.
        phase: DEMO_GUIDE_BEFORE_PROJECT_PHASES[0]
      };
    case "start":
      return {
        ...IDLE,
        status: "active",
        // Show the joined-the-project notice first; the step-one overlay appears only after the user starts.
        phase: "joined",
        projectId: event.input.projectId,
        localProjectId: event.input.localProjectId,
        memberUserId: event.input.memberUserId,
        memberName: event.input.memberName,
        copy: event.input.copy ?? DEMO_GUIDE_COPY_FALLBACK
      };
    case "joined-confirmed":
      // Confirming enters the board tour first, so the user sees what the board is for before doing anything.
      return state.status === "active" && state.phase === "joined"
        ? { ...state, phase: DEMO_GUIDE_TOUR_PHASES[0] }
        : state;
    case "skip-join-entry":
      // Skip the join-project screen when there is no button to highlight; in other phases the event changes nothing.
      return state.status === "active" && state.phase === "join-entry"
        ? { ...state, phase: "create-project" }
        : state;
    case "task-opened":
      return state.status === "active" && state.phase === "task-row" ? { ...state, phase: "reader" } : state;
    case "task-continued":
      return state.status === "active" && state.phase === "reader"
        ? { ...state, phase: "compose", prefill: nextPrefill(state, event.prefill) }
        : state;
    case "composer-sent":
      if (state.status !== "active") return state;
      // Step one was sent: record that task, since the step-two request hangs off it.
      if (state.phase === "compose") {
        return { ...state, phase: "reply-waiting", taskChatId: event.sourceTask ?? state.taskChatId };
      }
      return state;
    case "ask-task":
      // The request now has a task: record it, since a retry after a failure has to attach to the same one.
      if (state.status !== "active") return state;
      if (state.phase !== "ask-compose" && state.phase !== "ask-waiting") return state;
      return state.askSourceTask === event.chatId ? state : { ...state, askSourceTask: event.chatId };
    case "refill":
      // Refill only on this screen: once the line is sent or the step is left, nothing goes back into the input box.
      if (state.status !== "active" || state.phase !== "ask-compose" || !state.prefill) return state;
      return { ...state, prefill: { text: state.prefill.text, nonce: state.prefill.nonce + 1 } };
    case "ask-sent":
      // The request was created: wait for the result and record which one counts this time.
      if (state.status !== "active") return state;
      if (state.phase !== "ask-compose" && state.phase !== "ask-waiting") return state;
      return {
        ...state,
        phase: "ask-waiting",
        error: null,
        askSeen: true,
        askDelivered: false,
        askRequestId: event.requestId,
        askThreadId: event.threadId,
        // Record this task: a request created by the retry must also deliver its result to the same one.
        askSourceTask: event.sourceTask ?? state.askSourceTask,
        // Start a new attempt: the investigations cancelled or failed before no longer count as this one.
        askAttempt: state.askAttempt + 1
      };
    case "assist-delivered":
      // A delivered result means this step succeeded, so the earlier failure notice goes away.
      // Every polling tick reads the same delivered request: once it is recorded and there is no error the state
      // object is not replaced, so subscribers need not repaint.
      if (state.status !== "active" || state.phase !== "ask-waiting") return state;
      if (state.askDelivered && state.error === null) return state;
      return { ...state, askDelivered: true, error: null };
    case "agent-settled":
      if (state.status !== "active") return state;
      // After the step-two result comes back the Agent takes another turn, and only then is next offered.
      // Going through it once clears the skipped flag: someone who skipped and then went back to redo it did do it,
      // so the completion dialog counts it.
      if (state.phase === "reply-waiting") {
        return {
          ...state,
          phase: "reply-done",
          done: { ...state.done, task: true },
          skipped: { ...state.skipped, task: false }
        };
      }
      if (state.phase === "ask-waiting" && state.askDelivered) return askDone(state);
      return state;
    case "assist-settled":
      // Fallback wrap-up: valid only when the result really reached that task, so still waiting is not treated as
      // done.
      return state.status === "active" && state.phase === "ask-waiting" && state.askDelivered
        ? askDone(state)
        : state;
    case "next":
      if (state.status !== "active") return state;
      // The six pre-project screens move one by one; the last one relies on the real create button and has no next.
      if (demoGuideIsBeforeProjectPhase(state.phase)) {
        const next = demoGuideNextBeforeProjectPhase(state.phase);
        return next ? { ...state, phase: next } : state;
      }
      // The tour explains step by step and the hands-on part follows the last step; no page or data changes.
      // 
      if (demoGuideIsTourPhase(state.phase)) {
        const next = demoGuideNextTourPhase(state.phase);
        if (!next) return state;
        // The linked-session stop waits for the scan before moving on: the button is disabled until then and this
        // guards again.
        if (state.phase === "tour-associate-pick" && state.scan.status !== "done") return state;
        return {
          ...state,
          phase: next,
          error: null,
          // Entering this step starts the scan: the card shows scanning while the dialog really reads local records.
          scan: next === "tour-associate-pick" && state.scan.status !== "done"
            ? { status: "scanning", count: 0 }
            : state.scan
        };
      }
      // Step one done leads straight to asking the member: that line is pre-filled, and a different line bumps
      // the nonce so the input box knows to refill.
      if (state.phase === "reply-done") {
        return { ...state, phase: "ask-compose", prefill: nextPrefill(state, event.prefill), error: null };
      }
      // Step two done leads straight to waiting for the demo member's request: receive-assist is on by default,
      // so no screen in between sends the user to project settings.
      if (state.phase === "ask-done") return { ...state, phase: "help-waiting", error: null };
      if (state.phase === "help-done" || state.phase === "help-rejected") {
        return finishOrSkip(state, { help: state.phase === "help-done" });
      }
      return state;
    case "back": {
      if (state.status !== "active") return state;
      const target = demoGuideBackTarget(state);
      // No back from this screen, since the work is done or it is the first screen: the button never shows and
      // nothing moves.
      if (!target) return state;
      // When the target screen asks the user to send that line again, carry the pre-fill along, bumping the nonce
      // so the input box refills;
      // other screens carry none and going back only displays.
      const refill = target === "compose" || target === "ask-compose" ? event.prefill : undefined;
      return {
        ...state,
        phase: target,
        error: null,
        prefill: nextPrefill(state, refill),
        // Going back to the linked-session stop reopens the dialog and scans again: authorization and scan start
        // over, so the previous count is not kept.
        // Leaving this stop clears them too: re-entering re-checks authorization instead of reusing done.
        scan: target === "tour-associate-pick"
          ? { status: "scanning", count: 0 }
          : state.phase === "tour-associate-pick"
            ? { status: "idle", count: 0 }
            : state.scan
      };
    }
    case "skip": {
      if (state.status !== "active") return state;
      // Nothing can be skipped before the project exists: without a project there is no demo, and the joined
      // screen is not a step.
      if (demoGuideIsBeforeProjectPhase(state.phase) || state.phase === "joined") return state;
      // The tour is introduction only and has no skip-this-step: skipping the guide ends the whole run and the
      // demo member leaves.
      if (demoGuideIsTourPhase(state.phase)) return finishOrSkip(state, { help: false, allSkipped: true });
      const step = demoGuideStepNumberOf(state.phase);
      if (step === 1) {
        return {
          ...state,
          phase: "ask-compose",
          prefill: nextPrefill(state, event.prefill),
          error: null,
          done: { ...state.done, task: false },
          skipped: { ...state.skipped, task: true }
        };
      }
      if (step === 2) {
        return {
          ...state,
          phase: "help-waiting",
          prefill: null,
          error: null,
          done: { ...state.done, ask: false },
          skipped: { ...state.skipped, ask: true }
        };
      }
      // Skipping step three: on the authorization dialog a skip counts as declining, elsewhere the run just ends.
      return finishOrSkip(state, { help: false });
    }
    case "scan-settled":
      // The scan finished: the card turns the count into a result and next becomes available. A failure is
      // reported as 0, meaning there are no linkable sessions.
      return state.status === "active" && state.phase === "tour-associate-pick"
        ? { ...state, scan: { status: "done", count: Math.max(0, Math.round(event.count)) } }
        : state;
    case "scan-locked":
      // Without authorization local sessions cannot be read: the dialog falls back to the explanation and waits
      // for the user to authorize and look.
      // Accept it only before the scan starts: installing, failed with a reason, or already done must not fall
      // back, otherwise progress would be thrown away.
      return state.status === "active" && state.phase === "tour-associate-pick"
        && (state.scan.status === "idle" || state.scan.status === "scanning")
        ? { ...state, scan: { status: "locked", count: 0 } }
        : state;
    case "grant-access":
      return state.status === "active" && state.phase === "tour-associate-pick" && state.scan.status === "locked"
        ? { ...state, scan: { status: "granting", count: 0 }, error: null }
        : state;
    case "grant-settled":
      // Scanning starts only after authorization, and the scan result still comes back from the dialog itself.
      return state.status === "active" && state.phase === "tour-associate-pick" && state.scan.status === "granting"
        ? { ...state, scan: { status: "scanning", count: 0 }, error: null }
        : state;
    case "grant-failed":
      return state.status === "active" && state.phase === "tour-associate-pick" && state.scan.status === "granting"
        ? { ...state, scan: { status: "locked", count: 0 }, error: event.reason }
        : state;
    case "pass": {
      // Valid on this stop only: skipping on other screens belongs elsewhere and must not bypass a result.
      if (state.status !== "active" || state.phase !== "tour-associate-pick") return state;
      const next = demoGuideNextTourPhase(state.phase);
      return next ? { ...state, phase: next, scan: { status: "idle", count: 0 }, error: null } : state;
    }
    case "help-request-seen":
      return state.status === "active" && state.phase === "help-waiting" ? { ...state, phase: "help-dialog" } : state;
    case "help-decided":
      if (state.status !== "active" || state.phase !== "help-dialog") return state;
      return event.allow
        ? { ...state, phase: "help-running", error: null }
        : { ...state, phase: "help-rejected", error: null };
    case "help-finished":
      return state.status === "active" && state.phase === "help-running"
        ? {
          ...state,
          phase: "help-done",
          error: null,
          done: { ...state.done, help: true },
          skipped: { ...state.skipped, help: false }
        }
        : state;
    case "fail":
      // The same reason is not repeated: each polling tick reads the same failure result.
      // Screens that are not waiting for a result, such as right after going back, reject it: that error belongs
      // to a turn already discarded.
      if (!demoGuideAcceptsFailure(state.phase)) return state;
      return state.status === "active" && state.error !== event.reason ? { ...state, error: event.reason } : state;
    case "retry":
      // Only clears the error: re-sending step two means the guide creating a new request, and the attempt advances
      // when that request exists.
      if (state.status !== "active" || state.error === null) return state;
      return { ...state, error: null };
    case "cloud-ended":
      return { ...state, status: "ended", phase: "complete", endReason: "left", prefill: null, cloudEnded: true };
    case "end":
      return { ...state, status: "ended", phase: "complete", endReason: event.reason, prefill: null, error: null };
    case "close-complete":
      return state.status === "complete" ? { ...state, status: "ended", phase: "complete", prefill: null } : state;
    default:
      return state;
  }
}

/**
 * Wraps up step two: the result reached that task, so the step counts as done.
 *
 * The line is dropped from the state too, so a later remount of the task page does not fill the old sentence
 * back into the input box.
 */
function askDone(state: DemoGuideState): DemoGuideState {
  return {
    ...state,
    phase: "ask-done",
    done: { ...state.done, ask: true },
    skipped: { ...state.skipped, ask: false },
    prefill: null
  };
}

/**
 * After step three: finishing shows the wrap-up dialog, and when all three steps were skipped the run ends
 * with no completion dialog.
 * `allSkipped` covers skipping the guide during the tour, where nothing was seen at all and the run just ends.
 */
function finishOrSkip(state: DemoGuideState, done: { help: boolean; allSkipped?: boolean }): DemoGuideState {
  const next: DemoGuideState = {
    ...state,
    done: { ...state.done, help: done.help && state.done.help ? true : done.help },
    skipped: { ...state.skipped, help: state.skipped.help || !done.help }
  };
  const allSkipped = done.allSkipped
    || (next.skipped.task && next.skipped.ask && next.skipped.help);
  if (allSkipped) return { ...next, status: "ended", phase: "complete", endReason: "skipped", prefill: null };
  return { ...next, status: "complete", phase: "complete", endReason: "finished", prefill: null, error: null };
}

/**
 * Whether an Agent turn is working behind the screen that skipping this step leaves.
 *
 * Two screens count: `reply-waiting`, waiting for the step-one reply, and `ask-waiting`, where the step-two
 * request already runs in the cloud and this machine may be writing its result.
 * The rest either have no turn running (`compose` and `ask-compose` only pre-fill a sentence) or are done
 * (`reply-done` / `ask-done`), or run on the other person's computer (`help-running`). Skipping that screen
 * has to stop that turn,
 * otherwise content keeps flowing into the conversation and the user sees work running after a skip.
 *
 * The test is a flip in `skipped` rather than which screen jumps where, since landing points differ: step
 * one lands on `ask-compose`,
 * step two on `help-waiting`, and step three ends the run, while the flip has a single source.
 */
const DEMO_GUIDE_RUNNING_PHASES: DemoGuidePhase[] = ["reply-waiting", "ask-waiting"];

export function demoGuideSkipStopsTurn(
  previous: DemoGuidePhase,
  before: DemoGuideState["skipped"],
  after: DemoGuideState["skipped"]
): boolean {
  const skippedSomething = (after.task && !before.task)
    || (after.ask && !before.ask)
    || (after.help && !before.help);
  return skippedSomething && DEMO_GUIDE_RUNNING_PHASES.includes(previous);
}

/**
 * The UI supplies the pre-fill text in the current language, with `{name}` for the demo member's nickname,
 * and this only bumps the nonce:
 * the same nonce never fills twice, so text the user edited is not overwritten again.
 */
function nextPrefill(state: DemoGuideState, text: string | undefined): DemoGuideState["prefill"] {
  if (!text) return null;
  return { text, nonce: (state.prefill?.nonce ?? 0) + 1 };
}

// ---------------------------------------------------------------------------------------------
// Singleton and side effects: heartbeat, ending the demo, subscriptions for the UI.
// ---------------------------------------------------------------------------------------------

/** Heartbeat interval during the demo: the cloud ends it after 120 seconds idle, so 30 leaves ample margin. */
export const DEMO_GUIDE_HEARTBEAT_MS = 30_000;

/**
 * Machine-level marker: the guide was exited on this machine, so new projects no longer start it automatically.
 *
 * Exiting, skipping, finishing, leaving the board and a cloud-ended demo all count as one ending, which is
 * recorded. It follows the same approach as the first-encounter completion marker:
 * the first encounter happens once, and replaying it under another account would be jarring, so it is
 * recorded per machine rather than per account.
 *
 * The cloud also tracks per account whether the demo ran, since one row in `agent_collab_demo` stops it, but
 * exiting before a project exists
 * leaves the cloud nothing to record, so only this local marker helps; it therefore takes effect earlier
 * than the cloud and also covers accounts the cloud would still admit.
 */
const DEMO_GUIDE_DONE_STORAGE_KEY = "memmy.collabDemoGuide.v1";

/** Uses localStorage by default; tests and previews can swap in an in-memory store. */
let injectedStorage: Storage | null = null;

function demoGuideStorage(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  if (injectedStorage) return injectedStorage;
  return typeof window === "undefined" ? undefined : window.localStorage;
}

/**
 * For previews and tests: replaces the storage with a given object.
 *
 * @param storage Storage to use; null restores the default localStorage.
 */
export function setDemoGuideStorageForTest(storage: Storage | null): void {
  injectedStorage = storage;
}

/**
 * Whether the guide was already exited on this machine: when true no demo starts automatically and a new
 * project is an ordinary one.
 *
 * @param storage Storage to use; localStorage when omitted, and tests can pass a fake one.
 */
export function readDemoGuideDone(storage?: Storage): boolean {
  try {
    return demoGuideStorage(storage)?.getItem(DEMO_GUIDE_DONE_STORAGE_KEY) === "1";
  } catch {
    // A failed read counts as never exited: at worst the guide runs once more, and a storage failure must not
    // block creating a project.
    return false;
  }
}

/**
 * Records that the guide was exited on this machine; one write stops the automatic guide.
 *
 * @param storage Storage to use; localStorage when omitted.
 */
export function markDemoGuideDone(storage?: Storage): void {
  try {
    demoGuideStorage(storage)?.setItem(DEMO_GUIDE_DONE_STORAGE_KEY, "1");
  } catch {
    // A failed write is tolerated: at worst the guide runs once more later and this run is unaffected.
  }
}

/**
 * Clears the exit marker. For tests, preview pages and manual resets only; the product flow never clears it.
 *
 * @param storage Storage to use; localStorage when omitted.
 */
export function clearDemoGuideDone(storage?: Storage): void {
  try {
    demoGuideStorage(storage)?.removeItem(DEMO_GUIDE_DONE_STORAGE_KEY);
  } catch {
    // A failed clear does not affect this run: the next read still finds the old marker.
  }
}

let state: DemoGuideState = IDLE;
const listeners = new Set<() => void>();
let client: CollabClient | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
/** Projects already asked to end: repeated endings send one request and stay idempotent. */
const endedProjects = new Set<string>();

export function getDemoGuideState(): DemoGuideState {
  return state;
}

export function subscribeDemoGuide(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the demo currently sits on this project; the board uses it to hold back authorization prompts. */
export function isDemoGuideActiveFor(projectId: string | null | undefined): boolean {
  if (!projectId || state.status !== "active") return false;
  return state.localProjectId === projectId || state.projectId === projectId;
}

/** The guide is on the new-project dialog, any of the six screens: no cloud project yet and no heartbeat yet. */
export function isDemoGuideBeforeProject(): boolean {
  return state.status === "active" && demoGuideIsBeforeProjectPhase(state.phase);
}

/** Whether any demo is running globally; other launch cards and notices stay away while it is. */
export function isDemoGuideActive(): boolean {
  return state.status === "active";
}

function emit(next: DemoGuideState): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

/** Dispatches an event; the cloud follow-ups, the heartbeat and ending the demo, are handled here too. */
export function dispatchDemoGuide(event: DemoGuideEvent): void {
  if (event.type === "start" || event.type === "start-before-project") {
    stopHeartbeat();
    emit(state = demoGuideReducer({ ...state, ...IDLE }, event));
    return;
  }
  const before = state;
  const next = demoGuideReducer(before, event);
  if (next !== before) {
    emit(next);
    // The guide really ended, either finished, exited, skipped, left the board or ended by the cloud: record it
    // locally so it no longer runs automatically.
    if (before.status === "active" && next.status !== "active") markDemoGuideDone();
  }
  if (next !== before && next.status === "active" && next.phase !== before.phase) {
    // A step change triggers an immediate heartbeat and picks up the cloud-ended fallback.
    void sendHeartbeat();
    if (next.phase === "help-waiting" || next.phase === "help-dialog") startHeartbeat();
    // On entering the wait-for-request step, turn receive-assist on once: the cloud inserts the demo member's
    // request right after that write.
    if (next.phase === "help-waiting") void ensureReceiving();
    if (next.status === "active" && next.phase === "complete") stopHeartbeat();
  }
  // Ending the demo in the cloud as soon as the completion dialog appears, without waiting for a click.
  if (next.endReason && next.status !== "active" && before.status === "active") {
    void endDemo(next.endReason);
  }
}

/** Starts a guide run; call it only when the cloud returned `demo.active`. */
export function startDemoGuide(input: DemoGuideStart): void {
  client = input.client;
  endedProjects.delete(input.projectId);
  dispatchDemoGuide({
    type: "start",
    input: {
      projectId: input.projectId,
      localProjectId: input.localProjectId,
      memberUserId: input.memberUserId,
      memberName: input.memberName,
      // The script lines come along: without them the cloud's copy never reaches the UI and the card always shows
      // the fallback.
      copy: input.copy ?? null
    }
  });
  startHeartbeat();
  void sendHeartbeat();
}

/** Entered from new project on the launch card or in the sidebar: six dialog screens first, with no cloud project. */
export function startDemoGuideBeforeProject(options?: { force?: boolean }): void {
  // The guide was already exited on this machine: do not run it again, treat the dialog as a normal creation.
  // force=true bypasses this guard and is meant for the developer preview only.
  if (!options?.force && readDemoGuideDone()) return;
  if (state.status === "active") return;
  dispatchDemoGuide({ type: "start-before-project" });
}

/**
 * Puts away the pre-project guide with nothing else happening: the user cancelled the dialog, turned the
 * collaboration switch off, or the cloud said this run is not a demo.
 * This is not an exit: there is no project yet, the cloud needs no notice, and the overlay simply stops.
 */
export function dismissDemoGuideBeforeProject(): void {
  if (!isDemoGuideBeforeProject()) return;
  emit(state = { ...IDLE });
}

/** The demo ends here: the cloud removes the demo member from the project, which then becomes an ordinary one. */
export async function endDemoGuide(reason: DemoGuideEndReason): Promise<void> {
  if (state.status === "active") dispatchDemoGuide({ type: "end", reason });
  await endDemo(reason);
}

/** Fills in the local id once the project is bound: every guide step finds the board and invite dialog by it. */
export function demoGuideBoundLocalProject(projectId: string, localProjectId: string): void {
  if (state.projectId !== projectId || state.localProjectId === localProjectId) return;
  emit(state = { ...state, localProjectId });
}

/** The cloud ended the demo: wind down at once and drop the card. */export function demoGuideEndedByCloud(): void {
  stopHeartbeat();
  dispatchDemoGuide({ type: "cloud-ended" });
}

/** For previews and tests: replaces the singleton state with a known one. */
export function setDemoGuideStateForTest(next: DemoGuideState | null, nextClient: CollabClient | null = null): void {
  stopHeartbeat();
  client = nextClient;
  state = next ?? IDLE;
  for (const listener of listeners) listener();
}

export function resetDemoGuideStore(): void {
  stopHeartbeat();
  client = null;
  endedProjects.clear();
  state = IDLE;
  listeners.clear();
  // Tests and previews share this state: the exit marker and the injected storage are cleared too, so one case
  // does not leak into the next.
  clearDemoGuideDone();
  injectedStorage = null;
}

function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => void sendHeartbeat(), DEMO_GUIDE_HEARTBEAT_MS);
}

function stopHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

async function sendHeartbeat(): Promise<void> {
  if (state.status !== "active" || !state.projectId || !client) return;
  const step = demoGuideHeartbeatStep(state.phase);
  const projectId = state.projectId;
  try {
    const result = await client.demoHeartbeat?.(projectId, step);
    // The demo already ended in the cloud, through the switch, a timeout or an ending elsewhere: the local
    // overlay must stop too.
    if (result && result.demo === null && state.projectId === projectId) demoGuideEndedByCloud();
  } catch {
    // A failed heartbeat does nothing: the next one retries and the cloud ends the demo on timeout.
  }
}

async function endDemo(reason: DemoGuideEndReason): Promise<void> {
  const projectId = state.projectId;
  if (!projectId || !client || endedProjects.has(projectId)) {
    stopHeartbeat();
    return;
  }
  endedProjects.add(projectId);
  stopHeartbeat();
  try {
    await client.demoEnd?.(projectId, reason);
  } catch {
    // Rely on the cloud heartbeat timeout when the request fails; the user is not bothered here.
  }
}

/**
 * Turns on the user's receive-assist setting in this project once.
 *
 * A new project already has it on, but the cloud only inserts the demo member's request on this write
 * (`offerHelp`),
 * so step three has to make the call; when it is already on, this is a no-op write that does not revert the
 * user's setting.
 */
async function ensureReceiving(): Promise<void> {
  const projectId = state.projectId;
  if (!projectId || !client) return;
  try {
    const saved = await client.setAssistReceiving(projectId, true);
    markCollabProjectAssistReceiving(projectId, saved.enabled);
  } catch {
    // If it cannot be turned on the card keeps waiting: the user can skip this step or turn it on later in
    // project settings.
  }
}
