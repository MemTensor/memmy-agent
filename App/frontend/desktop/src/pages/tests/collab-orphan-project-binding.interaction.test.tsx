// @vitest-environment happy-dom

/**
 * After the local project a cloud project is bound to has been removed, that collaboration project has to return.
 *
 * Removing a local project deletes only the local registry and local tasks and never rewrites the cloud
 * record, which still names a local project that no longer exists.
 * Self-healing used to recognise only "the cloud says it was never bound", so such a project belonged to
 * neither side: no sidebar row could hold it and it never came back.
 */
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppClients } from "../../api/client-types.js";
import { getCollabProjectsSnapshot, loadCollabProjects, resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import { ApiClientsContext } from "../../app/providers.js";
import { NotificationCenterProvider } from "../../components/notification-center.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { TaskBusProvider } from "../../lib/task-bus.js";
import { agentActions, appActions } from "../../state/app-actions.js";
import { AppStateProvider, useAppState } from "../../state/app-state.js";
import { AppFrame } from "../app-frame.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  ensureWorkingDirectory: vi.fn(),
  bindLocalProject: vi.fn(),
  createProject: vi.fn(),
  deleteProject: vi.fn(),
  mutateProject: vi.fn(),
  refreshTaskState: vi.fn()
}));

vi.mock("../../api/collab-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/collab-client.js")>();
  return { ...actual, createHttpCollabClient: () => mocks };
});

