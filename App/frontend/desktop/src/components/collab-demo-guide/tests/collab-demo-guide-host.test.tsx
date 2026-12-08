// @vitest-environment happy-dom

/**
 * Two hard requirements on the guide host:
 *
 * - Authorization has to be clicked by the person: when a request has arrived but is not handled yet, the card
 *   waits there and never allows it on their behalf.
 * - A failure has to be stated: only when the second step's turn has ended and the time limit has passed with no
 *   request in sight, or that request really was refused or failed, does the screen switch to "this step is not
 *   finished"; while the agent is still running it is never called a failure, and a request that shows up later no
 *   longer sticks on the failure card.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CollabClient } from "../../../api/collab-client.js";
import { DEMO_GUIDE_COPY_FALLBACK, type DemoGuideState } from "../../../app/collab-demo-guide-store.js";
import {
  dispatchDemoGuide,
  getDemoGuideState,
  resetDemoGuideStore,
  setDemoGuideStateForTest
} from "../../../app/collab-demo-guide-store.js";
import { registerDemoAskSurface, resetDemoAskSurfaceForTest } from "../../../app/collab-demo-ask.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { CollabDemoGuideHost } from "../collab-demo-guide-host.js";

const store = vi.hoisted(() => ({ loadCollabProjects: vi.fn() }));

vi.mock("../../../app/collab-projects-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../app/collab-projects-store.js")>();
  return { ...actual, loadCollabProjects: store.loadCollabProjects };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MEMBER = { userId: "9001", name: "小饭团", mine: false };
const ME = { userId: "1", name: "孙起", mine: true };

/** A state starting from "the step the guide is on": the project id and the local project id are both fixed. */
function demoState(phase: DemoGuideState["phase"], overrides: Partial<DemoGuideState> = {}): DemoGuideState {
  return {
    status: "active",
    phase,
    projectId: "cloud-1",
    localProjectId: "local-1",
    memberUserId: "9001",
    memberName: "小饭团",
    copy: DEMO_GUIDE_COPY_FALLBACK,
error: null,
    done: { task: false, ask: false, help: false },
    skipped: { task: false, ask: false, help: false },
    taskChatId: "chat-1",
    askSeen: true,
    askSourceTask: "chat-1",
    askAttempt: 1,
    askRequestId: "req-1",
    askThreadId: "thread-ask",
    askDelivered: false,
    scan: { status: "done", count: 0 },
    prefill: null,
    endReason: null,
    cloudEnded: false,
    ...overrides
  };
}

/**
 * The second step: the investigation behind the request the guide sent itself.
 *
 * `deliveredAt` is the time the result was sent back to the task: without it there is only a finished result that
 * has not been delivered yet.
 */
function askThread(
  status: "pending" | "running" | "done" | "failed" | "stopped" | "cancelled",
  options: { requestId?: string; threadId?: string; deliveredAt?: string | null } = {}
) {
  return {
    threadId: options.threadId ?? "thread-ask",
    requester: ME,
    executor: MEMBER,
    projectId: "cloud-1",
    title: "查一下上次分享会来了多少人",
    updatedAt: "2026-11-14T07:00:00.000Z",
    requests: [{
      id: options.requestId ?? "req-1",
      status,
      title: "查一下上次分享会来了多少人",
      deliveredAt: options.deliveredAt ?? null
    }]
  };
}

/** The response for opening one investigation: `readAskOutcome` identifies this attempt's request by it. */
function askDetail(status: Parameters<typeof askThread>[0], options: Parameters<typeof askThread>[1] = {}) {
  return { thread: askThread(status, options), serverTime: null };
}

/** The third step: a request sent by the demo member for me to execute. */
function helpThread(status: "pending" | "running" | "done" | "failed", failure?: string) {
  return {
    threadId: "thread-help",
    requester: MEMBER,
    executor: ME,
    projectId: "cloud-1",
    title: "确认这台电脑的系统版本",
    updatedAt: "2026-11-14T07:00:00.000Z",
    requests: [{ id: "req-2", status, title: "确认这台电脑的系统版本", ...(failure ? { failure } : {}) }]
  };
}

