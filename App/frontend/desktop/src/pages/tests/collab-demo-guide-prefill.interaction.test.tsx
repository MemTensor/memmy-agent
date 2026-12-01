// @vitest-environment happy-dom

/**
 * The sentence the guide's second step writes into the input box may exist only on the "request member
 * assist" screen.
 *
 * People reported this: after skipping step two they click "New task" and the previous request is lying
 * in the new empty input box, like a request that never happened.
 * Both guards have to hold:
 * - leaving step two (skip, stepping back, moving to step three, the demo ending) clears that sentence at once;
 * - switching task also takes back what the guide wrote into the previous input box, so the new task is empty.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppClients } from "../../api/client-types.js";
import { AppProviders, useApiClients, type ApiClientsContextValue } from "../../app/providers.js";
import { agentActions, appActions } from "../../state/app-actions.js";
import { useAppState, type AppStateContextValue } from "../../state/app-state.js";
import {
  DEMO_GUIDE_COPY_FALLBACK,
  getDemoGuideState,
  resetDemoGuideStore,
  setDemoGuideStateForTest,
  type DemoGuidePhase,
  type DemoGuideState
} from "../../app/collab-demo-guide-store.js";
import { HomePage } from "../home-page.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";

const runtime = vi.hoisted(() => ({
  connection: {
    getReadyGeneration: vi.fn(() => 1),
    submitMessage: vi.fn(() => Promise.resolve()),
    // Stepping back stops that Agent run: it only has to exist here, it does not need to do anything.
    stop: vi.fn(),
    newChat: vi.fn(() => Promise.resolve({ chatId: "chat-new", modelPreset: "default" })),
    onStatusResult: vi.fn(() => () => undefined),
    onHistoryDagResult: vi.fn(() => () => undefined),
    onChat: vi.fn(() => () => undefined)
  },
  ensureChatSubscription: vi.fn(),
  taskStateCoordinator: { refreshTaskState: vi.fn(), mutateProject: vi.fn() }
}));

vi.mock("../../app/agent-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../app/agent-runtime-bridge.js")>(),
  useAgentRuntimeBridge: () => runtime
}));

/** Requests of step two go straight to the local API: record what it received here and never send HTTP. */
const collab = vi.hoisted(() => ({
  createAssistRequest: vi.fn(),
  assistThreads: vi.fn(),
  cancelAssist: vi.fn(),
  setTaskSharing: vi.fn(),
  /** Once the guide is active the app root reads both lists; hand it empty values so it does not reach the
   * local backend. */
  listProjects: vi.fn(),
  listProjectTasks: vi.fn()
}));

vi.mock("../../api/collab-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/collab-client.js")>();
  return {
    ...actual,
    // Only the assist-related methods are used: the rest get an implementation that does nothing and never throws.
    createHttpCollabClient: () => new Proxy(collab, {
      get: (target, property) => (
        property in target ? target[property as keyof typeof target] : () => Promise.resolve(undefined)
      )
    })
  };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The request sentence of step two: the same one the i18n key `collab.demo.prefill.ask` builds. */
const ASK_SENTENCE = "请小饭团查一下上次分享会一共来了多少人";

function guideState(phase: DemoGuidePhase, extra: Partial<DemoGuideState> = {}): DemoGuideState {
  return {
    status: "active",
    phase,
    projectId: "cloud-1",
    localProjectId: "local-1",
    memberUserId: "9001",
    memberName: "小饭团",
    copy: DEMO_GUIDE_COPY_FALLBACK,
    error: null,
    done: { task: true, ask: false, help: false },
    skipped: { task: false, ask: false, help: false },
    taskChatId: "chat-1",
    askSeen: true,
    askSourceTask: "chat-1",
    askAttempt: 1,
    askRequestId: "req-1",
    askThreadId: "thread-1",
    askDelivered: false,
    scan: { status: "idle", count: 0 },
    prefill: null,
    endReason: null,
    cloudEnded: false,
    ...extra
  };
}