// Self-healing has to create a local project and then hand the cloud record over to it; both steps go
// through the runtime coordinator and the cloud client.
vi.mock("../../app/agent-runtime-bridge.js", () => ({
  useOptionalAgentRuntimeBridge: () => ({
    taskStateCoordinator: {
      mutateProject: mocks.mutateProject,
      refreshTaskState: mocks.refreshTaskState
    }
  })
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const clients = {
  runtimeConfig: { baseUrl: "http://127.0.0.1:1", localToken: "token" },
  // Deleting a project goes through the local API; here only the session-key conversion is needed.
  memmyAgent: { sessionKeyToChatId: (key: string) => key }
} as unknown as AppClients;

/** The local projects still present on this computer. */
const ALIVE_PROJECT = {
  id: "local-alive",
  name: "Memmy项目协作开发",
  rootPath: "/Users/me/MemOS-WorkSpace",
  pinned: false,
  createdAt: "2026-11-19T00:00:00.000Z"
};

/** The cloud still records a local project that has been removed. */
const ORPHAN_PROJECT = {
  id: "cloud-orphan",
  name: "项目协作体验",
  role: "member" as const,
  memberCount: 2,
  sessionCount: 2,
  createdAt: "2026-11-19T05:00:00.000Z",
  localProjectId: "local-removed"
};

/** The record on the cloud side: the bind API rewrites it and a fresh read returns the rewritten form. */
let cloudProjects: (typeof ORPHAN_PROJECT)[] = [];

function Shell() {
  const { state, dispatch } = useAppState();
  const sidebarState = state.agent.sidebarState;
  useEffect(() => {
    dispatch(appActions.accountUpdated({ userId: "account-1" }));
    dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account" } }, "/main"));
    // The local list has been read: from this moment the cloud binding can be checked against it.
    dispatch(agentActions.sessionSnapshotApplied({
      sessions: [],
      projects: [ALIVE_PROJECT],
      projectRegistryState: "ready",
      sidebarState
    }));
  }, [dispatch, sidebarState]);
  return (
    <AppFrame title="项目">
      <div>工作区</div>
    </AppFrame>
  );
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

describe("a cloud project whose local project was removed", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCollabProjectsStore();
    cloudProjects = [ORPHAN_PROJECT];
    mocks.listProjects.mockImplementation(async () => cloudProjects);
    mocks.ensureWorkingDirectory.mockResolvedValue({ localDirectory: "/Users/me/orphan", chosen: false });
    mocks.bindLocalProject.mockImplementation(async (projectId: string, localProjectId: string) => {
      cloudProjects = cloudProjects.map((project) => (
        project.id === projectId ? { ...project, localProjectId } : project
      ));
      return { ok: true };
    });
    mocks.mutateProject.mockResolvedValue({
      status: "committed",
      project: { id: "local-new", name: ORPHAN_PROJECT.name, rootPath: "/Users/me/orphan", pinned: false, createdAt: null },
      deletedSessionKeys: []
    });
    Object.defineProperty(window, "memmy", {
      configurable: true,
      value: { platform: "darwin", getLogLevel: () => Promise.resolve("info") }
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetCollabProjectsStore();
  });

  it("gets a local project back and stays bound to it", async () => {
    await act(async () => {
      root.render(
        <AppStateProvider>
          <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
            <TaskBusProvider>
              <I18nProvider language="zh-CN">
                <NotificationCenterProvider>
                  <Shell />
                </NotificationCenterProvider>
              </I18nProvider>
            </TaskBusProvider>
          </ApiClientsContext.Provider>
        </AppStateProvider>
      );
    });
    await flush();
    await act(async () => {
      await loadCollabProjects(mocks as never);
    });
    await flush();

    // A project bound to nothing behaves like one never bound and gets a local project.
    expect(mocks.mutateProject).toHaveBeenCalledWith({
      kind: "create",
      input: {
        mode: "existing",
        path: "/Users/me/orphan",
        name: ORPHAN_PROJECT.name,
        allowShared: true
      }
    });
    // Once it exists the cloud record points at the new project and the old binding is overwritten, so no
    // second orphan is left behind.
    expect(mocks.bindLocalProject).toHaveBeenCalledWith(ORPHAN_PROJECT.id, "local-new");
    expect(getCollabProjectsSnapshot().projects?.[0]?.localProjectId).toBe("local-new");
  });

  it("tells the person why removing a project failed instead of doing nothing", async () => {
    // The board has no place to show an operation error: if a failed delete is not announced separately,
    // all the person sees is a click that did nothing.
    mocks.mutateProject.mockResolvedValue({
      status: "rejected",
      code: "project_shared_elsewhere",
      data: {
        sharedProject: {
          accounts: [{ accountId: "2117953314485960706", nickname: "孙落", identifier: "199****3685" }]
        }
      }
    });

    await act(async () => {
      root.render(
        <AppStateProvider>
          <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
            <TaskBusProvider>
              <I18nProvider language="zh-CN">
                <NotificationCenterProvider>
                  <Shell />
                </NotificationCenterProvider>
              </I18nProvider>
            </TaskBusProvider>
          </ApiClientsContext.Provider>
        </AppStateProvider>
      );
    });
    await flush();

    // Right-click the sidebar project row to open the menu, then confirm the removal.
    // The right-click handler sits on __main inside the row, so the event never reaches child elements.
    const row = document.querySelector<HTMLElement>(".app-frame-project-row__main");
    expect(row, "侧栏应已渲染项目行").toBeTruthy();
    await act(async () => {
      row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 300 }));
    });
    await flush();
    const removeItem = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === "移除项目");
    expect(removeItem, "菜单里应有「移除项目」").toBeTruthy();
    await act(async () => removeItem!.click());
    await flush();
    const confirmButton = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === "移除");
    expect(confirmButton, "确认弹窗里应有「移除」").toBeTruthy();
    await act(async () => confirmButton!.click());
    await flush();

    expect(mocks.mutateProject).toHaveBeenCalledWith({ kind: "delete", projectId: ALIVE_PROJECT.id });
    // The reason is written next to the confirmation and the dialog stays open: the person already confirmed
    // once and must not be pushed back to the page to hunt for the reason elsewhere.
    const reason = "这个项目还关联着「孙落 199****3685」的协作项目，先在这个账号里停止共享";
    expect(document.body.textContent).toContain(reason);
    expect(document.body.textContent).toContain("磁盘上的文件夹不会被删除");
    // The account is named the way the account row in settings reads: nickname plus the masked phone.
    expect(document.querySelector(".confirm-dialog__error")?.textContent).toBe(reason);
  });

  it("says another account shares it instead of showing a raw user id", async () => {
    // The profile this machine cached for that account can be gone (an app database rebuilt, or the account removed
    // here) while its binding stays. A user id means nothing to the person, so the message only says that another
    // account is involved and how to get unstuck; the id stays in the agent log for tracing.
    mocks.mutateProject.mockResolvedValue({
      status: "rejected",
      code: "project_shared_elsewhere",
      data: {
        sharedProject: {
          accounts: [{ accountId: "2121180368077586434", nickname: null, identifier: null }]
        }
      }
    });

    await act(async () => {
      root.render(
        <AppStateProvider>
          <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
            <TaskBusProvider>
              <I18nProvider language="zh-CN">
                <NotificationCenterProvider>
                  <Shell />
                </NotificationCenterProvider>
              </I18nProvider>
            </TaskBusProvider>
          </ApiClientsContext.Provider>
        </AppStateProvider>
      );
    });
    await flush();

    const row = document.querySelector<HTMLElement>(".app-frame-project-row__main");
    await act(async () => {
      row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 300 }));
    });
    await flush();
    const removeItem = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === "移除项目");
    await act(async () => removeItem!.click());
    await flush();
    const confirmButton = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === "移除");
    await act(async () => confirmButton!.click());
    await flush();

    const reason = document.querySelector(".confirm-dialog__error")?.textContent ?? "";
    expect(reason).toBe("这个项目还关联着这台电脑上其他账号的协作项目，换回那个账号停止共享后再移除");
    // The account id never reaches the interface.
    expect(document.body.textContent).not.toContain("2121180368077586434");
    expect(document.body.textContent).not.toContain("用户 ID");
  });

  it("clears a leftover binding of this account and retries the removal once", async () => {
    // Removed by the owner, the shared project is gone from the cloud list while this computer still points at it:
    // the sidebar shows a plain local project and the removal is refused. Instead of telling the person to stop
    // sharing something the interface does not show, the dialog re-reads the list (which releases the leftover) and
    // retries once.
    cloudProjects = [];
    mocks.mutateProject
      .mockResolvedValueOnce({
        status: "rejected",
        code: "project_shared_stale",
        data: {
          sharedProject: {
            accounts: [{ accountId: "account-1", nickname: "孙起", identifier: "159****3138" }]
          }
        }
      })
      .mockResolvedValueOnce({ status: "committed", project: null, deletedSessionKeys: [] });

    await act(async () => {
      root.render(
        <AppStateProvider>
          <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
            <TaskBusProvider>
              <I18nProvider language="zh-CN">
                <NotificationCenterProvider>
                  <Shell />
                </NotificationCenterProvider>
              </I18nProvider>
            </TaskBusProvider>
          </ApiClientsContext.Provider>
        </AppStateProvider>
      );
    });
    await flush();

    const row = document.querySelector<HTMLElement>(".app-frame-project-row__main");
    expect(row, "侧栏应已渲染项目行").toBeTruthy();
    await act(async () => {
      row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 300 }));
    });
    await flush();
    const removeItem = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === "移除项目");
    await act(async () => removeItem!.click());
    await flush();
    const confirmButton = Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === "移除");
    await act(async () => confirmButton!.click());
    await flush();

    // Two attempts at most, and the second one removed the project: the dialog is gone and no reason is shown.
    expect(mocks.mutateProject).toHaveBeenCalledTimes(2);
    const titles = Array.from(document.querySelectorAll<HTMLElement>("h3, h2, [role=dialog]"))
      .map((element) => element.textContent ?? "");
    expect(titles.some((title) => title.includes("移除项目"))).toBe(false);
  });

  it("leaves a project alone while its local project is still there", async () => {
    cloudProjects = [{ ...ORPHAN_PROJECT, localProjectId: ALIVE_PROJECT.id }];

    await act(async () => {
      root.render(
        <AppStateProvider>
          <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
            <TaskBusProvider>
              <I18nProvider language="zh-CN">
                <NotificationCenterProvider>
                  <Shell />
                </NotificationCenterProvider>
              </I18nProvider>
            </TaskBusProvider>
          </ApiClientsContext.Provider>
        </AppStateProvider>
      );
    });
    await flush();
    await act(async () => {
      await loadCollabProjects(mocks as never);
    });
    await flush();

    expect(mocks.ensureWorkingDirectory).not.toHaveBeenCalled();
    // Only self-healing matters here: it creates nothing and binds nothing. Renaming that follows the cloud
    // (the owner changed the name) is another matter and not a criterion here.
    const kinds = mocks.mutateProject.mock.calls.map(([operation]) => (operation as { kind: string }).kind);
    expect(kinds).not.toContain("create");
    expect(kinds).not.toContain("delete");
    expect(mocks.bindLocalProject).not.toHaveBeenCalled();
  });
});
