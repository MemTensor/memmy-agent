// @vitest-environment happy-dom

/**
 * The project settings dialog follows Codex's edit project: one group under each of the "Folder" and
 * "Sharing" headings, one item per row, with explanations folded into a question mark. A shared project
 * shows "tasks shared with members / receive assist requests" in the Sharing group and a pale red danger
 * button at the bottom left; a local project that is not shared shows one
 * "Enable project collaboration" row; API Key mode only states that a login is required.
 * The bottom right is always "Done". Both stopping sharing and leaving the project confirm first,
 * because one deletes the cloud project and the other leaves it.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../api/http.js";
import type { CollabClient } from "../../api/collab-client.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { getCollabProjectsSnapshot } from "../../app/collab-projects-store.js";
import { ProjectBoardSettingsDialog, ProjectTaskPickerDialog } from "../collab-page.js";

const mocks = vi.hoisted(() => ({
  listProjectTasks: vi.fn(),
  createProject: vi.fn(),
  bindLocalProject: vi.fn(),
  deleteProject: vi.fn(),
  leaveProject: vi.fn(),
  assistReceiving: vi.fn(),
  setAssistReceiving: vi.fn(),
  assistGrants: vi.fn(),
  assistAgents: vi.fn(),
  /** After leaving the project succeeds the local and cloud records have to line up; this only checks that
   * it was called. */
  removeProject: vi.fn(),
  reloadProjects: vi.fn()
}));

vi.mock("../../app/providers.js", () => ({
  useApiClients: () => ({ clients: { runtimeConfig: {}, memmyAgent: null }, setClients: vi.fn() })
}));

vi.mock("../../app/collab-projects-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/collab-projects-store.js")>();
  return {
    ...actual,
    removeCollabProject: mocks.removeProject,
    loadCollabProjects: mocks.reloadProjects
  };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = {
  id: "local-1",
  name: "Memmy 内测反馈",
  rootPath: "/Users/sunq/.memmy/online-projects/Memmy",
  pinned: false,
  createdAt: "2026-10-21T03:00:00.000Z"
};

const SHARED = {
  id: "cloud-1",
  name: PROJECT.name,
  role: "owner",
  memberCount: 2,
  sessionCount: 0,
  createdAt: "2026-10-23T03:00:00.000Z",
  localProjectId: PROJECT.id
};

function client(overrides: Partial<CollabClient> = {}): CollabClient {
  return {
    listProjectTasks: mocks.listProjectTasks,
    createProject: mocks.createProject,
    bindLocalProject: mocks.bindLocalProject,
    deleteProject: mocks.deleteProject,
    leaveProject: mocks.leaveProject,
    assistReceiving: mocks.assistReceiving,
    setAssistReceiving: mocks.setAssistReceiving,
    assistGrants: mocks.assistGrants,
    assistAgents: mocks.assistAgents,
    ...overrides
  } as unknown as CollabClient;
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

function button(text: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((item) => item.textContent?.trim() === text);
}

/** A field whose whole row is a button: looked up by the name in the row. */
function fieldButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((item) => item.textContent?.includes(label));
}

function switchNamed(label: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`button[role='switch'][aria-label='${label}']`);
}

