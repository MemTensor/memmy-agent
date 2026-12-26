/**
 * The state machine of the demo: the board tour moving along, how the three hands-on steps are entered and what
 * advances them, skipping, exiting, failures and retries, skipping all three steps, and the heartbeat steps.
 *
 * None of these rules depends on the interface, so the reducer is asserted directly; the interface only fires events
 * and draws the cards.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEMO_GUIDE_BEFORE_PROJECT_PHASES,
  DEMO_GUIDE_TOUR_PHASES,
  clearDemoGuideDone,
  demoGuideHeartbeatStep,
  demoGuideIsBeforeProjectPhase,
  demoGuideIsTourPhase,
  demoGuideNextBeforeProjectPhase,
  demoGuideNextTourPhase,
  demoGuideReducer,
  demoGuideSkipStopsTurn,
  demoGuideStartsExperience,
  demoGuideStepNumberOf,
  demoGuideTourIndex,
  dismissDemoGuideBeforeProject,
  dispatchDemoGuide,
  endDemoGuide,
  getDemoGuideState,
  markDemoGuideDone,
  readDemoGuideDone,
  resetDemoGuideStore,
  setDemoGuideStorageForTest,
  startDemoGuide,
  startDemoGuideBeforeProject,
  type DemoGuideEvent,
  type DemoGuideState
} from "../collab-demo-guide-store.js";

const START = {
  projectId: "cloud-1",
  localProjectId: "local-1",
  memberUserId: "9001",
  memberName: "小饭团"
};

const ASK_SENTENCE = "请小饭团查一下上次分享会一共来了多少人";

function raw(): DemoGuideState {
  return { ...({} as DemoGuideState), status: "ended", phase: "complete" };
}

/** The cloud has just started the demo: it sits on the "joined the project" notice, with no overlay yet. */
function joined(): DemoGuideState {
  return demoGuideReducer(raw(), { type: "start", input: START });
}

/** The first step of the board tour: the task list. */
function touring(): DemoGuideState {
  return demoGuideReducer(joined(), { type: "joined-confirmed" });
}

/** The tour is done and "Start collaborating" was pressed: the overlay of the first hands-on step. */
function started(): DemoGuideState {
  // The five tour steps with "next" pressed all the way: the last step's button is "Start collaborating" and
  // pressing it lands on the first hands-on step. The "linked session" stop only lets the person through once the
  // scan has a result, so the dialog is told a count here.
  return throughTour(touring());
}

/** Clicking through the whole board tour: it stops at the first stop of the hands-on part. */
function throughTour(state: DemoGuideState): DemoGuideState {
  let current = state;
  while (demoGuideIsTourPhase(current.phase)) {
    if (current.phase === "tour-associate-pick") current = demoGuideReducer(current, { type: "scan-settled", count: 12 });
    current = demoGuideReducer(current, { type: "next" });
  }
  return current;
}

function run(state: DemoGuideState, events: DemoGuideEvent[]): DemoGuideState {
  return events.reduce((current, event) => demoGuideReducer(current, event), state);
}

/** Past the first step: finishing the share-meeting notice inside the demo member's task. */
const FIRST_STEP: DemoGuideEvent[] = [
  { type: "task-opened" },
  { type: "task-continued", prefill: "接着小饭团的安排，写一段分享会的通知" },
  { type: "composer-sent", sourceTask: "chat-task" },
  { type: "agent-settled" }
];

/** Reached the composer of the second step (asking a member for help). */
function atAskCompose(): DemoGuideState {
  return run(started(), [...FIRST_STEP, { type: "next", prefill: ASK_SENTENCE }]);
}

/** Reached the second step with its result delivered back to the conversation. */
function atAskDone(): DemoGuideState {
  return run(atAskCompose(), [
    { type: "ask-sent", requestId: "req-1", threadId: "thread-1" },
    { type: "assist-delivered" },
    { type: "agent-settled" }
  ]);
}

/** Reached the third step: once the second is done it waits straight for the demo member's request, with no
 * project settings screen in between. */
function atHelpWaiting(): DemoGuideState {
  return run(atAskDone(), [{ type: "next" }]);
}

/** Reached the authorization dialog of the third step. */
function atHelpDialog(): DemoGuideState {
  return run(atHelpWaiting(), [{ type: "help-request-seen" }]);
}