function client(overrides: Partial<CollabClient>): CollabClient {
  return {
    assistThreads: vi.fn().mockResolvedValue({ threads: [], maxThreads: 20 }),
    assistInbox: vi.fn().mockResolvedValue({ requests: [] }),
    ...overrides
  } as unknown as CollabClient;
}

/** Mounts a `data-demo-guide` anchor on the page at a fixed position: happy-dom cannot measure layout, so the box
 * has to be given. */
function stubAnchor(name: string, box: { left: number; top: number; width: number; height: number }): void {
  const element = document.createElement("button");
  element.setAttribute("data-demo-guide", name);
  element.getBoundingClientRect = (() => ({
    ...box,
    x: box.left,
    y: box.top,
    right: box.left + box.width,
    bottom: box.top + box.height,
    toJSON: () => box
  })) as unknown as typeof element.getBoundingClientRect;
  document.body.append(element);
}

describe("the demo guide host", () => {
  let container: HTMLDivElement;
  let root: Root;
  let unregisterSurface: (() => void) | null = null;

  async function mount(
    collab: CollabClient,
    state: DemoGuideState,
    options: {
      route?: string;
      openBoard?: (localProjectId: string) => void;
      openTaskPage?: () => void;
      onNotice?: (message: string) => void;
      /** Page capabilities the guide's second step needs: open a task, open a new task draft in the demo project. */
      surface?: { openTask?: () => void; openDraft?: () => void; createTask?: () => Promise<string | null> };
    } = {}
  ): Promise<void> {
    // Each mount replaces the registration: the previous test case's unregister handle must not leak into the next one.
    unregisterSurface = registerDemoAskSurface({
      openTask: options.surface?.openTask ?? vi.fn(),
      openDraft: options.surface?.openDraft ?? vi.fn(),
      createTask: options.surface?.createTask ?? (async () => null)
    });
    setDemoGuideStateForTest(state, collab);
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabDemoGuideHost
            collab={collab}
            route={options.route ?? "/main"}
            boardProjectId={null}
            openBoard={options.openBoard ?? vi.fn()}
            openTaskPage={options.openTaskPage ?? vi.fn()}
            onNotice={options.onNotice ?? vi.fn()}
          />
        </I18nProvider>
      );
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetDemoGuideStore();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    unregisterSurface?.();
    unregisterSurface = null;
    resetDemoAskSurfaceForTest();
    container.remove();
    for (const element of Array.from(document.querySelectorAll("[data-demo-guide]"))) element.remove();
    resetDemoGuideStore();
    vi.useRealTimers();
  });

  it("reads the request the guide sent, not the latest one in the project", async () => {
    // The guide creates the request itself and its id is known: only that one counts, so withdrawn or finished ones
    // are not taken as this attempt's result.
    const assistThread = vi.fn().mockResolvedValue(askDetail("running", { requestId: "req-9", threadId: "thread-9" }));
    const collab = client({ assistThread });
    await mount(collab, demoState("ask-waiting", { askRequestId: "req-9", askThreadId: "thread-9" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(assistThread).toHaveBeenCalledWith("cloud-1", "thread-9");
    // Still running: it can be neither a delivered result nor an error.
    expect(getDemoGuideState().error).toBeNull();
    expect(getDemoGuideState().askDelivered).toBe(false);
  });

  it("counts a rejected request as a step that did not finish", async () => {
    const assistThread = vi.fn().mockResolvedValue(askDetail("pending"));
    const collab = client({ assistThread });
    await mount(collab, demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    // Only a request that is still running: it cannot be taken as a result already delivered.
    expect(getDemoGuideState().error).toBeNull();
    expect(getDemoGuideState().askDelivered).toBe(false);

    assistThread.mockResolvedValue(askDetail("failed"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().error).toBe("协助请求没有发出去。");
    expect(getDemoGuideState().done.ask).toBe(false);
  });

  it("fails the step when the request it sent has disappeared", async () => {
    // The request was deleted in the cloud (the demo ended, a cleanup): this step has nothing left to wait for and
    // must not stay on "sent".
    const assistThread = vi.fn().mockResolvedValue(askDetail("running", { requestId: "req-other" }));
    await mount(client({ assistThread }), demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().error).toBe("协助请求没有发出去。");
  });

  it("waits for the person to allow the request instead of allowing it for her", async () => {
    const threads = { threads: [helpThread("pending")], maxThreads: 20 };
    const collab = client({ assistThreads: vi.fn().mockResolvedValue(threads) });
    await mount(collab, demoState("help-dialog"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    // The request arrived but is not handled yet: the card stays on the "your call" step and does not click allow
    // for the person.
    expect(getDemoGuideState().phase).toBe("help-dialog");

    threads.threads = [helpThread("running")];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().phase).toBe("help-running");
  });

  it("says the assist failed rather than finished", async () => {
    const collab = client({
      assistThreads: vi.fn().mockResolvedValue({ threads: [helpThread("failed", "Agent 没有完成这次执行")], maxThreads: 20 })
    });
    await mount(collab, demoState("help-running"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().phase).toBe("help-running");
    expect(getDemoGuideState().error).toBe("Agent 没有完成这次执行");
    expect(getDemoGuideState().done.help).toBe(false);
  });

  it("opens the walkthrough on the board with the join card and waits for the person", async () => {
    // The joining screen uses the board's mask: the highlight wraps the member chip and the card beside it says the
    // demo member joins this time.
    stubAnchor("board-members", { left: 640, top: 48, width: 72, height: 26 });
    await mount(client({}), demoState("joined"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(document.querySelector("[data-demo-join]")).toBeNull();
    expect(document.querySelector("[data-demo-mask]")).not.toBeNull();
    expect(document.body.textContent).toContain("项目里还没有其他成员。这次先由我加入项目，带你完成一次协作。");
    expect(document.body.textContent).not.toContain("跳过这一步");
    expect(getDemoGuideState().phase).toBe("joined");

    const start = Array.from(document.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === "继续");
    await act(async () => start?.click());
    // Pressing it enters the board tour first, and the first step's overlay only appears then.
    expect(getDemoGuideState().phase).toBe("tour-board");
  });

  it("skips the join entry when the dialog does not show the join button", async () => {
    // In API Key mode there is no "join project": the bubble must not point at nothing, so it goes straight to
    // "create project".
    await mount(client({}), demoState("join-entry"));
    expect(getDemoGuideState().phase).toBe("create-project");
  });

  it("stays on the join entry while the join button is on screen", async () => {
    stubAnchor("create-join", { left: 320, top: 620, width: 88, height: 30 });
    await mount(client({}), demoState("join-entry"));
    expect(getDemoGuideState().phase).toBe("join-entry");
  });

  it("stays on the board for the whole tour and never pulls the page around", async () => {
    const openBoard = vi.fn();
    const openTaskPage = vi.fn();
    await mount(client({}), demoState("tour-new-task"), { openBoard, openTaskPage, route: "/collab", boardProjectId: "local-1" });
    // The tour stays on the same board throughout: no page change, and the conversation page is not pulled back.
    expect(openBoard).not.toHaveBeenCalled();
    expect(openTaskPage).not.toHaveBeenCalled();
  });

  it("opens the task the first step created when the asking screen starts", async () => {
    // The second step's composer, request card and result all have to be in the first step's task: switching the
    // route is not enough, the task has to really be opened.
    const openTask = vi.fn();
    const openDraft = vi.fn();
    await mount(client({}), demoState("ask-compose", { taskChatId: "chat-7" }), {
      route: "/collab",
      surface: { openTask, openDraft }
    });
    expect(openTask).toHaveBeenCalledWith("chat-7");
    expect(openDraft).not.toHaveBeenCalled();
  });

  it("opens a draft in the demo project when the first step was skipped", async () => {
    // No task exists yet: do not hang it on whatever task the user had open, but open a new task draft in the demo
    // project.
    const openTask = vi.fn();
    const openDraft = vi.fn();
    await mount(client({}), demoState("ask-compose", { taskChatId: null, skipped: { task: true, ask: false, help: false } }), {
      route: "/main",
      surface: { openTask, openDraft }
    });
    expect(openDraft).toHaveBeenCalledWith("local-1");
    expect(openTask).not.toHaveBeenCalled();
  });

  it("drops back on the board once the completion dialog is closed", async () => {
    const openBoard = vi.fn();
    await mount(client({}), demoState("complete", { status: "complete", done: { task: true, ask: true, help: true } }), { openBoard });
    const finish = Array.from(document.querySelectorAll("button")).find((entry) => entry.textContent?.trim() === "完成");
    await act(async () => finish?.click());
    // The third step is completed on the task page: closing the completion dialog goes back to this project's board,
    // with both records still in sight.
    expect(openBoard).toHaveBeenCalledWith("local-1");
    expect(getDemoGuideState().status).toBe("ended");
  });

  it("rereads the project list the moment the demo ends", async () => {
    const collab = client({});
    await mount(collab, demoState("help-done"));
    store.loadCollabProjects.mockClear();

    await act(async () => {
      dispatchDemoGuide({ type: "end", reason: "exited" });
    });
    // Member count and task list do not wait for the next poll: the list is read again as soon as the overlay closes.
    expect(store.loadCollabProjects).toHaveBeenCalledWith(collab);
  });

  it("cancels the request it already sent when the person goes back", async () => {
    // The second step is already sent: without withdrawing it the demo member would run it anyway, and a resend would
    // run it twice.
    const cancelAssist = vi.fn().mockResolvedValue({ id: "req-1", status: "cancelled" });
    const collab = client({
      assistThreads: vi.fn().mockResolvedValue({ threads: [askThread("pending")] }),
      cancelAssist
    });
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    const back = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "上一步");
    expect(back).toBeTruthy();
    await act(async () => {
      back?.click();
      await Promise.resolve();
    });

    expect(getDemoGuideState().phase).toBe("ask-compose");
    expect(cancelAssist).toHaveBeenCalledWith("req-1");
  });

  it("keeps receiving on when the person goes back out of the third step", async () => {
    // "Receive assist requests" is on by default: backing out must not turn it off, which would break the person's
    // own setting.
    const setAssistReceiving = vi.fn().mockResolvedValue({ enabled: true });
    const collab = client({ setAssistReceiving });
    stubAnchor("board-main", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("help-waiting"));
    // Wait for the overlay to measure the anchor and draw the card (on a real machine this is recomputed every frame).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    const back = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "上一步");
    await act(async () => {
      back?.click();
      await Promise.resolve();
    });

    expect(getDemoGuideState().phase).toBe("ask-done");
    // Fill in only, never turn off: no `false` may be written on the way back.
    expect(setAssistReceiving).not.toHaveBeenCalledWith("cloud-1", false);
  });

  it("refills the sentence when the person backs into the first step's composer", async () => {
    await mount(client({}), demoState("reply-waiting"));
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const back = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "上一步");
    await act(async () => {
      back?.click();
    });
    // Back at the composer, the line is filled in again (with a new nonce, which is how the composer knows to fill it
    // once more).
    expect(getDemoGuideState().phase).toBe("compose");
    expect(getDemoGuideState().prefill?.text).toContain("接着");
    expect(getDemoGuideState().prefill?.nonce).toBeGreaterThan(0);
  });

  it("goes back to the page the previous screen lives on", async () => {
    // The "waiting for the demo member's request" screen is on the board, and the screen before it is the second
    // step's result ("assist request delivered"), which lives in the task. Without jumping back, the `conversation`
    // anchor does not exist on the board at all and the overlay goes blank (which looks like the guide disappeared).
    const openTaskPage = vi.fn();
    const openBoard = vi.fn();
    stubAnchor("board-main", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(client({}), demoState("help-waiting"), { route: "/collab", openTaskPage, openBoard });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    const back = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "上一步");
    await act(async () => {
      back?.click();
    });
    expect(getDemoGuideState().phase).toBe("ask-done");
    expect(openTaskPage).toHaveBeenCalledTimes(1);
    expect(openBoard).not.toHaveBeenCalled();
  });

  it("goes back to the board when the previous screen is the read panel", async () => {
    // The composer screen lives in the task, and the screen before it is the read-only panel of a member's task on
    // the project board: going back has to bring the board back first.
    const openBoard = vi.fn();
    const openTaskPage = vi.fn();
    stubAnchor("composer", { left: 300, top: 600, width: 800, height: 120 });
    stubAnchor("composer-send", { left: 1040, top: 660, width: 36, height: 36 });
    await mount(client({}), demoState("compose"), { route: "/main", openBoard, openTaskPage });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    const back = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "上一步");
    await act(async () => {
      back?.click();
    });
    expect(getDemoGuideState().phase).toBe("reader");
    expect(openBoard).toHaveBeenCalledWith("local-1");
    expect(openTaskPage).not.toHaveBeenCalled();
  });

  it("takes back the request when the person skips the asking step", async () => {
    // The cloud keeps replaying after this screen is skipped: without withdrawing it, that result still makes its own
    // way back into the task.
    const cancelAssist = vi.fn().mockResolvedValue({ id: "req-1", status: "cancelled" });
    const collab = client({
      assistThreads: vi.fn().mockResolvedValue({ threads: [askThread("running")] }),
      cancelAssist
    });
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    const skip = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "跳过这一步");
    expect(skip).toBeTruthy();
    await act(async () => {
      skip?.click();
      await Promise.resolve();
    });

    expect(getDemoGuideState().phase).toBe("help-waiting");
    expect(cancelAssist).toHaveBeenCalledWith("req-1");
  });

  it("says nothing when the skipped request could not be taken back", async () => {
    // Failing to withdraw (already finished, the local API unreachable) does not block the person either: they have
    // skipped, so no extra notice is owed.
    const onNotice = vi.fn();
    const collab = client({
      assistThreads: vi.fn().mockResolvedValue({ threads: [askThread("running")] }),
      cancelAssist: vi.fn().mockRejectedValue(new Error("boom"))
    });
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("ask-waiting"), { onNotice });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    const skip = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "跳过这一步");
    await act(async () => {
      skip?.click();
      await Promise.resolve();
    });
    expect(getDemoGuideState().phase).toBe("help-waiting");
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("sends a fresh request straight away when the person retries the asking step", async () => {
    // Running the agent again would only repeat the same stretch: a retry creates a fresh request and the result goes
    // back to the same task.
    const createAssistRequest = vi.fn().mockResolvedValue({ request: {}, threadId: "thread-new", text: "" });
    const collab = client({ createAssistRequest });
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("ask-waiting", { error: "协助请求没有发出去。" }));

    const retry = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "再试一次");
    expect(retry).toBeTruthy();
    await act(async () => {
      retry?.click();
      await Promise.resolve();
    });

    expect(createAssistRequest).toHaveBeenCalledWith({
      project: "cloud-1",
      member: "9001",
      title: "请小饭团查一下上次分享会一共来了多少人",
      items: ["请小饭团查一下上次分享会一共来了多少人"],
      sourceTask: "chat-1"
    });
    expect(getDemoGuideState().error).toBeNull();
    expect(getDemoGuideState().askAttempt).toBe(2);
  });

  it("retries the first send from the card when it did not go out", async () => {
    // A failed first send stays on the composer screen: the card offers "Try again", and pressing it sends once more
    // along the same path.
    const createAssistRequest = vi.fn().mockResolvedValue({ request: { id: "req-2" }, threadId: "thread-2", text: "" });
    const collab = client({ createAssistRequest });
    stubAnchor("composer", { left: 300, top: 600, width: 800, height: 120 });
    await mount(collab, demoState("ask-compose", {
      askSourceTask: "chat-1",
      askRequestId: null,
      askThreadId: null,
      error: "协助请求没有发出去。"
    }));

    const retry = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "再试一次");
    expect(retry).toBeTruthy();
    await act(async () => {
      retry?.click();
      await Promise.resolve();
    });
    expect(createAssistRequest).toHaveBeenCalledWith(expect.objectContaining({ sourceTask: "chat-1" }));
    expect(getDemoGuideState().phase).toBe("ask-waiting");
    expect(getDemoGuideState().askRequestId).toBe("req-2");
  });

  it("withdraws a request still hanging in running before it sends a fresh one", async () => {
    // On a timeout the previous request may still be open: the cloud does not allow a resend while it runs, so
    // withdraw first and create after.
    const order: string[] = [];
    const cancelAssist = vi.fn().mockImplementation(() => {
      order.push("cancel");
      return Promise.resolve({});
    });
    const createAssistRequest = vi.fn().mockImplementation(() => {
      order.push("create");
      return Promise.resolve({ request: {}, threadId: "thread-new", text: "" });
    });
    const collab = client({
      assistThreads: vi.fn().mockResolvedValue({ threads: [askThread("running", { requestId: "req-stuck" })] }),
      assistThread: vi.fn().mockResolvedValue(askDetail("running", { requestId: "req-1" })),
      cancelAssist,
      createAssistRequest
    });
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("ask-waiting"));
    // The request stays in running: once the limit passes, the card offers "Try again".
    await act(async () => {
      await vi.advanceTimersByTimeAsync(63_000);
    });
    expect(getDemoGuideState().error).toBe("等了太久还没有结果。");

    const retry = Array.from(document.querySelectorAll("button"))
      .find((entry) => entry.textContent?.trim() === "再试一次");
    await act(async () => {
      retry?.click();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(cancelAssist).toHaveBeenCalledWith("req-stuck");
    expect(order).toEqual(["cancel", "create"]);
  });

  it("treats a request that was stopped without the guide as unfinished", async () => {
    const assistThread = vi.fn().mockResolvedValue(askDetail("running"));
    const collab = client({ assistThread });
    await mount(collab, demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().askSeen).toBe(true);

    // Not withdrawn by the guide but stopped on its own: this step really did not get done, so "Try again" is offered.
    assistThread.mockResolvedValue(askDetail("stopped"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().error).toBe("这次请求已经停止，没有拿到结果。");
  });

  it("gives up when this attempt's request never finishes", async () => {
    const assistThread = vi.fn().mockResolvedValue(askDetail("running"));
    const collab = client({ assistThread });
    await mount(collab, demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    // A replay usually finishes within a dozen seconds: one that never finishes is not waited on forever.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(getDemoGuideState().error).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    expect(getDemoGuideState().error).toBe("等了太久还没有结果。");
    expect(getDemoGuideState().done.ask).toBe(false);
  });

  it("waits for the result to reach the task before calling the step finished", async () => {
    // The cloud writing the result does not mean this step is done: the result has to be delivered back to that task
    // (`deliveredAt`) before the turn inside it starts replying.
    const assistThread = vi.fn().mockResolvedValue(askDetail("running"));
    const collab = client({ assistThread });
    stubAnchor("conversation", { left: 100, top: 60, width: 1000, height: 620 });
    await mount(collab, demoState("ask-waiting"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    assistThread.mockResolvedValue(askDetail("done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().askDelivered).toBe(false);
    expect(getDemoGuideState().phase).toBe("ask-waiting");

    assistThread.mockResolvedValue(askDetail("done", { deliveredAt: "2026-11-14T07:00:05.000Z" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(getDemoGuideState().askDelivered).toBe(true);
    // After delivery the turn still has to settle: this screen stays a while longer rather than wrapping up before
    // the reply is written.
    expect(getDemoGuideState().phase).toBe("ask-waiting");

    await act(async () => {
      dispatchDemoGuide({ type: "agent-settled" });
    });
    expect(getDemoGuideState().phase).toBe("ask-done");
    expect(getDemoGuideState().done.ask).toBe(true);
  });
});
