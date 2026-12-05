// @vitest-environment happy-dom

/**
 * The board pages by member: the first request carries a window of members with five rows each, and a footer loads
 * ten more members at a time. A section loading its own next rows asks for that one member.
 *
 * These cases guard the two behaviours the paging exists for: opening the board must not pull every task of the
 * project, and every further click must ask only for what it adds.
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
  listAddedAgents: vi.fn().mockResolvedValue([]),
  knowledge: vi.fn(),
  listMembers: vi.fn(),
  listSessions: vi.fn(),
  removeSessions: vi.fn(),
  getSyncProgress: vi.fn(),
  syncSessions: vi.fn(),
  createProject: vi.fn(),
  bindLocalProject: vi.fn(),
  deleteProject: vi.fn(),
  listLocalSessions: vi.fn(),
  getLinks: vi.fn(),
  listProjectTasks: vi.fn(),
  saveProjectTasks: vi.fn()
}));

vi.mock("../../api/collab-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/collab-client.js")>();
  return { ...actual, createHttpCollabClient: () => mocks };
});

vi.mock("../../app/providers.js", () => ({
  useApiClients: () => ({ clients: { runtimeConfig: {}, memmyAgent: null }, setClients: vi.fn() })
}));

vi.mock("../app-frame.js", () => ({
  AppFrame: (props: { children: ReactNode }) => <div>{props.children}</div>
}));

const PROJECT = {
  id: "local-1",
  name: "MemOS产品",
  rootPath: "/Users/me/MemOS-WorkSpace",
  pinned: false,
  createdAt: "2026-10-21T03:00:00.000Z"
};

const CLOUD_PROJECT = {
  id: "cloud-1",
  name: PROJECT.name,
  role: "owner",
  memberCount: 62,
  sessionCount: 500,
  createdAt: "2026-10-23T03:00:00.000Z",
  localProjectId: PROJECT.id
};

/** One task row as the cloud sends it; only the fields the board uses are needed here. */
function task(id: string, memberId: number, memberName: string, mine: boolean, at: string) {
  return {
    id,
    projectId: CLOUD_PROJECT.id,
    projectName: CLOUD_PROJECT.name,
    title: `任务 ${id}`,
    lastQuestion: "一句话说明",
    memberName,
    memberId,
    mine,
    source: "memmy",
    turnCount: 3,
    lastActiveAt: at,
    trimmed: false,
    link: `https://example.test/api/s/${id}`,
    shareText: `【Memmy】任务 ${id}`
  };
}