describe("demo guide state machine", () => {
  it("starts on the join notice and opens the board tour once it is dismissed", () => {
    const state = joined();
    expect(state.status).toBe("active");
    expect(state.phase).toBe("joined");
    // No notice appears before the cloud says the demo started: only `start` brings it in.
    expect(state.memberName).toBe("小饭团");
    const first = demoGuideReducer(state, { type: "joined-confirmed" });
    // Look around the board first, then start doing: the first tour step is the task list.
    expect(first.phase).toBe(DEMO_GUIDE_TOUR_PHASES[0]);
    // The notice is not a step of its own: it cannot be skipped, nor is it taken as skipping the first step.
    expect(demoGuideReducer(state, { type: "skip" })).toBe(state);
  });

  it("walks the board tour one step at a time and hands over to the hands-on experience", () => {
    // Five tour steps: task list → assist → linked task → linked session → new task. The "project name and
    // members" step was removed: what it said is already visible on the board.
    expect([...DEMO_GUIDE_TOUR_PHASES]).toEqual([
      "tour-board",
      "tour-tabs",
      "tour-associate",
      "tour-associate-pick",
      "tour-new-task"
    ]);
    let state = touring();
    expect(state.phase).toBe("tour-board");
    // The tour has no progress and refuses to skip this step.
    expect(demoGuideStepNumberOf(state.phase)).toBeNull();
    for (const [index, phase] of DEMO_GUIDE_TOUR_PHASES.entries()) {
      expect(state.phase).toBe(phase);
      expect(demoGuideTourIndex(phase)).toBe(index);
      expect(demoGuideStepNumberOf(phase)).toBeNull();
      if (index < DEMO_GUIDE_TOUR_PHASES.length - 1) {
        expect(demoGuideStartsExperience(phase)).toBe(false);
        // The "linked session" stop waits for the scan to have a result: the dialog is told a count first, then
        // next is pressed.
        if (phase === "tour-associate-pick") {
          state = demoGuideReducer(state, { type: "scan-settled", count: 12 });
        }
        state = demoGuideReducer(state, { type: "next" });
      }
    }
    // The main button of the last step is "Start collaborating": only pressing it enters the first hands-on step.
    expect(demoGuideStartsExperience(state.phase)).toBe(true);
    expect(demoGuideNextTourPhase(state.phase)).toBe("task-row");
    const experience = demoGuideReducer(state, { type: "next" });
    expect(experience.phase).toBe("task-row");
    expect(demoGuideIsTourPhase(experience.phase)).toBe(false);
    expect(demoGuideStepNumberOf(experience.phase)).toBe(1);
    // The tour prefills nothing and spoils none of the flags.
    expect(experience.prefill).toBeNull();
    expect(experience.done).toEqual({ task: false, ask: false, help: false });
    expect(experience.skipped).toEqual({ task: false, ask: false, help: false });
  });

  it("waits for the session scan before leaving the link-session step", () => {
    // Reach the "linked task" stop first, then the "linked session" one: the scan starts as soon as the dialog
    // appears.
    const atPick = run(touring(), [{ type: "next" }, { type: "next" }, { type: "next" }]);
    expect(atPick.phase).toBe("tour-associate-pick");
    expect(atPick.scan).toEqual({ status: "scanning", count: 0 });
    // No scan result yet: "next" does not advance, so the person does not think the press did nothing.
    expect(demoGuideReducer(atPick, { type: "next" })).toBe(atPick);
    // The scan finished: once a count is given, next lets the person through.
    const scanned = demoGuideReducer(atPick, { type: "scan-settled", count: 7 });
    expect(scanned.scan).toEqual({ status: "done", count: 7 });
    const after = demoGuideReducer(scanned, { type: "next" });
    expect(after.phase).toBe("tour-new-task");
  });

  it("asks for the authorization in this very step, then scans, then lets the person move on", () => {
    // No authorization: the dialog falls back to the authorization note and "next" becomes "Authorize and view".
    const atPick = run(touring(), [{ type: "next" }, { type: "next" }, { type: "next" }]);
    const locked = demoGuideReducer(atPick, { type: "scan-locked" });
    expect(locked.scan).toEqual({ status: "locked", count: 0 });
    // Without authorization "next" cannot pass either: this stop has to actually put the sessions on screen
    // before the walk continues.
    expect(demoGuideReducer(locked, { type: "next" })).toBe(locked);

    // With "Authorize and view" pressed it enters the installing state, and pressing again sends no second request.
    const granting = demoGuideReducer(locked, { type: "grant-access" });
    expect(granting.scan).toEqual({ status: "granting", count: 0 });
    expect(demoGuideReducer(granting, { type: "grant-access" })).toBe(granting);

    // Installation done: the scan really starts, and only its completion lets the person through.
    const scanning = demoGuideReducer(granting, { type: "grant-settled" });
    expect(scanning.scan).toEqual({ status: "scanning", count: 0 });
    expect(demoGuideReducer(scanning, { type: "next" })).toBe(scanning);
    const done = demoGuideReducer(scanning, { type: "scan-settled", count: 0 });
    expect(done.scan).toEqual({ status: "done", count: 0 });
    expect(demoGuideReducer(done, { type: "next" }).phase).toBe("tour-new-task");
  });

  it("goes back to the authorization note when it did not finish, and lets the person skip the stop", () => {
    const granting = run(touring(), [
      { type: "next" },
      { type: "next" },
      { type: "next" },
      { type: "scan-locked" },
      { type: "grant-access" }
    ]);
    const failed = demoGuideReducer(granting, { type: "grant-failed", reason: "没有完成授权" });
    expect(failed.scan).toEqual({ status: "locked", count: 0 });
    expect(failed.error).toBe("没有完成授权");
    // Trying again clears the reason and the card goes back to "Authorize and view".
    expect(demoGuideReducer(failed, { type: "retry" }).error).toBeNull();

    // Only this stop is waived: the walk moves on to the next one without ending the whole run.
    const passed = demoGuideReducer(failed, { type: "pass" });
    expect(passed.phase).toBe("tour-new-task");
    expect(passed.status).toBe("active");
    expect(passed.scan).toEqual({ status: "idle", count: 0 });

    // Installing or already scanned: a late "not authorized" must not push it back (the board reads the
    // authorization state one step behind).
    const retried = demoGuideReducer(failed, { type: "retry" });
    const grantingAgain = demoGuideReducer(retried, { type: "grant-access" });
    expect(grantingAgain.scan).toEqual({ status: "granting", count: 0 });
    expect(demoGuideReducer(grantingAgain, { type: "scan-locked" })).toBe(grantingAgain);
    const finished = demoGuideReducer(demoGuideReducer(grantingAgain, { type: "grant-settled" }), { type: "scan-settled", count: 4 });
    expect(finished.scan).toEqual({ status: "done", count: 4 });
    expect(demoGuideReducer(finished, { type: "scan-locked" })).toBe(finished);

    // Sent from any other phase these events change nothing (the same state object comes back untouched).
    const board = touring();
    expect(demoGuideReducer(board, { type: "scan-settled", count: 3 })).toBe(board);
    expect(demoGuideReducer(board, { type: "scan-locked" })).toBe(board);
    expect(demoGuideReducer(board, { type: "pass" })).toBe(board);
    expect(demoGuideReducer(board, { type: "grant-access" })).toBe(board);
    const experience = started();
    expect(demoGuideReducer(experience, { type: "scan-locked" })).toBe(experience);
    expect(demoGuideReducer(experience, { type: "pass" })).toBe(experience);
  });

  it("skips the whole walkthrough when the tour is skipped", () => {
    // The tour has no "skip this step": skipping the guide means leaving the whole run unseen, and the demo member
    // leaves straight after.
    const skipped = demoGuideReducer(touring(), { type: "skip" });
    expect(skipped.status).toBe("ended");
    expect(skipped.endReason).toBe("skipped");
  });

  it("remembers the task the first step was sent from", () => {
    const state = run(started(), [
      { type: "task-opened" },
      { type: "task-continued", prefill: "接着小饭团的安排，写一段分享会的通知" }
    ]);
    expect(state.phase).toBe("compose");
    expect(state.prefill?.text).toBe("接着小饭团的安排，写一段分享会的通知");
    const sent = demoGuideReducer(state, { type: "composer-sent", sourceTask: "chat-task" });
    expect(sent.phase).toBe("reply-waiting");
    // The request and result of the second step hang on the task from the first step.
    expect(sent.taskChatId).toBe("chat-task");
    expect(demoGuideReducer(sent, { type: "agent-settled" }).phase).toBe("reply-done");
  });

  it("goes straight from the first step to asking a member for help", () => {
    const done = run(started(), FIRST_STEP);
    expect(done.phase).toBe("reply-done");
    expect(done.done.task).toBe(true);
    // The linked task is only a line in the tour: the hands-on part has no such step, so it goes straight to asking
    // a member and fills that line into the composer.
    const asking = demoGuideReducer(done, { type: "next", prefill: ASK_SENTENCE });
    expect(asking.phase).toBe("ask-compose");
    expect(asking.prefill?.text).toBe(ASK_SENTENCE);
  });

  it("only advances the asking step once the assist result is back and the agent settled again", () => {
    const waiting = demoGuideReducer(atAskCompose(), { type: "ask-sent", requestId: "req-1", threadId: "thread-1" });
    expect(waiting.phase).toBe("ask-waiting");
    // The result is not back yet: an agent turn settling first cannot be taken as finished.
    const settled = demoGuideReducer(waiting, { type: "agent-settled" });
    expect(settled.phase).toBe("ask-waiting");
    expect(settled.done.ask).toBe(false);
    const delivered = demoGuideReducer(settled, { type: "assist-delivered" });
    expect(delivered.askDelivered).toBe(true);
    const done = demoGuideReducer(delivered, { type: "agent-settled" });
    expect(done.phase).toBe("ask-done");
    expect(done.done.ask).toBe(true);
    // Once this step is done the line is cleared from the state: a later mount of the task page cannot fill it back
    // into the composer.
    expect(done.prefill).toBeNull();
  });

  it("records which request this attempt sent and only trusts that one", () => {
    // Both the first send and a retry have the guide create the request: only once it exists is it "sent", and
    // which one this attempt trusts is recorded.
    const waiting = demoGuideReducer(atAskCompose(), {
      type: "ask-sent",
      requestId: "req-7",
      threadId: "thread-7",
      sourceTask: "chat-7"
    });
    expect(waiting.askSeen).toBe(true);
    expect(waiting.askRequestId).toBe("req-7");
    expect(waiting.askThreadId).toBe("thread-7");
    expect(waiting.askSourceTask).toBe("chat-7");
    expect(waiting.askAttempt).toBe(1);
    // Sending again gives a different request and a different number: the withdrawn or failed earlier one no longer
    // counts as this attempt.
    const resent = demoGuideReducer(waiting, {
      type: "ask-sent",
      requestId: "req-8",
      threadId: "thread-8"
    });
    expect(resent.askRequestId).toBe("req-8");
    expect(resent.askRequestId).not.toBe(waiting.askRequestId);
    expect(resent.askAttempt).toBe(2);
    // The task carries over from the one already recorded: omitting sourceTask does not clear it.
    expect(resent.askSourceTask).toBe("chat-7");
  });

  it("keeps the task once it is known so a failed send can be retried on it", () => {
    // When the first step was skipped the guide creates the task itself: record it first, so a retry after a failed
    // request still hangs on this one.
    const failed = demoGuideReducer(
      demoGuideReducer(atAskCompose(), { type: "ask-task", chatId: "chat-9" }),
      { type: "fail", reason: "协助请求没有发出去。" }
    );
    expect(failed.askSourceTask).toBe("chat-9");
    expect(failed.error).toBe("协助请求没有发出去。");
    // A failed send is reported on the spot: this screen counts as unfinished and draws the error along with
    // "Try again".
    expect(failed.phase).toBe("ask-compose");
  });

  it("walks the last step from the request arriving to the finished assist", () => {
    // Once the second step is done it waits straight for the request: receiving assists is on by default, so no
    // screen asks the person to flip that switch in project settings.
    const waiting = atHelpWaiting();
    expect(waiting.phase).toBe("help-waiting");
    const dialog = demoGuideReducer(waiting, { type: "help-request-seen" });
    expect(dialog.phase).toBe("help-dialog");
    const running = demoGuideReducer(dialog, { type: "help-decided", allow: true });
    expect(running.phase).toBe("help-running");
    const finished = demoGuideReducer(running, { type: "help-finished" });
    expect(finished.phase).toBe("help-done");
    const complete = demoGuideReducer(finished, { type: "next" });
    expect(complete.status).toBe("complete");
    expect(complete.endReason).toBe("finished");
    expect(complete.done).toEqual({ task: true, ask: true, help: true });
  });

  it("treats a refusal in the authorization dialog as finishing the step", () => {
    const refused = demoGuideReducer(atHelpDialog(), { type: "help-decided", allow: false });
    expect(refused.phase).toBe("help-rejected");
    const complete = demoGuideReducer(refused, { type: "next" });
    expect(complete.status).toBe("complete");
    expect(complete.done.help).toBe(false);
    expect(complete.done.task).toBe(true);
  });

  it("skips a single step without touching the others", () => {
    // Skipping the first step: go straight to asking a member, with that line filled in.
    const skippedTask = demoGuideReducer(started(), { type: "skip", prefill: ASK_SENTENCE });
    expect(skippedTask.phase).toBe("ask-compose");
    expect(skippedTask.skipped.task).toBe(true);
    expect(skippedTask.done.task).toBe(false);
    expect(skippedTask.prefill?.text).toBe(ASK_SENTENCE);

    // Skipping the ask: wait straight for the demo member's request, and the line is taken away with it.
    const waiting = demoGuideReducer(skippedTask, { type: "skip" });
    expect(waiting.phase).toBe("help-waiting");
    expect(waiting.skipped.ask).toBe(true);
    expect(waiting.prefill).toBeNull();
  });

  it("ends without the completion dialog when every step was skipped", () => {
    const state = run(started(), [
      { type: "skip" },
      { type: "skip" },
      { type: "skip" }
    ]);
    expect(state.status).toBe("ended");
    expect(state.endReason).toBe("skipped");
    expect(state.skipped).toEqual({ task: true, ask: true, help: true });
  });

  it("still offers the completion dialog when only the asking step was skipped", () => {
    const state = run(started(), [
      ...FIRST_STEP,
      { type: "next" },
      { type: "skip" },
      { type: "help-request-seen" },
      { type: "help-decided", allow: true },
      { type: "help-finished" },
      { type: "next" }
    ]);
    expect(state.status).toBe("complete");
    expect(state.done.ask).toBe(false);
    expect(state.skipped.ask).toBe(true);
  });

  it("gives every step a way out of a failure", () => {
    // A failure only applies on the screens waiting for a result: here it sits on the screen where the first step is
    // being written.
    const failed = demoGuideReducer(
      run(started(), [{ type: "task-opened" }, { type: "task-continued", prefill: "接着写" }, { type: "composer-sent" }]),
      { type: "fail", reason: "Agent 没有给出回复。" }
    );
    expect(failed.error).toBe("Agent 没有给出回复。");
    expect(demoGuideReducer(failed, { type: "retry" }).error).toBeNull();
    expect(demoGuideReducer(failed, { type: "skip" }).phase).toBe("ask-compose");
  });

  it("ignores a failure that arrives after the person went back", () => {
    // The person pressed "Back" and the stopped turn reports a failure afterwards: that line must not land on the
    // new screen.
    const waiting = run(started(), [{ type: "task-opened" }, { type: "task-continued", prefill: "接着写" }, { type: "composer-sent" }]);
    expect(waiting.phase).toBe("reply-waiting");
    const back = demoGuideReducer(waiting, { type: "back", prefill: "接着写" });
    expect(back.phase).toBe("compose");
    expect(demoGuideReducer(back, { type: "fail", reason: "Agent 这一轮没有给出结果。" }).error).toBeNull();
  });

  it("stops at once when the cloud says the demo has ended", () => {
    const ended = demoGuideReducer(started(), { type: "cloud-ended" });
    expect(ended.status).toBe("ended");
    expect(ended.cloudEnded).toBe(true);
  });

  it("stops on exit before the walkthrough finished", () => {
    const exited = demoGuideReducer(started(), { type: "end", reason: "exited" });
    expect(exited.status).toBe("ended");
    expect(exited.endReason).toBe("exited");
  });

  it("maps every phase to a step number and a heartbeat step the cloud accepts", () => {
    // The six screens before the project, the joined screen and the board tour have no progress to show: "1 / 3"
    // never appears on the card.
    for (const phase of DEMO_GUIDE_BEFORE_PROJECT_PHASES) expect(demoGuideStepNumberOf(phase)).toBeNull();
    expect(demoGuideStepNumberOf("joined")).toBeNull();
    for (const phase of DEMO_GUIDE_TOUR_PHASES) expect(demoGuideStepNumberOf(phase)).toBeNull();
    expect(demoGuideStepNumberOf("task-row")).toBe(1);
    expect(demoGuideStepNumberOf("reply-done")).toBe(1);
    expect(demoGuideStepNumberOf("ask-compose")).toBe(2);
    expect(demoGuideStepNumberOf("help-dialog")).toBe(3);
    // The cloud only accepts 1 / 2 / 3 / finish: the three steps map onto those values one to one.
    expect(demoGuideHeartbeatStep("joined")).toBe("1");
    expect(demoGuideHeartbeatStep("tour-board")).toBe("1");
    expect(demoGuideHeartbeatStep("reader")).toBe("1");
    expect(demoGuideHeartbeatStep("ask-done")).toBe("2");
    expect(demoGuideHeartbeatStep("ask-done")).toBe("2");
    expect(demoGuideHeartbeatStep("help-waiting")).toBe("3");
    expect(demoGuideHeartbeatStep("help-running")).toBe("3");
    expect(demoGuideHeartbeatStep("complete")).toBe("finish");
  });

  it("starts on the intro screen with nothing to skip", () => {
    const before = demoGuideReducer(raw(), { type: "start-before-project" });
    expect(before.status).toBe("active");
    expect(before.phase).toBe("intro");
    // No cloud project yet: a heartbeat and ending the demo have nowhere to go.
    expect(before.projectId).toBeNull();
    expect(before.memberUserId).toBeNull();
    // This step cannot be skipped: without a project there is no demo after it; cancelling this step is not "exit"
    // but a return to idle.
    expect(demoGuideReducer(before, { type: "skip" }).phase).toBe("intro");
    expect(demoGuideReducer(before, { type: "end", reason: "exited" }).status).toBe("ended");
  });

  it("walks the six screens of the create dialog in order", () => {
    // Intro → name → folder → collaboration → join project → create project; the order is fixed.
    expect([...DEMO_GUIDE_BEFORE_PROJECT_PHASES]).toEqual([
      "intro",
      "name",
      "folder",
      "collab",
      "join-entry",
      "create-project"
    ]);
    let state = demoGuideReducer(raw(), { type: "start-before-project" });
    for (const [index, phase] of DEMO_GUIDE_BEFORE_PROJECT_PHASES.entries()) {
      expect(state.status).toBe("active");
      expect(state.phase).toBe(phase);
      expect(demoGuideIsBeforeProjectPhase(phase)).toBe(true);
      // This stretch has no progress, no heartbeat project and nothing prefilled.
      expect(demoGuideStepNumberOf(phase)).toBeNull();
      expect(demoGuideHeartbeatStep(phase)).toBe("1");
      expect(state.projectId).toBeNull();
      expect(state.prefill).toBeNull();
      // None of these six screens has "skip this step": skipping has no effect.
      expect(demoGuideReducer(state, { type: "skip" })).toBe(state);
      const next = demoGuideNextBeforeProjectPhase(phase);
      if (index < DEMO_GUIDE_BEFORE_PROJECT_PHASES.length - 1) {
        expect(next).toBe(DEMO_GUIDE_BEFORE_PROJECT_PHASES[index + 1]);
        state = demoGuideReducer(state, { type: "next" });
      } else {
        expect(next).toBeNull();
      }
    }
    // The last screen relies on the person pressing the real "Create project": a "next" event leaves it where it is.
    expect(demoGuideReducer(state, { type: "next" })).toBe(state);
  });

  it("only skips the join entry when that screen is current", () => {
    const before = demoGuideReducer(raw(), { type: "start-before-project" });
    expect(demoGuideReducer(before, { type: "skip-join-entry" })).toBe(before);
    // Walk all the way to the "join project" screen: only there does skipping it take effect.
    const joinEntry = run(before, [
      { type: "next" },
      { type: "next" },
      { type: "next" },
      { type: "next" }
    ]);
    expect(joinEntry.phase).toBe("join-entry");
    expect(demoGuideReducer(joinEntry, { type: "skip-join-entry" }).phase).toBe("create-project");
    // Once past on to "create project" this event is ignored.
    const submit = demoGuideReducer(joinEntry, { type: "skip-join-entry" });
    expect(demoGuideReducer(submit, { type: "skip-join-entry" })).toBe(submit);
  });

  it("drops the before-project screens as soon as the cloud starts the demo", () => {
    // All six screens before the project count as "still in the dialog": dismissing the dialog puts any of them away.
    let state = demoGuideReducer(raw(), { type: "start-before-project" });
    for (let index = 0; index < DEMO_GUIDE_BEFORE_PROJECT_PHASES.length - 1; index += 1) {
      expect(demoGuideIsBeforeProjectPhase(state.phase)).toBe(true);
      state = demoGuideReducer(state, { type: "next" });
    }
    expect(state.phase).toBe("create-project");
    expect(demoGuideIsBeforeProjectPhase(state.phase)).toBe(true);
    // Once the cloud has created the project it goes straight to the "joined" screen and never returns to the dialog.
    expect(demoGuideReducer(state, { type: "start", input: START }).phase).toBe("joined");
  });

  it("shows the join notice right after the project is created, before the first step", () => {
    const before = demoGuideReducer(raw(), { type: "start-before-project" });
    const started = demoGuideReducer(before, { type: "start", input: START });
    expect(started.phase).toBe("joined");
    expect(started.projectId).toBe("cloud-1");
    expect(started.memberName).toBe("小饭团");
    // The demo member first appears under the same nickname: dismissing the notice enters the board tour.
    expect(demoGuideReducer(started, { type: "joined-confirmed" }).phase).toBe("tour-board");
  });

  it("says a failure once instead of on every poll", () => {
    const failed = demoGuideReducer(
      run(started(), [{ type: "task-opened" }, { type: "task-continued", prefill: "接着写" }, { type: "composer-sent" }]),
      { type: "fail", reason: "协助请求没有发出去。" }
    );
    // Every poll reads the same failed result: the same reason does not produce a new object, so the interface is
    // not redrawn.
    expect(demoGuideReducer(failed, { type: "fail", reason: "协助请求没有发出去。" })).toBe(failed);
    expect(demoGuideReducer(failed, { type: "fail", reason: "另一个原因" }).error).toBe("另一个原因");
  });

  it("gives each prefill a new nonce so the composer is filled once per step", () => {
    const first = run(started(), [{ type: "task-opened" }, { type: "task-continued", prefill: "第一句" }]);
    expect(first.prefill?.nonce).toBe(1);
    // The next line only comes once the first step is done: the ask step's line is a new one.
    const asked = demoGuideReducer({ ...first, phase: "reply-done" }, { type: "next", prefill: "第二句" });
    expect(asked.prefill).toMatchObject({ text: "第二句", nonce: 2 });
  });

  it("goes back one screen at a time, not one step at a time", () => {
    // Before the project: the six screens go back one screen at a time, and backing out of the intro screen goes no
    // further.
    let before = demoGuideReducer(raw(), { type: "start-before-project" });
    before = run(before, [{ type: "next" }, { type: "next" }, { type: "next" }]);
    expect(before.phase).toBe("collab");
    expect(demoGuideReducer(before, { type: "back" }).phase).toBe("folder");
    const intro = run(before, [{ type: "back" }, { type: "back" }, { type: "back" }]);
    expect(intro.phase).toBe("intro");
    // Already on the first screen: pressing again moves nothing.
    expect(demoGuideReducer(intro, { type: "back" })).toBe(intro);
  });

  it("refuses to go back once a step has actually happened", () => {
    // The first step has its reply, the second its result, and the third is already running on this machine: none
    // of these screens has a back.
    const replied = run(started(), FIRST_STEP);
    expect(replied.phase).toBe("reply-done");
    expect(demoGuideReducer(replied, { type: "back" })).toBe(replied);
    const askDone = atAskDone();
    expect(askDone.phase).toBe("ask-done");
    expect(demoGuideReducer(askDone, { type: "back" })).toBe(askDone);
    const running = run(atHelpDialog(), [{ type: "help-decided", allow: true }]);
    expect(running.phase).toBe("help-running");
    expect(demoGuideReducer(running, { type: "back" })).toBe(running);
  });

  it("backs the third step to the done screen of the asking step", () => {
    // The authorization dialog is already in the inbox: going back to "waiting for the request" would be found by
    // the next poll and pop up again, bouncing back and forth.
    expect(demoGuideReducer(atHelpDialog(), { type: "back" }).phase).toBe("ask-done");
    // The "waiting for the request" screen backs to the second step's done card: receiving assists is on by default,
    // so backing up need not ask the person to turn it on again.
    expect(demoGuideReducer(atHelpWaiting(), { type: "back" }).phase).toBe("ask-done");
  });

  it("refills the sentence when going back to a screen that asks for one", () => {
    // Backing to the first step's composer: the line is filled in again and the nonce keeps counting up.
    const waiting = run(started(), [{ type: "task-opened" }, { type: "task-continued", prefill: "第一句" }, { type: "composer-sent" }]);
    const back = demoGuideReducer(waiting, { type: "back", prefill: "第一句" });
    expect(back.phase).toBe("compose");
    expect(back.prefill?.text).toBe("第一句");
    expect(back.prefill?.nonce).toBe(2);
    // Backing to a read-only panel that needs no input: the prefill is cleared, so no old sentence stays in the state.
    const reader = demoGuideReducer(back, { type: "back" });
    expect(reader.phase).toBe("reader");
    expect(reader.prefill).toBeNull();
  });

  it("lands on the real entry of a step that was skipped instead of its done screen", () => {
    // Skipping the second step leaves it on "waiting for the demo member's request". Backing up from there should
    // show the composer that asks the demo member, not a "second step done" card — they never did it.
    const skipped = run(atAskCompose(), [{ type: "skip", prefill: ASK_SENTENCE }]);
    expect(skipped.phase).toBe("help-waiting");
    expect(skipped.skipped.ask).toBe(true);
    expect(demoGuideReducer(skipped, { type: "back" }).phase).toBe("ask-compose");
    // With the first step skipped as well, backing out of the second step's composer goes to the task row, not to a
    // "first step done" card.
    const bothSkipped = run(started(), [{ type: "skip", prefill: ASK_SENTENCE }]);
    expect(bothSkipped.phase).toBe("ask-compose");
    expect(bothSkipped.skipped.task).toBe(true);
    expect(demoGuideReducer(bothSkipped, { type: "back" }).phase).toBe("task-row");
  });

  it("scans again when the person goes back to the link-session step", () => {
    // The "linked session" stop is scanned and the walk has moved on when the person presses "Back": the dialog
    // reopens and scans again, so the scan progress has to go back to "scanning" rather than keep the previous count
    // and make the button clickable on entry.
    const scanned = run(touring(), [
      { type: "next" },
      { type: "next" },
      { type: "next" },
      { type: "scan-settled", count: 7 },
      { type: "next" }
    ]);
    expect(scanned.phase).toBe("tour-new-task");
    const back = demoGuideReducer(scanned, { type: "back" });
    expect(back.phase).toBe("tour-associate-pick");
    expect(back.scan).toEqual({ status: "scanning", count: 0 });
    expect(demoGuideReducer(back, { type: "next" })).toBe(back);
    // Scanning again on the way back, the board judges by the authorization state at that moment: authorized scans
    // straight away, unauthorized falls back to the curtain.
    const relocked = demoGuideReducer(back, { type: "scan-locked" });
    expect(relocked.scan).toEqual({ status: "locked", count: 0 });
  });

  it("stops treating a step as skipped once it is really done again", () => {
    // The second step was skipped, then backed into and actually done: the completion dialog has to count it as done.
    const skipped = run(atAskCompose(), [{ type: "skip", prefill: ASK_SENTENCE }]);
    const redone = run(skipped, [
      { type: "back" },
      { type: "ask-sent", requestId: "req-1", threadId: "thread-1" },
      { type: "assist-delivered" },
      { type: "agent-settled" }
    ]);
    expect(redone.phase).toBe("ask-done");
    expect(redone.done.ask).toBe(true);
    expect(redone.skipped.ask).toBe(false);
  });
});