describe("项目设置弹窗", () => {
  let container: HTMLDivElement;
  let root: Root;
  const handlers = {
    onClose: vi.fn(),
    onShared: vi.fn(),
    onUnshared: vi.fn(),
    onLeft: vi.fn(),
    onPickSessions: vi.fn(),
    onNotice: vi.fn(),
    onFailed: vi.fn()
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listProjectTasks.mockResolvedValue([]);
    mocks.assistReceiving.mockResolvedValue({ projectId: "cloud-1", enabled: false });
    mocks.setAssistReceiving.mockResolvedValue({ projectId: "cloud-1", enabled: true });
    mocks.assistGrants.mockResolvedValue({ grants: [], dailyLimit: 20 });
    mocks.assistAgents.mockResolvedValue({ agents: [], defaultAgent: "memmy" });
    mocks.reloadProjects.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(overrides: Partial<Parameters<typeof ProjectBoardSettingsDialog>[0]> = {}): Promise<void> {
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <ProjectBoardSettingsDialog
            open
            project={PROJECT}
            shared={SHARED}
            collab={client()}
            shareAvailable
            taskCount={8}
            {...handlers}
            {...overrides}
          />
        </I18nProvider>
      );
    });
    await flush();
  }

  it("页脚右侧是「完成」，点它关闭弹窗；未共享的本机项目页脚只有它", async () => {
    await render({ shared: null });

    const footer = document.querySelector(".modal-footer")!;
    expect(Array.from(footer.querySelectorAll("button")).map((node) => node.textContent)).toEqual(["完成"]);
    expect(document.querySelector("button[aria-label='关闭']")).toBeTruthy();
    await act(async () => button("完成")!.click());
    expect(handlers.onClose).toHaveBeenCalled();
  });

  it("文件夹与协作各是一组，前面有小标题", async () => {
    await render();

    const labels = Array.from(document.querySelectorAll(".modal-body > div"))
      .filter((node) => node.children.length === 0)
      .map((node) => node.textContent);
    expect(labels).toEqual(["文件夹", "协作"]);
  });

  it.each([true, false])("共享方式独立于可选任务数量保存（有任务 %s）", async (hasTasks) => {
    const projectTaskSettings = vi.fn().mockResolvedValue({
      defaultTaskMode: "project_info",
      tasks: hasTasks ? [
        { conversationId: "a", title: "版本规划", lastQuestion: "", included: true, synced: false },
        { conversationId: "b", title: "归档任务", lastQuestion: "", included: true, archived: true }
      ] : []
    });
    const saveProjectTasks = vi.fn().mockResolvedValue({ uploaded: 0, removed: 0, failed: 0 });
    const onSaved = vi.fn();
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <ProjectTaskPickerDialog open collab={client({ projectTaskSettings, saveProjectTasks })}
          project={SHARED as Parameters<typeof ProjectTaskPickerDialog>[0]["project"]}
          onSaved={onSaved} onFailed={handlers.onFailed} onClose={handlers.onClose} />
      </I18nProvider>
    ));
    await flush();
    const modes = document.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(modes[0]?.checked).toBe(true);
    expect(document.body.textContent).toContain("相关内容整理为事项，成员可追溯来源");
    expect(document.body.textContent).toContain("同时在看板展示任务，成员可查看和引用");
    expect(document.body.textContent).not.toContain("归档任务");
    const help = document.querySelector<HTMLButtonElement>("legend button[aria-label='共享方式说明']")!;
    expect(document.body.textContent).not.toContain("已同步的项目信息");
    await act(async () => help.click());
    expect(document.querySelector("[role='note']")?.textContent).toContain("已同步的项目信息仍会保留");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector("[role='note']")).toBeNull();
    expect(handlers.onClose).not.toHaveBeenCalled();
    expect(modes[0]?.checked).toBe(true);
    await act(async () => modes[1]!.click());
    await act(async () => button("确定")!.click());
    expect(saveProjectTasks).toHaveBeenCalledWith("cloud-1", hasTasks ? ["a"] : [], "full_task");
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("所有者：共享的任务一行报 x / y，点整行去选择，左下角是停止共享", async () => {
    mocks.listProjectTasks.mockResolvedValue([{ included: true, synced: false, shareMode: "project_info" }, { included: false, synced: false }]);
    await render();

    // The member count sits in the board header, so settings no longer repeats a "shared · N members" row
    // and has no group card title.
    expect(document.body.textContent).not.toContain("已共享");
    expect(document.querySelector("h3")).toBeNull();
    const pick = fieldButton("共享的任务")!;
    expect(pick.textContent).toContain("1 / 2");
    // Once shared there is no sharing switch, and it no longer explains why members cannot be stopped.
    expect(switchNamed("开启项目协作")).toBeNull();
    expect(document.body.textContent).not.toContain("只有项目所有者可以停止共享");

    await act(async () => pick.click());
    expect(handlers.onPickSessions).toHaveBeenCalled();

    const stop = button("停止共享")!;
    expect(stop.tagName).toBe("BUTTON");
    expect(stop.closest(".modal-footer")).toBeTruthy();
    // The danger button is on the left, "Done" on the right.
    expect(Array.from(stop.closest(".modal-footer")!.querySelectorAll("button")).map((node) => node.textContent))
      .toEqual(["停止共享", "完成"]);
  });

  it("所有者停止共享：先确认，确认后删除云端项目", async () => {
    mocks.deleteProject.mockResolvedValue({ instructions: "none" });
    await render();

    await act(async () => button("停止共享")!.click());
    const confirmBlock = document.querySelector("[role='alertdialog']")!;
    expect(confirmBlock.closest(".modal-footer")).toBeTruthy();
    expect(confirmBlock.textContent).toContain("停止共享这个项目？");
    expect(confirmBlock.querySelector("p")?.textContent)
      .toBe("删除云端项目、任务和引用，保留本机项目、任务、文件及背景与规范");
    // While the confirmation area is visible the footer button is hidden, so one sentence cannot be clicked twice.
    expect(Array.from(confirmBlock.querySelectorAll("button")).map((node) => node.textContent))
      .toEqual(["取消", "停止共享"]);

    await act(async () => button("停止共享")!.click());
    await flush();

    expect(mocks.deleteProject).toHaveBeenCalledWith("cloud-1");
    expect(mocks.removeProject).toHaveBeenCalledWith("cloud-1");
    expect(handlers.onUnshared).toHaveBeenCalled();
  });

  it("成员：没有共享开关，右下角是退出项目，确认后离开", async () => {
    mocks.leaveProject.mockResolvedValue(undefined);
    await render({ shared: { ...SHARED, role: "member" } });

    expect(switchNamed("开启项目协作")).toBeNull();
    expect(button("停止共享")).toBeUndefined();

    const leave = button("退出项目")!;
    expect(leave.closest(".modal-footer")).toBeTruthy();
    await act(async () => leave.click());
    expect(document.body.textContent).toContain("退出「Memmy 内测反馈」后");
    await act(async () => button("退出项目")!.click());
    await flush();

    expect(mocks.leaveProject).toHaveBeenCalledWith("cloud-1");
    expect(mocks.removeProject).toHaveBeenCalledWith("cloud-1");
    expect(mocks.reloadProjects).toHaveBeenCalled();
    expect(handlers.onLeft).toHaveBeenCalled();
  });

  it("已经不在项目里（404）也算是退出了", async () => {
    mocks.leaveProject.mockRejectedValue(new ApiRequestError("not found", 404, "not_found"));
    await render({ shared: { ...SHARED, role: "member" } });

    await act(async () => button("退出项目")!.click());
    await act(async () => button("退出项目")!.click());
    await flush();

    expect(handlers.onLeft).toHaveBeenCalled();
    expect(handlers.onFailed).not.toHaveBeenCalled();
  });

  it("退出失败时说明原因，人还留在项目里", async () => {
    mocks.leaveProject.mockRejectedValue(new Error("network down"));
    await render({ shared: { ...SHARED, role: "member" } });

    await act(async () => button("退出项目")!.click());
    await act(async () => button("退出项目")!.click());
    await flush();

    expect(handlers.onLeft).not.toHaveBeenCalled();
    expect(handlers.onFailed).toHaveBeenCalledWith("network down");
  });

  it("未共享的本机项目：只有开启项目协作一个开关，没有协助、引导行与右下角危险按钮", async () => {
    mocks.createProject.mockResolvedValue({ project: SHARED });
    mocks.bindLocalProject.mockResolvedValue(undefined);
    await render({ shared: null });

    expect(switchNamed("开启项目协作")).toBeTruthy();
    // The explanation is folded into the question mark; clicking it shows the text and does not enable sharing.
    expect(document.body.textContent).not.toContain("开启后可把任务共享给成员");
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-label='协作说明']")!.click());
    expect(document.querySelector("[role='note']")?.textContent).toBe("开启后可把任务共享给成员，本地文件不会上传。");
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("接收协助请求");
    expect(document.body.textContent).not.toContain("限时授权");
    expect(document.body.textContent).not.toContain("引导");
    expect(button("停止共享")).toBeUndefined();
    expect(button("退出项目")).toBeUndefined();
    // There is no danger button and the footer holds only "Done".
    expect(Array.from(document.querySelectorAll(".modal-footer button")).map((node) => node.textContent)).toEqual(["完成"]);
    // An unshared project has no shared-tasks row.
    expect(document.body.textContent).not.toContain("共享的任务");

    await act(async () => switchNamed("开启项目协作")!.click());
    await flush();
    expect(mocks.createProject).toHaveBeenCalledTimes(1);
    expect(mocks.createProject).toHaveBeenCalledWith(PROJECT.name, PROJECT.rootPath, { localProjectId: PROJECT.id });
    expect(handlers.onShared).toHaveBeenCalled();
  });

  it("绑定失败时界面仍然算已共享：云端项目已经建好，不能再让人点一次", async () => {
    mocks.createProject.mockResolvedValue({ project: SHARED });
    // The local write failed (a full disk, say): the server already bound it when the project was created,
    // so the interface must not fall back to "you can click again".
    mocks.bindLocalProject.mockRejectedValueOnce(new Error("disk full"));
    await render({ shared: null });

    await act(async () => switchNamed("开启项目协作")!.click());
    await flush();

    expect(mocks.createProject).toHaveBeenCalledTimes(1);
    expect(handlers.onShared).toHaveBeenCalled();
    expect(handlers.onFailed).not.toHaveBeenCalled();
    // The store the sidebar and the board read already holds this binding.
    expect(getCollabProjectsSnapshot().projects?.find((project) => project.id === SHARED.id)?.localProjectId)
      .toBe(PROJECT.id);
  });

  it("未共享的本机项目：点整行任意位置也能开启协作", async () => {
    mocks.createProject.mockResolvedValue({ project: SHARED });
    mocks.bindLocalProject.mockResolvedValue(undefined);
    await render({ shared: null });

    const label = Array.from(document.querySelectorAll("span")).find((node) => node.textContent === "开启项目协作")!;
    await act(async () => (label as HTMLElement).click());
    await flush();
    expect(mocks.createProject).toHaveBeenCalledTimes(1);
  });

  it("API Key 模式：协作一行只写需要登录，原因在问号里，没有开关", async () => {
    await render({ shareAvailable: false, shared: null });

    expect(document.body.textContent).toContain("需登录账号");
    await act(async () => document.querySelector<HTMLButtonElement>("button[aria-label='协作说明']")!.click());
    expect(document.querySelector("[role='note']")?.textContent)
      .toBe("协作项目需要登录 Memmy 账号。当前是 API Key 模式，项目与任务只保存本机。");
    expect(document.querySelector("[role='switch']")).toBeNull();
    expect(document.body.textContent).toContain("文件夹");
    expect(button("停止共享")).toBeUndefined();
    expect(button("退出项目")).toBeUndefined();
    expect(Array.from(document.querySelectorAll(".modal-footer button")).map((node) => node.textContent)).toEqual(["完成"]);
  });

  it("共享的任务按读取结果给值：暂无、x / y，读取中只转圈", async () => {
    mocks.listProjectTasks.mockResolvedValue([]);
    await render();
    expect(fieldButton("共享的任务")?.textContent).toContain("暂无");

    await act(async () => root.unmount());
    root = createRoot(container);
    mocks.listProjectTasks.mockResolvedValue([{ included: true, synced: false, shareMode: "project_info" }, { included: false, synced: false }, { included: true, synced: false, shareMode: "project_info" }]);
    await render();
    expect(fieldButton("共享的任务")?.textContent).toContain("2 / 3");

    await act(async () => root.unmount());
    root = createRoot(container);
    mocks.listProjectTasks.mockReturnValue(new Promise(() => undefined));
    await render();
    expect(fieldButton("共享的任务")?.querySelector("[role='status'][aria-label='加载中…']")).toBeTruthy();
    expect(document.body.textContent).not.toContain("暂无");
    expect(document.body.textContent).not.toContain(" / ");
  });

  it("归档的任务不进比例：这个数字与弹窗里列出来的那批对得上", async () => {
    // 18 of the 21 tasks are archived; the dialog lists only the 3 that are not, and the ratio in settings
    // has to match that set.
    mocks.listProjectTasks.mockResolvedValue([
      { conversationId: "a", included: true, synced: false, shareMode: "project_info", archived: false },
      { conversationId: "b", synced: false, archived: false },
      { conversationId: "c", synced: false, archived: false },
      { conversationId: "d", included: true, synced: false, shareMode: "project_info", archived: true },
      { conversationId: "e", included: true, synced: false, shareMode: "project_info", archived: true }
    ]);
    await render();

    expect(fieldButton("共享的任务")?.textContent).toContain("1 / 3");
  });

  it("全都归档时不报比例，与弹窗的空状态一致", async () => {
    mocks.listProjectTasks.mockResolvedValue([
      { conversationId: "a", included: true, synced: false, shareMode: "project_info", archived: true },
      { conversationId: "b", synced: false, archived: true }
    ]);
    await render();

    expect(fieldButton("共享的任务")?.textContent).toContain("暂无");
  });

  it("文件夹只显示末级目录名，完整路径在悬停提示里，整行是「在文件夹中显示」", async () => {
    await render();

    const reveal = document.querySelector<HTMLButtonElement>("button[aria-label^='在文件夹中显示']")!;
    expect(reveal.textContent).toBe("Memmy");
    expect(document.body.textContent).not.toContain("~/.memmy/online-projects/Memmy");
    expect(document.body.textContent).not.toContain(PROJECT.name);
    expect(reveal.getAttribute("title")).toBe("/Users/sunq/.memmy/online-projects/Memmy");
    expect(reveal.getAttribute("aria-label")).toBe("在文件夹中显示：~/.memmy/online-projects/Memmy");
    // The first-run guide for collaboration projects has been removed, so settings has no replay row.
    expect(document.body.textContent).not.toContain("再看一遍协作项目的首次引导");
    expect(button("重新查看")).toBeUndefined();
  });

  it("限时授权：没有授权时不占位置，有授权时在接收协助请求下面列出成员与换用、结束", async () => {
    await render();
    expect(document.body.textContent).toContain("接收协助请求");
    expect(document.body.textContent).not.toContain("限时授权");
    expect(document.body.textContent).not.toContain("单次最长 30 分钟");

    // Reads the grant once the switch is turned on: nothing extra is written when it is empty.
    await act(async () => switchNamed("接收协助请求")!.click());
    await flush();
    expect(mocks.setAssistReceiving).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[aria-label='限时授权']")).toBeNull();
    expect(button("结束授权")).toBeUndefined();

    mocks.assistReceiving.mockResolvedValue({ projectId: "cloud-1", enabled: true });
    mocks.assistGrants.mockResolvedValue({
      grants: [{
        projectId: "cloud-1",
        projectName: PROJECT.name,
        grantee: { userId: "u-2", name: "孙起", mine: false },
        agent: "claude_code",
        active: true,
        minutes: 60,
        expiresAt: new Date(Date.now() + 42 * 60_000).toISOString(),
        createdAt: null,
        revokedAt: null
      }],
      dailyLimit: 20
    });
    mocks.assistAgents.mockResolvedValue({
      agents: [{ sourceId: "claude_code", name: "Claude Code", available: true, group: "used", lastActiveAt: null }],
      defaultAgent: "claude_code"
    });
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();

    expect(document.querySelector("[aria-label='限时授权']")).toBeTruthy();
    expect(document.body.textContent).toContain("孙起");
    // The initial avatar and the member name occupy two lines: the avatar shows only the first character.
    expect(document.body.textContent).toContain("孙");
    expect(document.body.textContent).toContain("· 还剩 42 分钟");
    const revoke = button("结束授权")!;
    expect(revoke.tagName).toBe("BUTTON");
    expect(revoke.closest(".modal-footer")).toBeNull();
    const select = document.querySelector("select[aria-label='孙起的请求由哪个 Agent 执行']");
    expect(select).toBeTruthy();
    // Only the shared-tasks slot still shows its empty text; the time-limited grant already has content.
    expect(document.body.textContent?.split("暂无").length).toBe(2);
  });
});
