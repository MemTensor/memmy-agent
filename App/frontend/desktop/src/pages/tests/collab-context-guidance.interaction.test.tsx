// @vitest-environment happy-dom

/**
 * The guide on the board: the "how to use" overlay is gone, and "Continue the task" is what remains.
 * Assertions look at whether the sentence was said and whether the new task carries the reference, not
 * at styling.
 */
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { CollabPage } from "../collab-page.js";

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  // Other linked Agents: these cases do not involve them, an empty list is enough.
  listAddedAgents: vi.fn().mockResolvedValue([]),
  knowledge: vi.fn(),
  listSessions: vi.fn(),
  readSessionDetail: vi.fn(),
  readReference: vi.fn(),
  removeSession: vi.fn(),
  syncSessions: vi.fn(),
  getSyncProgress: vi.fn(),
  dispatch: vi.fn()
}));

vi.mock("../../api/collab-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/collab-client.js")>();
  return { ...actual, createHttpCollabClient: () => mocks };
});

vi.mock("../../app/providers.js", () => ({
  useApiClients: () => ({ clients: { runtimeConfig: {} }, setClients: vi.fn() })
}));

/** Complete draft state: continuing a task reads newChatRequestId and the draft content to tell reuse
 * from opening a new one. */
vi.mock("../../state/app-state.js", () => ({
  useOptionalAppState: () => ({
    state: {
      agent: {
        projects: [{
          id: "local-1",
          name: "Memmy项目协作记忆",
          rootPath: "/tmp/memmy",
          pinned: false,
          createdAt: "2026-10-21T03:00:00.000Z"
        }],
        tasks: [],
        blankDraftActive: false,
        newChatRequestId: 2,
        composerDraftsByScope: {},
        composerPendingAttachmentsByScope: {},
        composerMentionsByScope: {}
      }
    },
    dispatch: mocks.dispatch
  })
}));

vi.mock("../app-frame.js", () => ({
  AppFrame: (props: { children: ReactNode }) => <div>{props.children}</div>
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = {
  id: "p-1",
  name: "Memmy项目协作记忆",
  role: "owner",
  memberCount: 3,
  sessionCount: 2,
  createdAt: "2026-10-21T03:00:00.000Z",
  localProjectId: "local-1"
};

const otherSession = {
  id: "s-2",
  projectId: project.id,
  projectName: project.name,
  title: "接口联调：knowledge search 的 projectOnly",
  lastQuestion: "云端还没升级，先按 projectId 退回",
  memberName: "李四",
  mine: false,
  source: "cursor",
  turnCount: 5,
  lastActiveAt: "2026-10-23T01:12:00.000Z",
  link: "memmy://collab/p-1/s-2",
  shareText: "Memmy 协作会话：接口联调"
};

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

function buttonByText(text: string): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>("button"))
    .find((entry) => entry.textContent?.trim() === text);
}

describe("collab board guidance", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetCollabProjectsStore();
    window.localStorage.clear();
    mocks.listProjects.mockResolvedValue([project]);
    mocks.knowledge.mockResolvedValue({ bases: [], maxBases: 10, canManage: false });
    mocks.listSessions.mockResolvedValue({ project, sessions: [otherSession], total: 1 });
    mocks.getSyncProgress.mockResolvedValue({ running: false, total: 0, completed: 0, failed: 0 });
    mocks.syncSessions.mockResolvedValue({ uploaded: 0, removed: 0, failed: 0 });
    mocks.readSessionDetail.mockResolvedValue({ session: otherSession, turns: [] });
    mocks.readReference.mockResolvedValue({ session: otherSession, text: "第 5 轮：已合入 test 分支。" });

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabPage />
        </I18nProvider>
      );
    });
    await flush();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetCollabProjectsStore();
    window.localStorage.clear();
  });

  it("keeps the header free of its own help entry", async () => {
    // The header no longer carries the "how to use" overlay: guidance is left to the later teach mode and
    // the board keeps one inline hint.
    expect(buttonByText("使用方式")).toBeUndefined();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("continues someone else's read-only task in a new task with its reference", async () => {
    const row = Array.from(container.querySelectorAll<HTMLElement>("li"))
      .find((entry) => entry.textContent?.includes(otherSession.title));
    expect(row, "任务行应已渲染").toBeTruthy();

    await act(async () => row!.querySelector<HTMLElement>('button[aria-label="更多"]')!.click());
    await flush();

    const action = Array.from(row!.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((entry) => entry.textContent?.trim() === "继续任务");
    expect(action, "菜单应提供「继续任务」").toBeTruthy();

    await act(async () => action!.click());
    await flush();

    // The reference is the task's full text and falls back to the link only when reading fails; this case
    // takes the successful path.
    expect(mocks.readReference).toHaveBeenCalledWith(otherSession.shareText);
    const actions = mocks.dispatch.mock.calls.map(([action]) => action);
    expect(actions).toContainEqual({
      type: "agent/draftTargetUpdated",
      scopeKey: "draft-3",
      target: { kind: "project", projectId: "local-1" }
    });
    expect(actions).toContainEqual({
      type: "agent/composerMentionsUpdated",
      scopeKey: "draft-3",
      mentions: [{ id: otherSession.id, title: otherSession.title, reference: "第 5 轮：已合入 test 分支。" }]
    });
    expect(actions).toContainEqual({ type: "navigation/changed", path: "/main" });
  });
});