/** A minimal in-memory storage: whether the exit flag survives a restart is only about storage, so localStorage
 * need not be real. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key: string) => items.get(key) ?? null,
    key: (index: number) => Array.from(items.keys())[index] ?? null,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: string) => {
      items.set(key, String(value));
    }
  } as Storage;
}

describe("leaving the walkthrough once is enough", () => {
  it("records the exit on this machine and never clears it by itself", () => {
    const storage = memoryStorage();
    expect(readDemoGuideDone(storage)).toBe(false);
    markDemoGuideDone(storage);
    // A different "process" reads the same storage: after exiting there is no more guiding, and a restart is not a
    // fresh start.
    expect(readDemoGuideDone(storage)).toBe(true);
    markDemoGuideDone(storage);
    expect(readDemoGuideDone(storage)).toBe(true);
    // Only tests and a self-service reset clear it.
    clearDemoGuideDone(storage);
    expect(readDemoGuideDone(storage)).toBe(false);
  });

  it("treats an unreadable storage as not yet exited instead of blocking new projects", () => {
    const broken = {
      getItem: () => {
        throw new Error("quota");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("quota");
      }
    } as unknown as Storage;
    expect(readDemoGuideDone(broken)).toBe(false);
    // Being unable to write throws nothing: this run finishes as usual, and the price is at most one more guide next
    // time.
    expect(() => markDemoGuideDone(broken)).not.toThrow();
    expect(() => clearDemoGuideDone(broken)).not.toThrow();
  });
});

describe("a walkthrough that ended stays ended on this machine", () => {
  let storage: Storage;

  beforeEach(() => {
    storage = memoryStorage();
    resetDemoGuideStore();
    setDemoGuideStorageForTest(storage);
  });

  afterEach(() => {
    resetDemoGuideStore();
  });

  it("records the exit at any moment, even before the project exists", async () => {
    dispatchDemoGuide({ type: "start-before-project" });
    expect(getDemoGuideState().status).toBe("active");
    // Exiting before the project exists: the cloud has no project to record, so only this machine can write the flag.
    expect(readDemoGuideDone(storage)).toBe(false);
    await endDemoGuide("exited");
    expect(getDemoGuideState().status).toBe("ended");
    expect(readDemoGuideDone(storage)).toBe(true);
  });

  it("records skipping and finishing the same way as exiting", async () => {
    dispatchDemoGuide({ type: "start-before-project" });
    dispatchDemoGuide({ type: "next" });
    await endDemoGuide("skipped");
    expect(readDemoGuideDone(storage)).toBe(true);
  });

  it("treats closing the new-project dialog as nothing to remember", () => {
    dispatchDemoGuide({ type: "start-before-project" });
    // Closing the dialog only puts the overlay away: no project was created and nobody said they did not want it, so
    // it can guide again later.
    dismissDemoGuideBeforeProject();
    expect(getDemoGuideState().status).toBe("ended");
    expect(readDemoGuideDone(storage)).toBe(false);
  });

  it("refuses to start another walkthrough once this machine left one", () => {
    markDemoGuideDone(storage);
    startDemoGuideBeforeProject();
    expect(getDemoGuideState().status).toBe("ended");
  });
});

describe("accepting assistance needs no screen of its own", () => {
  it("goes from the asking step straight to waiting for the request", () => {
    const state = started();
    const waiting = demoGuideReducer({ ...state, phase: "ask-done" }, { type: "next" });
    expect(waiting.phase).toBe("help-waiting");
    expect(waiting.status).toBe("active");
    // No "go to project settings" screen in between: the third step is only waiting for the request, the
    // authorization dialog, execution and the result.
    expect(demoGuideStepNumberOf(waiting.phase)).toBe(3);
  });
});

describe("skipping a step", () => {
  const untouched = { task: false, ask: false, help: false };

  it("stops the running Agent when the skipped screen had one working", () => {
    // The first step waits for a reply and the second for a result: skipping either screen has to stop that turn, or
    // content keeps being written into the conversation.
    for (const phase of ["reply-waiting", "ask-waiting"] as const) {
      expect(demoGuideSkipStopsTurn(phase, untouched, { ...untouched, task: true }), phase).toBe(true);
      expect(demoGuideSkipStopsTurn(phase, untouched, { ...untouched, ask: true }), phase).toBe(true);
    }
  });

  it("leaves the Agent alone on screens with nothing running", () => {
    // Merely a line prefilled into the composer (`compose`, `ask-compose` — the latter has the guide send the request
    // itself, with no agent running on this machine), already done (`reply-done` / `ask-done`), and the third step
    // running on the other person's machine (`help-running`) must not stop this machine's turn.
    for (const phase of ["compose", "ask-compose", "reply-done", "ask-done", "help-running", "help-dialog", "tour-board"] as const) {
      expect(demoGuideSkipStopsTurn(phase, untouched, { ...untouched, ask: true }), phase).toBe(false);
    }
  });

  it("does nothing when no step was skipped", () => {
    expect(demoGuideSkipStopsTurn("reply-waiting", untouched, untouched)).toBe(false);
    // Completing a step also clears the skipped flag, but that is not a skip: a flag going from set to unset must not
    // trigger a stop either.
    expect(demoGuideSkipStopsTurn("reply-waiting", { ...untouched, task: true }, untouched)).toBe(false);
  });
});

describe("the asking step once the cloud replays the result", () => {
  it("keeps the scripted copy the cloud sent with the demo", () => {
    // The scripted copy the cloud sends has to reach the interface through here: miss it and the cards keep saying
    // the fallback text.
    const copy = {
      taskTitle: "季度复盘会",
      taskNext: "写一段复盘通知",
      askSentence: "查一下上次复盘会的出席人数",
      helpSentence: "确认 Node 版本"
    };
    resetDemoGuideStore();
    startDemoGuide({ ...START, copy, client: {} as never });
    expect(getDemoGuideState().copy).toEqual(copy);
    resetDemoGuideStore();
  });

  it("remembers which task the request was sent from and counts each attempt", () => {
    const waiting = demoGuideReducer(atAskCompose(), {
      type: "ask-sent",
      requestId: "req-7",
      threadId: "thread-7",
      sourceTask: "chat-7"
    });
    expect(waiting.askSourceTask).toBe("chat-7");
    // The first send is attempt 1; sending again gives a new number, and the earlier investigations no longer count
    // as this attempt.
    expect(waiting.askAttempt).toBe(1);
    const resent = demoGuideReducer({ ...atAskCompose(), askAttempt: 1 }, {
      type: "ask-sent",
      requestId: "req-8",
      threadId: "thread-8",
      sourceTask: "chat-7"
    });
    expect(resent.askAttempt).toBe(2);
    // With no task id carried, nothing recorded is cleared away: a request created on retry still goes back to the
    // same task.
    expect(demoGuideReducer(atAskCompose(), { type: "ask-sent", requestId: "req-9", threadId: "thread-9" }).askSourceTask).toBeNull();
  });

  it("starts a fresh attempt when the person retries the asking step", () => {
    const waiting = demoGuideReducer(atAskCompose(), {
      type: "ask-sent",
      requestId: "req-1",
      threadId: "thread-1",
      sourceTask: "chat-7"
    });
    const failed = demoGuideReducer(waiting, { type: "fail", reason: "协助请求没有发出去。" });
    const retried = demoGuideReducer(failed, { type: "retry" });
    // A retry only puts the error away: the attempt becomes new once a new request exists, and the task stays the same.
    expect(retried.error).toBeNull();
    expect(retried.phase).toBe("ask-waiting");
    expect(retried.askAttempt).toBe(1);
    expect(retried.askSourceTask).toBe("chat-7");
    const resent = demoGuideReducer(retried, { type: "ask-sent", requestId: "req-2", threadId: "thread-2" });
    expect(resent.askAttempt).toBe(2);
    expect(resent.askRequestId).toBe("req-2");
    expect(resent.askDelivered).toBe(false);
    expect(resent.askSourceTask).toBe("chat-7");
  });

  it("fills the sentence again after the guide opens that task", () => {
    // Entering the second step opens that task first: switching tasks pulls the already filled line back, so it is
    // filled again after the switch.
    const asking = demoGuideReducer(atAskCompose(), { type: "refill" });
    expect(asking.phase).toBe("ask-compose");
    expect(asking.prefill?.text).toBe(ASK_SENTENCE);
    expect(asking.prefill?.nonce).toBeGreaterThan(atAskCompose().prefill?.nonce ?? 0);
    // Once it is sent (waiting for the result) nothing more is pushed into the composer.
    const waiting = demoGuideReducer(atAskCompose(), { type: "ask-sent", requestId: "req-1", threadId: "thread-1" });
    expect(demoGuideReducer(waiting, { type: "refill" })).toBe(waiting);
  });

  it("does not repeat a delivery it has already recorded", () => {
    const delivered = demoGuideReducer(
      demoGuideReducer(atAskCompose(), { type: "ask-sent", requestId: "req-1", threadId: "thread-1" }),
      { type: "assist-delivered" }
    );
    expect(delivered.askDelivered).toBe(true);
    // Every poll reads the same delivered request: the state object is not replaced, so subscribers need not redraw.
    expect(demoGuideReducer(delivered, { type: "assist-delivered" })).toBe(delivered);
  });

  it("closes the step on the idle fallback only once the result is in the task", () => {
    const waiting = demoGuideReducer(atAskCompose(), { type: "ask-sent", requestId: "req-1", threadId: "thread-1" });
    // The result is not back yet: the fallback cannot count this step as done either.
    expect(demoGuideReducer(waiting, { type: "assist-settled" }).phase).toBe("ask-waiting");

    const delivered = demoGuideReducer(waiting, { type: "assist-delivered" });
    const done = demoGuideReducer(delivered, { type: "assist-settled" });
    // After delivery there may be no turn left to wait for: a few idle seconds wrap it up.
    expect(done.phase).toBe("ask-done");
    expect(done.done.ask).toBe(true);
    expect(done.prefill).toBeNull();
    // On any other screen it does nothing: after the third step or completion this event must not move backwards.
    expect(demoGuideReducer(atHelpWaiting(), { type: "assist-settled" }).phase).toBe("help-waiting");
  });
});
