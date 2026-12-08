/**
 * Sends the request for the second step of the onboarding guide: the first send and the retry share one path.
 *
 * This step no longer goes through the user's Agent and the `memmy-project` CLI: once the sentence is sent it
 * calls the local API directly to create an assist request, the cloud swaps the content for the script and
 * replays the result, and the result returns to that task through `sourceTask` so the user's Agent can take
 * another turn. Both call sites (the send in the task input box and the retry on the card) go through
 * {@link startDemoGuideAsk}, so the rules for which task to attach to and for cancelling the previous request
 * are written once.
 */
import type { CollabClient } from "../api/collab-client.js";
import { dispatchDemoGuide, getDemoGuideState } from "./collab-demo-guide-store.js";

/** The request is still in progress: it has no result yet and is not finished either. */
export function demoAskStatusIsOpen(status: string | undefined): boolean {
  return status === "pending" || status === "running" || status === "confirm";
}

/**
 * Page capabilities the second step of the guide relies on.
 *
 * The guide does not know which page the UI is on, and it should not assemble the whole new-task flow itself:
 * the app root (`app-frame`) registers them, and both the send in the task input box and the retry on the
 * card read them from here.
 */
export interface DemoAskSurface {
  /**
   * Opens a task and does nothing when already on it: the input box, the request card and the result all have
   * to live inside it.
   *
   * @returns true when the task actually changed: switching tasks takes back the sentence already typed in,
   * so the caller fills it in again.
   */
  openTask(chatId: string): Promise<boolean> | boolean;
  /** Opens a new-task draft in the demo project: when step one is skipped, step two has no task to attach to. */
  openDraft(localProjectId: string): void;
  /**
   * Creates a task in the demo project (the first message is that sentence, and so is the title) and opens it.
   *
   * @returns the session id of the new task, or null when it cannot be created.
   */
  createTask(input: { localProjectId: string; text: string }): Promise<string | null>;
}

/**
 * Registered page capabilities. Two app shells can exist at once (the keep-alive mount renders the root as
 * well), so they are kept as a stack: the one registered last is closest to the UI the user is looking at,
 * and unsubscribing only removes itself.
 */
const surfaces: DemoAskSurface[] = [];

/** Registers page capabilities and returns an unsubscribe function. */
export function registerDemoAskSurface(surface: DemoAskSurface): () => void {
  surfaces.push(surface);
  return () => {
    const index = surfaces.indexOf(surface);
    if (index >= 0) surfaces.splice(index, 1);
  };
}

function currentSurface(): DemoAskSurface | null {
  return surfaces[surfaces.length - 1] ?? null;
}

/**
 * Opens the task that sends that sentence when entering step two.
 *
 * When step one ran, its task is used and nothing happens when already on it; when step one was skipped there
 * is no task yet, so a new-task draft belonging to the demo project is opened first and the task is really
 * created on send.
 *
 * @returns true when the page changed, either to another task or to another draft.
 */
export async function openDemoAskTask(input: { taskChatId: string | null; localProjectId: string | null }): Promise<boolean> {
  const surface = currentSurface();
  if (!surface) return false;
  if (input.taskChatId) return Boolean(await surface.openTask(input.taskChatId));
  if (!input.localProjectId) return false;
  surface.openDraft(input.localProjectId);
  return true;
}

export interface StartDemoGuideAskInput {
  client: CollabClient;
    /**
   * The sentence from the input box: the title and the item of the request, which the cloud swaps for the
   * script.
   */
  sentence: string;
    /**
   * The message on the card when the request fails, supplied by the caller in the current language.
   */
  failureReason: string;
}

/** Blocks repeated clicks while starting: a double click must not create two requests in the cloud. */
let starting = false;

/**
 * Sends the request of the second step.
 *
 * The steps: settle which task to attach to (the one from step one, or the newly opened one), cancel the
 * previous request still running, create a request carrying `sourceTask`, then record it in the guide state
 * and wait for the result. On failure the reason goes to the card (a failure message plus the retry action),
 * the task already settled stays recorded, and a retry does not need to create another one.
 *
 * @returns whether the request was created.
 */
export async function startDemoGuideAsk(input: StartDemoGuideAskInput): Promise<boolean> {
  if (starting) return false;
  const state = getDemoGuideState();
  if (state.status !== "active") return false;
  if (state.phase !== "ask-compose" && state.phase !== "ask-waiting") return false;
  if (!state.projectId || !state.memberUserId) return false;
  starting = true;
  try {
    const surface = currentSurface();
    // A retry reuses the task recorded last time; the first send uses the one left by step one. Both are
    // empty when step one was skipped, so a task is created below.
    let sourceTask = state.askSourceTask ?? state.taskChatId;
    if (!sourceTask) {
      if (!state.localProjectId || !surface) {
        dispatchDemoGuide({ type: "fail", reason: input.failureReason });
        return false;
      }
      sourceTask = await surface.createTask({ localProjectId: state.localProjectId, text: input.sentence });
      if (!sourceTask) {
        dispatchDemoGuide({ type: "fail", reason: input.failureReason });
        return false;
      }
      // Record the task in the state first: when creating the request fails, the retry still has to attach
      // to this task instead of opening another one.
      dispatchDemoGuide({ type: "ask-task", chatId: sourceTask });
    } else {
      // When already on another task, open it: the card and the result both live in this task.
      await surface?.openTask(sourceTask);
    }
    // The previous request may still be running and the cloud allows only one at a time, so cancel it first.
    // If cancelling fails we carry on anyway: the new request is rejected under the existing assist-once
    // rule and the card then reports that this step did not finish.
    await cancelDemoAskRequest(input.client, state.projectId, state.memberUserId);
    try {
      const created = await input.client.createAssistRequest({
        project: state.projectId,
        member: state.memberUserId,
        title: input.sentence,
        items: [input.sentence],
        sourceTask
      });
      dispatchDemoGuide({
        type: "ask-sent",
        requestId: created.request.id,
        threadId: created.threadId,
        sourceTask
      });
      return true;
    } catch {
      dispatchDemoGuide({ type: "fail", reason: input.failureReason });
      return false;
    }
  } finally {
    starting = false;
  }
}

/**
 * Cancels the assist request already sent by step two.
 *
 * Returning false means it was not cancelled, because it already ran, the local API is unreachable, or the
 * cloud refuses the cancellation: the UI then has to say it has already been sent and must not treat it as
 * cancelled. Having created no request at all also counts as a successful withdrawal, since nothing is left
 * in the cloud.
 */
export async function cancelDemoAskRequest(
  client: CollabClient,
  projectId: string,
  memberUserId: string
): Promise<boolean> {
  let requestId: string;
  try {
    const listing = await client.assistThreads(projectId);
    // Cancel the one still in progress: earlier ones (cancelled, or failed last time) are finished and need
    // no cancellation.
    const open = listing.threads.find((item) => (
      item.requester.mine && item.executor.userId === memberUserId && demoAskStatusIsOpen(item.requests[0]?.status)
    ));
    const latest = open?.requests[0];
    if (!latest) return true;
    requestId = latest.id;
  } catch {
    // Reading fails, so we cannot tell where it got to: treat it as not cancelled and let the user know it
    // may already have been sent.
    return false;
  }
  try {
    await client.cancelAssist(requestId);
    return true;
  } catch {
    return false;
  }
}

/** For previews and tests: clears the registered page capabilities. */
export function resetDemoAskSurfaceForTest(): void {
  surfaces.length = 0;
  starting = false;
}