vi.mock("../../state/app-state.js", () => ({
  useOptionalAppState: () => ({
    state: { agent: { projects: [PROJECT], tasks: [] } },
    dispatch: vi.fn()
  })
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  }
}

describe("collab board member paging", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCollabProjectsStore();
    mocks.listProjects.mockResolvedValue([CLOUD_PROJECT]);
    mocks.knowledge.mockResolvedValue({ bases: [], maxBases: 10, canManage: false });
    mocks.listMembers.mockResolvedValue({ canManage: false, members: [], requests: [] });
    mocks.getSyncProgress.mockResolvedValue({ running: false, total: 0, completed: 0, failed: 0 });
    mocks.syncSessions.mockResolvedValue({ uploaded: 0, removed: 0, failed: 0 });
    mocks.createProject.mockResolvedValue({ project: { ...CLOUD_PROJECT, localProjectId: null } });
    mocks.bindLocalProject.mockResolvedValue(undefined);
    mocks.deleteProject.mockResolvedValue({ instructions: "none" });
    mocks.listLocalSessions.mockResolvedValue({ sessions: [], refreshing: false });
    mocks.getLinks.mockResolvedValue({ groups: [], sessions: [] });
    mocks.listProjectTasks.mockResolvedValue([]);
    mocks.saveProjectTasks.mockResolvedValue({ uploaded: 0, removed: 0, failed: 0, started: 0 });
    mocks.listSessions.mockResolvedValue({
      project: CLOUD_PROJECT,
      // The first window: fifty members, of whom two have tasks.
      sessions: [
        task("s-mine", 7, "我", true, "2026-10-23T03:00:00.000Z"),
        task("s-b", 8, "用户B", false, "2026-10-22T03:00:00.000Z")
      ],
      total: 2,
      memberCounts: { "7": 500, "8": 3 },
      membersLoaded: 50,
      membersTotal: 62,
      hasMoreMembers: true,
      sessionsPerMemberRow: 5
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

  async function renderBoard() {
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabPage />
        </I18nProvider>
      );
    });
    await flush();
  }

  function button(label: string): HTMLElement | null {
    return Array.from(document.querySelectorAll<HTMLElement>("button"))
      .find((element) => element.textContent?.trim() === label) ?? null;
  }

  it("opens with one member window and offers more members instead of every task", async () => {
    await renderBoard();

    // The first read carries a window, not "the whole project".
    expect(mocks.listSessions).toHaveBeenCalledWith(
      CLOUD_PROJECT.id,
      expect.objectContaining({ members: 50, perMember: 5 })
    );
    // Two tasks are on screen, while the counts say one member holds 500.
    expect(document.body.textContent).toContain("任务 s-mine");
    expect(document.body.textContent).toContain("500 个任务");
    // The section says how many remain without having fetched them: 500 in total, one on screen.
    expect(button("展开其余 499 个")).toBeTruthy();
    // And the footer offers the members beyond the window.
    expect(button("展开更多成员任务")).toBeTruthy();
  });

  it("shows only members included in the loaded task windows, including members with zero tasks", async () => {
    const project = { ...CLOUD_PROJECT, memberCount: 51 };
    const members = Array.from({ length: 51 }, (_, index) => ({
      userId: String(index + 1), name: `自测成员 ${index + 1}`, mine: index === 0
    }));
    const firstTask = task("s-mine", 1, "自测成员 1", true, "2026-10-23T03:00:00.000Z");
    const lastTask = task("s-last", 51, "自测成员 51", false, "2026-10-21T03:00:00.000Z");
    mocks.listMembers.mockResolvedValue({ canManage: false, members, requests: [] });
    mocks.listSessions.mockImplementation(async (_id: string, options: { offsetMembers?: number } = {}) =>
      options.offsetMembers === 50
        ? { project, sessions: [lastTask], total: 1, memberCounts: { "51": 1 }, membersLoaded: 51, membersTotal: 51 }
        : {
            project,
            sessions: [firstTask],
            total: 1,
            memberCounts: Object.fromEntries(members.slice(0, 50).map((member) => [member.userId, member.mine ? 1 : 0])),
            membersLoaded: 50,
            membersTotal: 51
          }
    );
    const group = (name: string) => container.querySelector(`[data-collab-member-group="member:${name}"]`);

    await renderBoard();

    expect(container.querySelectorAll("[data-collab-member-group]")).toHaveLength(50);
    expect(group("自测成员 50")?.textContent).toContain("暂无任务");
    expect(group("自测成员 51")).toBeNull();

    await act(async () => button("展开更多成员任务")!.click());

    expect(container.querySelectorAll("[data-collab-member-group]")).toHaveLength(51);
    expect(group("自测成员 51")?.textContent).toContain("任务 s-last");
    expect(button("展开更多成员任务")).toBeNull();
  });

  it("continues after the last loaded member when polling rereads only the first window", async () => {
    const project = { ...CLOUD_PROJECT, memberCount: 111 };
    const firstTask = task("s-mine", 7, "我", true, "2026-10-23T03:00:00.000Z");
    mocks.listSessions.mockImplementation(async (_id: string, options: { offsetMembers?: number; members?: number } = {}) => ({
      project,
      sessions: options.offsetMembers ? [] : [firstTask],
      total: options.offsetMembers ? 0 : 1,
      memberCounts: options.offsetMembers ? {} : { "7": 1 },
      membersLoaded: Math.min(111, (options.offsetMembers ?? 0) + (options.members ?? 50)),
      membersTotal: 111
    }));
    await renderBoard();
    for (let index = 0; index < 6; index += 1) {
      await act(async () => button("展开更多成员任务")!.click());
    }

    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(mocks.listSessions).toHaveBeenLastCalledWith(CLOUD_PROJECT.id, { members: 50, perMember: 5 });
    } finally {
      hidden.mockRestore();
    }

    await act(async () => button("展开更多成员任务")!.click());
    expect(mocks.listSessions).toHaveBeenLastCalledWith(CLOUD_PROJECT.id, { offsetMembers: 110, members: 10, perMember: 5 });
    expect(button("展开更多成员任务")).toBeNull();
  });

  it("refreshes the member count during sync and on completion with the same five rows", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      const sessions = Array.from({ length: 5 }, (_, index) =>
        task(`s-${index}`, 7, "我", true, "2026-10-23T03:00:00.000Z"));
      let count = 44;
      mocks.getSyncProgress.mockResolvedValue({ running: true, total: 98, completed: 84, failed: 0 });
      mocks.listSessions.mockImplementation(async () => ({
        project: { ...CLOUD_PROJECT, memberCount: 1, sessionCount: count },
        sessions,
        total: sessions.length,
        memberCounts: { "7": count },
        membersLoaded: 1,
        membersTotal: 1
      }));

      await renderBoard();
      expect(container.textContent).toContain("正在同步任务 84/98");
      expect(container.textContent).toContain("44 个任务");
      expect(button("展开其余 39 个")).toBeTruthy();

      count = 84;
      await act(async () => vi.advanceTimersByTimeAsync(1_200));
      expect(container.textContent).toContain("84 个任务");
      expect(button("展开其余 79 个")).toBeTruthy();

      mocks.getSyncProgress.mockImplementationOnce(async () => {
        await Promise.resolve();
        count = 98;
        return { running: false, total: 98, completed: 98, failed: 0 };
      });
      await act(async () => vi.advanceTimersByTimeAsync(1_200));

      expect(container.textContent).toContain("98 个任务");
      expect(button("展开其余 93 个")).toBeTruthy();
      expect(container.textContent).not.toContain("正在同步任务");
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it("advances upload progress while a board list request is still in flight", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      mocks.getSyncProgress.mockResolvedValue({ running: true, total: 98, completed: 10, failed: 0 });
      await renderBoard();
      expect(container.textContent).toContain("正在同步任务 10/98");

      const listCallCount = mocks.listSessions.mock.calls.length;
      mocks.listSessions.mockImplementationOnce(() => new Promise(() => {}));
      await act(async () => vi.advanceTimersByTimeAsync(1_200));
      expect(mocks.listSessions).toHaveBeenCalledTimes(listCallCount + 1);

      mocks.getSyncProgress.mockResolvedValue({ running: true, total: 98, completed: 15, failed: 0 });
      await act(async () => vi.advanceTimersByTimeAsync(400));
      expect(container.textContent).toContain("正在同步任务 15/98");
      expect(mocks.listSessions).toHaveBeenCalledTimes(listCallCount + 1);
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it("updates expanded rows and member totals, restoring only the failed deletion", async () => {
    let tasks = Array.from({ length: 8 }, (_, index) =>
      task(`s-${index + 1}`, 7, "我", true, `2026-10-23T03:${String(30 - index).padStart(2, "0")}:00.000Z`));
    mocks.listSessions.mockImplementation(async (_projectId: string, options: { memberId?: number; offset?: number } = {}) => ({
      project: { ...CLOUD_PROJECT, memberCount: 1, sessionCount: tasks.length },
      sessions: options.memberId ? tasks.slice(options.offset) : tasks.slice(0, 5),
      total: options.memberId ? tasks.length - (options.offset ?? 0) : 5,
      memberCounts: { "7": tasks.length },
      membersLoaded: 1,
      membersTotal: 1
    }));
    let finishDeletion!: (result: { removed: string[]; failed: { id: string; message: string }[] }) => void;
    mocks.removeSessions.mockImplementationOnce(() => new Promise((resolve) => { finishDeletion = resolve; }));
    await renderBoard();
    await act(async () => button("展开其余 3 个")!.click());
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
        .find((item) => item.getAttribute("aria-label") === "多选")!.click();
    });
    const row = (id: string) => Array.from(container.querySelectorAll("li"))
      .find((item) => item.querySelector("span")?.textContent === `任务 ${id}` || item.textContent?.includes(`任务 ${id}`));
    await act(async () => {
      row("s-2")!.click();
      row("s-7")!.click();
    });
    await act(async () => button("删除")!.click());
    await act(async () => {
      Array.from(document.querySelectorAll<HTMLButtonElement>(".modal button"))
        .find((item) => item.textContent?.trim() === "删除")!.click();
    });

    expect(mocks.removeSessions).toHaveBeenCalledWith(CLOUD_PROJECT.id, ["s-2", "s-7"]);
    expect(container.textContent).toContain("6 个任务");
    expect(row("s-2")).toBeUndefined();
    expect(row("s-7")).toBeUndefined();
    expect(row("s-8")).toBeTruthy();

    tasks = tasks.filter((item) => item.id !== "s-7");
    await act(async () => finishDeletion({ removed: ["s-7"], failed: [{ id: "s-2", message: "暂时不可用" }] }));
    expect(container.textContent).toContain("7 个任务");
    expect(document.body.textContent).toContain("已删除 1 个，1 个未能删除");
    expect(row("s-2")).toBeTruthy();
    expect(row("s-7")).toBeUndefined();
    expect(row("s-8")).toBeTruthy();
  });

  it("hides the members footer when the first window already holds everyone", async () => {
    // A project of twelve members: the first window carries all of them, so there is nothing further to load and
    // the footer must not appear. Its absence is what tells the reader the board is complete.
    mocks.listSessions.mockResolvedValue({
      project: { ...CLOUD_PROJECT, memberCount: 12 },
      sessions: [task("s-mine", 7, "我", true, "2026-10-23T03:00:00.000Z")],
      total: 1,
      memberCounts: { "7": 1 },
      membersLoaded: 12,
      membersTotal: 12,
      hasMoreMembers: false,
      sessionsPerMemberRow: 5
    });
    await renderBoard();

    expect(mocks.listSessions).toHaveBeenCalledWith(
      CLOUD_PROJECT.id,
      expect.objectContaining({ members: 50, perMember: 5 })
    );
    expect(button("展开更多成员任务")).toBeNull();
  });

  it("hides the footer again once everyone has been loaded", async () => {
    // Fifty-one members: the footer appears, then one click loads the last one and it goes away.
    mocks.listSessions.mockImplementation((_projectId: string, options: { offsetMembers?: number } = {}) => Promise.resolve(
      options.offsetMembers === undefined
        ? {
            project: CLOUD_PROJECT,
            sessions: [task("s-mine", 7, "我", true, "2026-10-23T03:00:00.000Z")],
            total: 1,
            memberCounts: { "7": 1 },
            membersLoaded: 50,
            membersTotal: 51,
            hasMoreMembers: true,
            sessionsPerMemberRow: 5
          }
        : {
            project: CLOUD_PROJECT,
            sessions: [task("s-last", 60, "用户Z", false, "2026-10-20T03:00:00.000Z")],
            total: 1,
            memberCounts: { "60": 1 },
            membersLoaded: 51,
            membersTotal: 51,
            hasMoreMembers: false
          }
    ));
    await renderBoard();
    expect(button("展开更多成员任务")).toBeTruthy();

    await act(async () => button("展开更多成员任务")!.click());
    await flush();

    expect(document.body.textContent).toContain("任务 s-last");
    expect(button("展开更多成员任务")).toBeNull();
  });

  it("appends ten more members per click instead of re-reading the board", async () => {
    // The first window always answers the same way, whoever asks (opening and the poll): this case is about the
    // click that follows. A window request (with `offsetMembers`) carries the member beyond the first fifty.
    const myTask = task("s-mine", 7, "我", true, "2026-10-23T03:00:00.000Z");
    const extraTask = task("s-c", 9, "用户C", false, "2026-10-21T03:00:00.000Z");
    mocks.listSessions.mockImplementation((_projectId: string, options: { offsetMembers?: number } = {}) => Promise.resolve(
      options.offsetMembers === undefined
        ? {
            project: CLOUD_PROJECT,
            sessions: [myTask],
            total: 1,
            memberCounts: { "7": 1 },
            membersLoaded: 50,
            membersTotal: 62,
            hasMoreMembers: true,
            sessionsPerMemberRow: 5
          }
        : {
            project: CLOUD_PROJECT,
            sessions: [extraTask],
            total: 1,
            memberCounts: { "9": 1 },
            membersLoaded: 60,
            membersTotal: 62,
            hasMoreMembers: false
          }
    ));
    await renderBoard();

    await act(async () => button("展开更多成员任务")!.click());
    await flush();

    // The next ask starts at the first window and carries ten members, five rows each.
    expect(mocks.listSessions).toHaveBeenCalledWith(
      CLOUD_PROJECT.id,
      expect.objectContaining({ offsetMembers: 50, members: 10, perMember: 5 })
    );
    // The new member's section appears next to the one already on screen.
    expect(document.body.textContent).toContain("任务 s-c");
    expect(document.body.textContent).toContain("任务 s-mine");

    // Once the poll includes that member, its count replaces the count saved when the section was appended.
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      mocks.listSessions.mockResolvedValueOnce({
        project: CLOUD_PROJECT,
        sessions: [myTask, extraTask],
        total: 2,
        memberCounts: { "7": 1, "9": 3 },
        membersLoaded: 60,
        membersTotal: 62
      });
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      expect(button("展开其余 2 个")).toBeTruthy();
    } finally {
      hidden.mockRestore();
    }
  });

  it("loads one member's own next rows from that member's section", async () => {
    // The window answers the same way to opening and to the poll; only a section request (with `memberId`) gets the
    // next rows of that one member.
    mocks.listSessions.mockImplementation((_projectId: string, options: { memberId?: number } = {}) => Promise.resolve(
      options.memberId === undefined
        ? {
            project: CLOUD_PROJECT,
            sessions: [task("s-b", 8, "用户B", false, "2026-10-22T03:00:00.000Z")],
            total: 1,
            memberCounts: { "8": 8 },
            membersLoaded: 1,
            membersTotal: 1,
            hasMoreMembers: false,
            sessionsPerMemberRow: 5
          }
        : {
            project: CLOUD_PROJECT,
            sessions: [task("s-b6", 8, "用户B", false, "2026-10-20T03:00:00.000Z")],
            total: 1,
            memberTotal: 8,
            hasMore: true
          }
    ));
    await renderBoard();

    await act(async () => button("展开其余 7 个")!.click());
    await flush();

    // One section asks for that member from where it stopped, not for the whole project again.
    expect(mocks.listSessions).toHaveBeenLastCalledWith(
      CLOUD_PROJECT.id,
      expect.objectContaining({ memberId: 8, offset: 1, limit: 10 })
    );
    expect(document.body.textContent).toContain("任务 s-b6");
  });
});
