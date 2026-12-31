// @vitest-environment happy-dom

/**
 * The board's row menu. A row opens the session reader when clicked, and the menu lives inside that row, so
 * every menu click has to stay inside the menu and never opens the reader behind it.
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
  // Project settings reads the linked knowledge bases; this layer does not care about content, empty list.
  knowledge: vi.fn(),
  listSessions: vi.fn(),
  readSessionDetail: vi.fn(),
  removeSessions: vi.fn(),
  syncSessions: vi.fn(),
  getSyncProgress: vi.fn(),
  writeText: vi.fn()
}));

vi.mock("../../api/collab-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/collab-client.js")>();
  return { ...actual, createHttpCollabClient: () => mocks };
});

vi.mock("../../app/providers.js", () => ({
  useApiClients: () => ({ clients: { runtimeConfig: {} }, setClients: vi.fn() })
}));

// The board's subject is a project on this computer; sharing only adds its cloud record.
vi.mock("../../state/app-state.js", () => ({
  useOptionalAppState: () => ({
    state: {
      agent: {
        projects: [{ id: "local-1", name: "Memmy项目协作记忆", rootPath: "/tmp/memmy", pinned: false, createdAt: "2026-10-21T03:00:00.000Z" }],
        tasks: []
      }
    },
    dispatch: vi.fn()
  })
}));

// The frame is the app chrome around the board; these tests only need the board.
vi.mock("../app-frame.js", () => ({
  AppFrame: (props: { children: ReactNode }) => <div>{props.children}</div>
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = {
  id: "p-1",
  name: "Memmy项目协作记忆",
  role: "owner",
  memberCount: 2,
  sessionCount: 1,
  createdAt: "2026-10-21T03:00:00.000Z",
  localProjectId: "local-1"
};

const session = {
  id: "s-1",
  projectId: project.id,
  projectName: project.name,
  title: "Memmy项目协作记忆方案",
  lastQuestion: "关于Memmy项目协作事项的部分",
  memberName: "快乐团子",
  mine: true,
  source: "claude_code",
  turnCount: 1,
  lastActiveAt: "2026-10-23T03:11:00.000Z",
  link: "memmy://collab/p-1/s-1",
  shareText: "Memmy 协作会话：Memmy项目协作记忆方案"
};

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

describe("collab session row menu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetCollabProjectsStore();
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: mocks.writeText },
      configurable: true
    });
    mocks.listProjects.mockResolvedValue([project]);
    mocks.knowledge.mockResolvedValue({ bases: [], maxBases: 10, canManage: false });
    mocks.listSessions.mockResolvedValue({ project, sessions: [session], total: 1 });
    mocks.getSyncProgress.mockResolvedValue({ running: false, total: 0, completed: 0, failed: 0 });
    mocks.syncSessions.mockResolvedValue({ uploaded: 0, removed: 0, failed: 0 });
    mocks.readSessionDetail.mockResolvedValue({ session, turns: [] });
    mocks.writeText.mockResolvedValue(undefined);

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
    vi.unstubAllGlobals();
    container.remove();
    resetCollabProjectsStore();
  });

  function row(): HTMLElement {
    const rows = container.querySelectorAll<HTMLElement>("li");
    const target = Array.from(rows).find((entry) => entry.textContent?.includes(session.title));
    expect(target, "会话行应已渲染").toBeTruthy();
    return target!;
  }

  function moreButton(): HTMLElement {
    const button = row().querySelector<HTMLElement>('button[aria-label="更多"]');
    expect(button, "会话行应有「更多」按钮").toBeTruthy();
    return button!;
  }

  async function openMenu(): Promise<void> {
    await act(async () => moreButton().click());
    await flush();
  }

  function menuItem(label: string): HTMLElement | undefined {
    return Array.from(row().querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((entry) => entry.textContent?.trim() === label);
  }

  it("copies the task reference and only shows the toast", async () => {
    await openMenu();
    const copy = menuItem("复制链接");
    expect(copy, "菜单应提供「复制链接」").toBeTruthy();

    await act(async () => copy!.click());
    await flush();

    // The copied text carries the title and the task link, so another Agent can read the full text with
    // `memmy-project session read`.
    expect(mocks.writeText).toHaveBeenCalledWith(session.shareText);
    expect(document.body.textContent).toContain("链接已复制");
    expect(mocks.readSessionDetail).not.toHaveBeenCalled();
    // Copying must not open the reader panel as well: the panel floats over the board and is not a dialog.
    expect(document.querySelector("[data-collab-reader]")).toBeNull();
  });

  it("opens the reader when the row itself is clicked", async () => {
    const title = Array.from(row().querySelectorAll<HTMLElement>("span"))
      .find((entry) => entry.textContent?.trim() === session.title);
    expect(title, "会话行应显示标题").toBeTruthy();

    await act(async () => title!.click());
    await flush();

    expect(mocks.readSessionDetail).toHaveBeenCalledWith(session.id);
  });

  it("jumps to the end of a long session and stays there as deferred replies render", async () => {
    const notifyResize = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: () => void) {}
      observe(target: Element) {
        notifyResize.set(target, this.callback);
      }
      unobserve() {}
      disconnect() {}
    });
    mocks.readSessionDetail.mockResolvedValue({
      session,
      turns: Array.from({ length: 12 }, (_, index) => ({
        question: "再检查一遍",
        reply: "已经检查。",
        steps: [],
        startedAt: new Date(Date.UTC(2026, 9, 26, 15, index)).toISOString()
      }))
    });
    await act(async () => row().querySelector<HTMLElement>("span")!.click());
    await flush();

    const panel = document.querySelector<HTMLElement>("[data-collab-reader]")!;
    const viewport = panel.querySelector<HTMLDivElement>("div[tabindex='-1']")!;
    const content = viewport.firstElementChild!;
    const jump = () => panel.querySelector<HTMLButtonElement>('button[aria-label="跳到底部"]');
    let scrollHeight = 300;
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => scrollHeight },
      clientHeight: { value: 300 }
    });
    expect(jump()).toBeNull();

    scrollHeight = 1200;
    act(() => notifyResize.get(content)!());
    expect(jump()).toBeTruthy();
    act(() => jump()!.click());
    expect(viewport.scrollTop).toBe(900);
    expect(document.activeElement).toBe(viewport);
    expect(jump()).toBeNull();

    scrollHeight = 1500;
    act(() => notifyResize.get(content)!());
    expect(viewport.scrollTop).toBe(1200);
    expect(jump()).toBeNull();

    viewport.scrollTop = 800;
    act(() => viewport.dispatchEvent(new Event("scroll")));
    scrollHeight = 1600;
    act(() => notifyResize.get(content)!());
    expect(viewport.scrollTop).toBe(800);
    expect(jump()).toBeTruthy();
  });

  it("copies the same reference from the reader header", async () => {
    const title = Array.from(row().querySelectorAll<HTMLElement>("span"))
      .find((entry) => entry.textContent?.trim() === session.title);
    await act(async () => title!.click());
    await flush();

    const panel = document.querySelector<HTMLElement>("[data-collab-reader]");
    expect(panel, "只读面板应已打开").toBeTruthy();
    const copy = panel!.querySelector<HTMLElement>('button[aria-label="复制链接"]');
    expect(copy, "只读面板头部应提供复制链接").toBeTruthy();

    await act(async () => copy!.click());
    await flush();

    expect(mocks.writeText).toHaveBeenCalledWith(session.shareText);
    expect(document.body.textContent).toContain("链接已复制");
    // Copying is an action inside the panel: the panel stays open, so reading the last item needs no way
    // back in.
    expect(document.querySelector("[data-collab-reader]")).toBeTruthy();
  });

  it("deletes the selected sessions in one batch", async () => {
    let finishDeletion!: (result: { removed: string[]; failed: [] }) => void;
    mocks.removeSessions.mockImplementation(() => new Promise((resolve) => { finishDeletion = resolve; }));
    const buttonByText = (text: string): HTMLElement | undefined =>
      Array.from(document.querySelectorAll<HTMLElement>("button")).find((entry) => entry.textContent?.trim() === text);

    await act(async () => buttonByText("多选")!.click());
    await flush();
    await act(async () => buttonByText("全选")!.click());
    await flush();
    expect(document.body.textContent).toContain("已选 1 个");
    expect(buttonByText("取消全选")).toBeTruthy();
    await act(async () => buttonByText("取消全选")!.click());
    expect(document.body.textContent).toContain("已选 0 个");
    expect(buttonByText("全选")).toBeTruthy();
    await act(async () => buttonByText("全选")!.click());

    await act(async () => buttonByText("删除")!.click());
    await flush();
    // The confirmation holds a single button named Delete; the other one reads Select.
    const confirm = Array.from(document.querySelectorAll<HTMLElement>(".modal button"))
      .find((entry) => entry.textContent?.trim() === "删除");
    await act(async () => confirm!.click());
    await flush();

    expect(mocks.removeSessions).toHaveBeenCalledWith("p-1", ["s-1"]);
    expect(container.textContent).toContain("正在删除…");
    expect(container.textContent).not.toContain(session.title);
    expect(buttonByText("新建任务")).toBeTruthy();

    await act(async () => finishDeletion({ removed: ["s-1"], failed: [] }));
    expect(document.body.textContent).toContain("已删除 1 个任务");
    expect(container.textContent).not.toContain(session.title);
  });

  it("renders a session as a question and a markdown answer, without tool steps", async () => {
    mocks.readSessionDetail.mockResolvedValue({
      session,
      turns: [
        {
          question: "帮我看下部署 *原样*",
          reply: "可以部署。\n\n- 已带上 `memmy-project`\n- 见 [部署说明](/tmp/deploy.md)",
          steps: ["Bash", "Edit"],
          startedAt: "2026-10-26T15:11:00.000Z"
        },
        {
          question: "",
          reply: "",
          steps: ["ReadFile"],
          startedAt: "2026-10-26T15:12:00.000Z"
        },
        {
          question: "再确认一下",
          reply: "已经改完。",
          steps: [],
          startedAt: "2026-10-26T15:20:00.000Z"
        }
      ]
    });
    const title = Array.from(row().querySelectorAll<HTMLElement>("span"))
      .find((entry) => entry.textContent?.trim() === session.title);

    await act(async () => title!.click());
    await flush();

    const users = document.querySelectorAll<HTMLElement>('[data-collab-role="user"]');
    const agents = document.querySelectorAll<HTMLElement>('[data-collab-role="agent"]');
    expect(users).toHaveLength(2);
    expect(agents).toHaveLength(2);
    expect(users[0]?.textContent).toContain("帮我看下部署 *原样*");
    expect(users[0]?.querySelector("em")).toBeNull();
    expect(agents[0]?.textContent).toContain("Claude Code");
    expect(agents[0]?.querySelector("code")?.textContent).toBe("memmy-project");
    expect([...agents[0]!.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "已带上 memmy-project",
      "见 部署说明"
    ]);
    expect(agents[0]?.querySelector("a")).toBeNull();
    expect(agents[0]?.querySelector("button")).toBeNull();
    expect(agents[1]?.textContent).toContain("已经改完。");
    expect(document.body.textContent).toContain("第 1 轮");
    expect(document.body.textContent).toContain("第 2 轮");
    expect(document.body.textContent).not.toContain("第 3 轮");
    expect(document.body.textContent).not.toContain("执行步骤");
    expect(document.body.textContent).not.toContain("Bash");
    expect(document.body.textContent).not.toContain("ReadFile");
    expect(document.body.textContent).not.toContain("回复");
  });

  it("tells the reader when only the recent turns are kept", async () => {
    mocks.readSessionDetail.mockResolvedValue({ session: { ...session, trimmed: true }, turns: [] });
    const title = Array.from(row().querySelectorAll<HTMLElement>("span"))
      .find((entry) => entry.textContent?.trim() === session.title);

    await act(async () => title!.click());
    await flush();

    // Above the capacity cap the cloud keeps only recent rounds, and the reader dialog has to say so.
    expect(document.body.textContent).toContain("该任务仅保留近期记录");
  });

  it("closes the menu without opening the reader when the backdrop is clicked", async () => {
    await openMenu();
    const backdrop = row().querySelector<HTMLElement>('button[aria-label="取消"]');
    expect(backdrop, "菜单打开时应有遮罩").toBeTruthy();

    await act(async () => backdrop!.click());
    await flush();

    expect(menuItem("继续任务")).toBeUndefined();
    expect(mocks.readSessionDetail).not.toHaveBeenCalled();
  });
});