describe("the demo guide's prefilled sentence", () => {
  let container: HTMLDivElement;
  let root: Root;
  let app: AppStateContextValue;
  let api: ApiClientsContextValue;

  function ObserveContexts() {
    app = useAppState();
    api = useApiClients();
    return null;
  }

  function composer(): HTMLTextAreaElement {
    const input = container.querySelector<HTMLTextAreaElement>(".home-empty-composer textarea");
    expect(input, "空白页输入框应已渲染").toBeTruthy();
    return input!;
  }

  async function mount(): Promise<void> {
    await act(async () => root.render(<AppProviders><ObserveContexts /><HomePage /></AppProviders>));
    await act(async () => {
      api.setClients({
        runtimeConfig: {},
        memmyAgent: {
          readWorkspaceEnvironment: vi.fn().mockResolvedValue(null),
          listSlashCommands: vi.fn().mockResolvedValue([])
        }
      } as unknown as AppClients);
      app.dispatch(appActions.bootstrapLoaded({
        ...mockBootstrap,
        app: { ...mockBootstrap.app, language: "zh-CN", userMode: "byok" }
      }, "/main"));
      app.dispatch(agentActions.sessionSnapshotApplied({
        projectRegistryState: "ready",
        projects: [],
        sessions: []
      }));
    });
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 40)));
  }

  /** Pushes the guide to a state and waits for the interface to catch up. */
  async function step(state: DemoGuideState | null): Promise<void> {
    await act(async () => setDemoGuideStateForTest(state));
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 40)));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    collab.createAssistRequest.mockResolvedValue({ request: { id: "req-new" }, threadId: "thread-new", text: "" });
    collab.assistThreads.mockResolvedValue({ threads: [] });
    collab.listProjects.mockResolvedValue({ projects: [] });
    collab.listProjectTasks.mockResolvedValue([]);
    resetDemoGuideStore();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetDemoGuideStore();
    container.remove();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("fills the sentence on the ask screen and drops it once that step is skipped", async () => {
    await mount();
    // Entering step two: the guide writes the sentence it is going to send.
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    expect(composer().value).toBe(ASK_SENTENCE);

    // Skipping step two: that screen is gone, and the sentence must not stay in the input box.
    await step(guideState("help-waiting"));
    expect(composer().value).toBe("");
  });

  it("drops the sentence when the person goes back to the previous step", async () => {
    await mount();
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    expect(composer().value).toBe(ASK_SENTENCE);

    // Stepping back to the screen where step two is done: that sentence was never sent, so it must not
    // come back with it.
    await step(guideState("reply-done"));
    expect(composer().value).toBe("");
  });

  it("drops the sentence when the walkthrough ends", async () => {
    await mount();
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    expect(composer().value).toBe(ASK_SENTENCE);

    await step(null);
    expect(composer().value).toBe("");
  });

  it("does not carry the sentence into a new task", async () => {
    await mount();
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    expect(composer().value).toBe(ASK_SENTENCE);

    // The person just clicks "New task": the new empty input box has to be empty.
    await act(async () => app.dispatch(agentActions.newChatRequested()));
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 40)));
    expect(composer().value).toBe("");
  });

  /** Connection ready: the send button is clickable only while connected. */
  async function connect(): Promise<void> {
    await act(async () => {
      app.dispatch(agentActions.wsEventReceived({ event: "ready", connection_generation: 1 }));
      app.dispatch(agentActions.recoveryFinished(1));
    });
  }

  it("sends the request itself instead of handing the sentence to the agent", async () => {
    // This step no longer goes through the person's Agent and CLI: clicking send makes the guide create a
    // request, and the result returns to this task.
    await mount();
    await connect();
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    const send = container.querySelector<HTMLButtonElement>('[data-demo-guide="composer-send"]');
    expect(send, "发送按钮应已渲染").toBeTruthy();
    expect(send!.disabled).toBe(false);

    await act(async () => {
      send!.click();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(collab.createAssistRequest).toHaveBeenCalledWith({
      project: "cloud-1",
      member: "9001",
      title: ASK_SENTENCE,
      items: [ASK_SENTENCE],
      sourceTask: "chat-1"
    });
    // That sentence was never handed to the Agent: the model call for that round must not happen.
    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();
    // Sent, so the sentence is cleared from the input box.
    expect(composer().value).toBe("");
    expect(getDemoGuideState().phase).toBe("ask-waiting");
  });

  it("keeps the sentence and says so when the request cannot be created", async () => {
    await mount();
    await connect();
    collab.createAssistRequest.mockRejectedValueOnce(new Error("boom"));
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    const send = container.querySelector<HTMLButtonElement>('[data-demo-guide="composer-send"]');
    await act(async () => {
      send!.click();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(getDemoGuideState().error).toBe("协助请求没有发出去。");
    // Not sent, so the sentence is still there: the person can click send again.
    expect(composer().value).toBe(ASK_SENTENCE);
    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();
  });

  it("locks the composer while the sentence is the request itself", async () => {
    // The guide wrote that sentence: editing it would no longer match the request and the first line of
    // that task, so this screen keeps only send.
    await mount();
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    expect(composer().readOnly).toBe(true);

    await step(guideState("reply-done"));
    expect(composer().readOnly).toBe(false);
  });

  it("finishes the asking step once the result is back and the agent stays idle", async () => {
    await mount();
    // The result is already back in the task and the Agent is not writing: a few idle seconds wrap it up,
    // so the card never sits on "sent".
    await step(guideState("ask-waiting", { askSeen: true, askDelivered: true }));
    expect(getDemoGuideState().phase).toBe("ask-waiting");

    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 4_400)));
    expect(getDemoGuideState().phase).toBe("ask-done");
    expect(getDemoGuideState().done.ask).toBe(true);
  });

  it("keeps what the person typed instead of the guide's sentence", async () => {
    await mount();
    await step(guideState("ask-compose", { prefill: { text: ASK_SENTENCE, nonce: 1 } }));
    const input = composer();
    // The person edited the content themselves: leaving this screen must not clear what they wrote.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(input, "我自己写的一句话");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await step(guideState("help-waiting"));
    expect(composer().value).toBe("我自己写的一句话");
  });
});
