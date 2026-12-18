// @vitest-environment happy-dom

/**
 * The board's task list is split by member: the person's group comes first and every other member gets
 * one; a group shows five rows by default and expands in place.
 * Rows keep only the time, member information appears once in the group header, and a member who joined
 * without tasks still gets a group that says "no tasks yet".
 */
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardCache } from "../../app/collab-board-cache.js";
import { resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { CollabPage } from "../collab-page.js";
import { ASSIST_PANEL_WIDTH_STORAGE_KEY, READER_PANEL_WIDTH_STORAGE_KEY } from "../collab-reader-resize.js";

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  // Other linked Agents: these cases do not involve them, an empty list is enough.
  listAddedAgents: vi.fn().mockResolvedValue([]),
  listSessions: vi.fn(),
  getSyncProgress: vi.fn(),
  syncSessions: vi.fn(),
  knowledge: vi.fn(),
  getLinks: vi.fn(),
  listProjectTasks: vi.fn(),
  readSessionDetail: vi.fn(),
  listLocalSessions: vi.fn(),
  listMembers: vi.fn(),
  /** The local task list and dispatch used by the sidebar and the board: opening the person's own task has
   * to land on the session page. */
  tasks: [] as Array<{ sessionKey: string; projectId: string | null; title: string; archived?: boolean; updatedAt?: string }>,
  dispatch: vi.fn()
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

vi.mock("../../state/app-state.js", () => ({
  // Inlined in the factory: vi.mock is hoisted to the top of the module, so a module-level constant would
  // be read before it is initialised.
  useOptionalAppState: () => ({
    state: {
      account: { userId: "test-account" },
      agent: {
        projects: [{ id: "local-1", name: "Memmy 开发", rootPath: "/Users/me/Memmy", pinned: false, createdAt: "2026-10-21T03:00:00.000Z" }],
        tasks: mocks.tasks
      }
    },
    dispatch: mocks.dispatch
  })
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLOUD_PROJECT = {
  id: "cloud-1",
  name: "Memmy 开发",
  role: "owner",
  memberCount: 2,
  sessionCount: 3,
  createdAt: "2026-10-23T03:00:00.000Z",
  localProjectId: "local-1"
};

/* The board belongs to a local project and sharing is a layer on top of it; a cloud project hangs off
 * that project through localProjectId (see the mock above). */

/** A moment today, yesterday, or `daysAgo` days back, so the day headings are stable whatever the hour. */
function daysBack(days: number, hour: number, minute: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
}

function session(index: number, input: { title: string; lastQuestion: string; mine: boolean; lastActiveAt: string }) {
  return {
    id: `s-${index}`,
    projectId: CLOUD_PROJECT.id,
    projectName: CLOUD_PROJECT.name,
    title: input.title,
    lastQuestion: input.lastQuestion,
    memberName: input.mine ? "林晓" : "陈墨",
    mine: input.mine,
    source: "claude_code",
    turnCount: 4,
    lastActiveAt: input.lastActiveAt,
    link: `https://memmy.test/s/s-${index}`,
    shareText: `【Memmy】${input.title}`
  };
}

const SESSIONS = [
  session(1, { title: "事项页的视觉重做", lastQuestion: "C 端产品，高级简约最重要。", mine: true, lastActiveAt: daysBack(0, 9, 5) }),
  session(2, { title: "删除成员权重", lastQuestion: "权重相关的字段和文案都去掉。", mine: true, lastActiveAt: daysBack(1, 14, 20) }),
  session(3, { title: "任务按额度滚动保留", lastQuestion: "每人每项目保留多少个合适？", mine: false, lastActiveAt: daysBack(12, 11, 0) })
];

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

/** The header of a member group, looked up by group key (`me` or `member:<nickname>`). The header is a
 * container with the button role and also carries "Request assist". */
function groupHead(name: string): HTMLElement {
  const section = groupSection(name);
  const head = section.querySelector<HTMLElement>("[data-collab-member-toggle]");
  if (!head) throw new Error(`段落「${name}」没有段头`);
  return head;
}

/** Read a section by its visible name; only the person's own section is selected by its `me` key. */
function groupSection(name: string): HTMLElement {
  const section = name === "me"
    ? document.querySelector<HTMLElement>('[data-collab-member-group="me"]')
    : [...document.querySelectorAll<HTMLElement>("[data-collab-member-group]")]
      .find((node) => node.querySelector("[data-collab-member-name]")?.textContent === name);
  if (!section) throw new Error(`看板里没有「${name}」这一段`);
  return section;
}

/** Group order on the page: read the nickname in the header (the person's own group names them too). */
function groupNames(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-collab-member-group]")]
    .map((node) => node.querySelector("[data-collab-member-name]")?.textContent?.trim() ?? "");
}

/** The task titles inside one group. */
function titlesIn(name: string): string[] {
  const section = groupSection(name);
  return [...section.querySelectorAll<HTMLElement>("li")]
    .map((node) => node.querySelector<HTMLElement>("[data-collab-row-title]")?.textContent?.trim() ?? "")
    .filter(Boolean);
}

/** Types into the search box and presses Enter to run one search. */
async function typeSearch(text: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>("input[aria-label='搜索任务标题、问题或成员']")!;
  await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
  // A React controlled input only updates state through the native setter.
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

/**
 * The explanation card of an empty filter: title, body and icon. lucide adds only one shared lucide
 * class, so the three kinds are told apart by the shape inside the svg: a circle with cx=11 for search,
 * one path for a single person and several paths for members.
 */
function filterEmptyCard(): { kind?: string; title: string; body: string; iconKind: string } {
  const card = document.querySelector<HTMLElement>("[data-collab-filter-empty]");
  if (!card) throw new Error("没有筛选空的说明卡片");
  const icon = card.querySelector("svg");
  if (!icon) throw new Error("说明卡片没有图标");
  const firstPath = icon.querySelector("path")?.getAttribute("d") ?? "";
  const title = card.querySelector("b");
  return {
    kind: card.dataset.collabFilterEmpty,
    title: title?.textContent ?? "",
    // The explanation sits in the span right after the title (the icon is a span too, so finding it by the
    // title is safer).
    body: title?.nextElementSibling?.textContent ?? "",
    iconKind: icon.querySelector("circle[cx='11']") ? "search" : firstPath.startsWith("M19 21") ? "user" : "users"
  };
}

describe("collab task list", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tasks = [];
    resetCollabProjectsStore();
    mocks.listProjects.mockResolvedValue([CLOUD_PROJECT]);
    mocks.listSessions.mockResolvedValue({ project: CLOUD_PROJECT, sessions: SESSIONS, total: SESSIONS.length });
    mocks.getSyncProgress.mockResolvedValue({ running: false, total: 0, completed: 0, failed: 0 });
    mocks.syncSessions.mockResolvedValue({ uploaded: 0, removed: 0, failed: 0 });
    mocks.knowledge.mockResolvedValue({ bases: [], maxBases: 10, canManage: false });
    mocks.getLinks.mockResolvedValue({ groups: [], sessions: [] });
    mocks.listProjectTasks.mockResolvedValue([]);
    mocks.readSessionDetail.mockResolvedValue({ session: SESSIONS[2], turns: [] });
    // The empty state's "Link tasks" opens the link dialog, which first reads the local tasks of other Agents.
    mocks.listLocalSessions.mockResolvedValue({ sessions: [], refreshing: false });
    // No pending request by default: a polling board must not change another case's interface.
    mocks.listMembers.mockResolvedValue({
      project: CLOUD_PROJECT,
      joinMode: "approval",
      canManage: true,
      members: [],
      requests: []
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

  async function renderBoard(): Promise<void> {
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabPage />
        </I18nProvider>
      );
    });
    await flush();
  }
  it("restores the default window before refresh, independent of search and the previous renderer", async () => {
    const page = { project: CLOUD_PROJECT, sessions: SESSIONS, sessionsPerMember: 100, total: SESSIONS.length };
    mocks.listSessions.mockImplementation(async (_id, options) => options?.query ? { ...page, sessions: [], total: 0 } : page);
    await renderBoard();
    await typeSearch("不存在");
    await flush();
    expect(container.querySelectorAll("[data-collab-row-title]")).toHaveLength(0);
    await act(async () => root.render(null));
    const cache = boardCache("test-account", CLOUD_PROJECT.id);
    cache.page = undefined;
    cache.members = undefined;
    let resolve!: (value: typeof page) => void;
    const pending = new Promise<typeof page>((done) => { resolve = done; });
    mocks.listSessions.mockReturnValue(pending);
    await renderBoard();
    expect(titlesIn("林晓")).toEqual(["事项页的视觉重做", "删除成员权重"]);
    expect(container.textContent).not.toContain("加载中");
    await act(async () => resolve({ ...page, sessions: [], total: 0 }));
    expect(container.querySelectorAll("[data-collab-row-title]")).toHaveLength(0);
    expect(cache.page?.total).toBe(0);
  });

  it("keeps task cards on network failure but drops them after access is revoked", async () => {
    await renderBoard();
    await act(async () => root.render(null));
    mocks.listSessions.mockRejectedValue(new Error("offline"));
    await renderBoard();
    expect(titlesIn("林晓")).toHaveLength(2);
    await act(async () => root.render(null));
    const cache = boardCache("test-account", CLOUD_PROJECT.id);
    mocks.listSessions.mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
    await renderBoard();
    expect(cache.controller.signal.aborted).toBe(true);
    expect(container.textContent).not.toContain("事项页的视觉重做");
    expect(boardCache("test-account", CLOUD_PROJECT.id).read("tasks", (raw) => raw)).toBeUndefined();
  });

  it("does not let a slow opening request overwrite a later post-upload list", async () => {
    const previous = { project: CLOUD_PROJECT, sessions: SESSIONS, total: SESSIONS.length };
    let finish!: (value: typeof previous) => void;
    mocks.listSessions.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ ...previous, total: 0, sessions: [] });
    await renderBoard();
    await act(async () => finish(previous));
    expect(container.querySelectorAll("[data-collab-row-title]")).toHaveLength(0);
    expect(boardCache("test-account", CLOUD_PROJECT.id).page?.total).toBe(0);
  });

  it("splits the board into one section per member, with your own section first", async () => {
    await renderBoard();
    // Lin Xiao (the person) comes first, Chen Mo after; the headers carry the name and the count.
    expect(groupNames()).toEqual(["林晓", "陈墨"]);
    expect(container.querySelectorAll("li")).toHaveLength(3);
    expect(titlesIn("林晓")).toEqual(["事项页的视觉重做", "删除成员权重"]);
    expect(titlesIn("陈墨")).toEqual(["任务按额度滚动保留"]);
    // The pager is gone: the whole list arrives in one payload.
    expect(document.body.textContent).not.toContain("下一页");
    expect(document.body.textContent).not.toContain("共 3 个任务");
  });

  it("writes the member once in the section head and only the time on each row", async () => {
    await renderBoard();
    const row = [...container.querySelectorAll<HTMLElement>("li")]
      .find((node) => node.textContent?.includes("事项页的视觉重做"))!;
    // A row no longer repeats the nickname and has no avatar; the time is still there.
    expect(row.textContent).not.toContain("林晓 ·");
    expect(row.querySelector("img, span[aria-hidden='true'].avatar")).toBeNull();
    expect(row.textContent).toMatch(/\d{2}:\d{2}/);
    // One header: name, count and avatar.
    expect(groupHead("林晓").textContent).toContain("林晓");
    expect(groupHead("林晓").textContent).toContain("2 个任务");
  });

  it("shows five rows per member and reveals ten more per click", async () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      ...SESSIONS[0]!,
      id: `mine-${index}`,
      title: `我的任务 ${index + 1}`,
      lastActiveAt: daysBack(0, 9 + (index % 10), index)
    }));
    mocks.listSessions.mockResolvedValue({ project: CLOUD_PROJECT, sessions: many, total: many.length });
    await renderBoard();

    expect(container.querySelectorAll("li")).toHaveLength(5);
    expect(document.body.textContent).toContain("展开其余 15 个");
    // With nothing expanded there is no collapse action: once the whole group is visible a button is unneeded.
    expect([...document.querySelectorAll("button")].filter((node) => node.textContent?.trim() === "收起")).toHaveLength(0);

    const more = (): HTMLButtonElement => [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((node) => node.textContent?.trim().startsWith("展开其余"))!;
    await act(async () => more().click());
    // Ten more at a time: five becomes fifteen, and the rest is recomputed from the count.
    expect(container.querySelectorAll("li")).toHaveLength(15);
    expect(document.body.textContent).toContain("展开其余 5 个");

    await act(async () => more().click());
    expect(container.querySelectorAll("li")).toHaveLength(20);
    // Once everything is shown there is nothing left to expand, and the collapse action on the right stays.
    expect(document.body.textContent).not.toContain("展开其余");

    const collapse = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((node) => node.textContent?.trim() === "收起")!;
    await act(async () => collapse.click());
    // Collapsing goes back to the five most recent rows.
    expect(container.querySelectorAll("li")).toHaveLength(5);
    expect(document.body.textContent).toContain("展开其余 15 个");
  });

  it("collapses a whole section to its head and back", async () => {
    await renderBoard();
    expect(titlesIn("陈墨")).toHaveLength(1);

    await act(async () => groupHead("陈墨").click());
    expect(titlesIn("陈墨")).toHaveLength(0);
    expect(groupHead("陈墨").getAttribute("aria-expanded")).toBe("false");
    // The header itself is still there, with both the count and the name visible.
    expect(groupHead("陈墨").textContent).toContain("1 个任务");

    await act(async () => groupHead("陈墨").click());
    expect(titlesIn("陈墨")).toHaveLength(1);
  });

  it("collapses every open section at once and brings them all back", async () => {
    await renderBoard();
    const toggle = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>("[data-collab-groups-toggle]")!;
    expect(toggle().getAttribute("aria-label")).toBe("全部折叠");
    expect(container.querySelectorAll("li")).toHaveLength(3);

    await act(async () => toggle().click());
    // Both groups collapse to their headers: not a single task row is left, and the headers stay.
    expect(container.querySelectorAll("li")).toHaveLength(0);
    expect(groupHead("林晓").getAttribute("aria-expanded")).toBe("false");
    expect(groupHead("陈墨").getAttribute("aria-expanded")).toBe("false");
    // While everything is collapsed the same button becomes "Expand all", and pressing it puts every group
    // back.
    expect(toggle().getAttribute("aria-label")).toBe("全部展开");

    await act(async () => toggle().click());
    expect(container.querySelectorAll("li")).toHaveLength(3);
    expect(toggle().getAttribute("aria-label")).toBe("全部折叠");
  });

  it("hides the collapse-all action while searching, because search ignores the collapse state", async () => {
    await renderBoard();
    expect(document.querySelector("[data-collab-groups-toggle]")).not.toBeNull();

    mocks.listSessions.mockResolvedValue({ project: CLOUD_PROJECT, sessions: [SESSIONS[0]!], total: 1 });
    await typeSearch("视觉");
    await flush();
    expect(document.querySelector("[data-collab-groups-toggle]")).toBeNull();
  });

  it("keeps a section for a member who has joined but has no tasks yet", async () => {
    // The cloud lists three members and only two have tasks: Xu Zhi, who has none, still needs a group,
    // otherwise the board cannot show that she is in the project.
    mocks.listMembers.mockResolvedValue({
      project: CLOUD_PROJECT,
      joinMode: "approval",
      canManage: true,
      members: [
        { userId: "1", name: "林晓", role: "owner", mine: true },
        { userId: "2", name: "陈墨", role: "member", mine: false },
        { userId: "3", name: "许知", role: "member", mine: false }
      ],
      requests: []
    });
    await renderBoard();

    expect(groupNames()).toEqual(["林晓", "陈墨", "许知"]);
    // The header of an empty group says "no tasks yet" instead of showing an empty list row.
    expect(groupHead("许知").textContent).toContain("暂无任务");
    expect(titlesIn("许知")).toEqual([]);
  });

  it("leaves out the members with no tasks while searching", async () => {
    mocks.listMembers.mockResolvedValue({
      project: CLOUD_PROJECT,
      joinMode: "approval",
      canManage: true,
      members: [
        { userId: "1", name: "林晓", role: "owner", mine: true },
        { userId: "3", name: "许知", role: "member", mine: false }
      ],
      requests: []
    });
    await renderBoard();
    expect(groupNames()).toContain("许知");

    mocks.listSessions.mockImplementation(async (_project, options) => {
      // The cloud filters by the query string: this mock returns only matching entries for the same query.
      const hits = options?.query ? [SESSIONS[0]!] : SESSIONS;
      return { project: CLOUD_PROJECT, sessions: hits, total: hits.length };
    });
    await typeSearch("视觉重做");
    await flush();
    // The result is a set of tasks: members without a hit no longer get a group, so results are not diluted.
    expect(groupNames()).toEqual(["林晓"]);
  });

  it("hides a summary that stopped on an agent's task notification", async () => {
    // Cursor writes shell completion notices as one turn, and old records stop their summary on those tags;
    // the task row keeps only the title.
    const notified = session(9, {
      title: "Codex login record removal",
      lastQuestion: "<timestamp>Friday, Oct 30, 2026, 12:08 PM (UTC+8)</timestamp> <system_notification> The following task has finished.",
      mine: true,
      lastActiveAt: daysBack(0, 12, 8)
    });
    mocks.listSessions.mockResolvedValue({ project: CLOUD_PROJECT, sessions: [notified], total: 1 });
    await renderBoard();

    expect(container.textContent).toContain("Codex login record removal");
    expect(container.textContent).not.toContain("<timestamp>");
    expect(container.textContent).not.toContain("system_notification");
  });

  it("shows the join requests waiting on the invite button, without opening the dialog", async () => {
    mocks.listMembers.mockResolvedValue({
      project: CLOUD_PROJECT,
      joinMode: "approval",
      canManage: true,
      members: [],
      requests: [
        { userId: "10", name: "苏禾", inviterName: "林晓", createdAt: null },
        { userId: "11", name: "许一", inviterName: "林晓", createdAt: null }
      ]
    });
    await renderBoard();
    const invite = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((element) => element.textContent?.includes("邀请"));
    expect(invite, "看板头部应有「邀请」入口").toBeTruthy();
    expect(invite!.title).toBe("2 个加入申请待审核");
    expect(invite!.textContent).toContain("2");
  });

  it("keeps only the members whose tasks match the search, and counts the matches", async () => {
    const matched = [
      session(11, { title: "退款回调重试", lastQuestion: "重试三次后放弃。", mine: true, lastActiveAt: daysBack(0, 10, 0) }),
      session(12, { title: "退款回调的日志", lastQuestion: "把请求体和响应都记下来。", mine: false, lastActiveAt: daysBack(1, 10, 0) })
    ];
    mocks.listSessions.mockImplementation(async (_project, options) => {
      // The cloud filters by the query string: this mock returns only matching entries for the same query.
      const hits = options?.query ? matched : SESSIONS;
      return { project: CLOUD_PROJECT, sessions: hits, total: hits.length };
    });
    await renderBoard();

    await typeSearch("退款");
    await flush();

    expect(groupNames()).toEqual(["林晓", "陈墨"]);
    // The header now reports the number of hits instead of the total.
    expect(groupHead("林晓").textContent).toContain("命中 1 个");
    expect(groupHead("陈墨").textContent).toContain("命中 1 个");
    // Search spans all members: one local filter and one cloud query, and neither carries the member
    // parameter afterwards.
    expect(mocks.listSessions).toHaveBeenLastCalledWith(CLOUD_PROJECT.id, { query: "退款" });
  });

  it("explains an empty result under the search box, with the query in the title", async () => {
    mocks.listSessions.mockResolvedValue({ project: CLOUD_PROJECT, sessions: [], total: 0 });
    await renderBoard();

    await typeSearch("退款回调");
    await flush();

    const card = filterEmptyCard();
    expect(card.kind).toBe("search");
    expect(card.iconKind).toBe("search");
    expect(card.title).toBe("没有匹配「退款回调」的任务");
    expect(card.body).toBe("换个关键词试试，或清除搜索。");
    // An empty result draws no group header at all.
    expect(groupNames()).toEqual([]);
  });

  it("keeps the search out of the way while selecting", async () => {
    await renderBoard();
    const selectButton = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent?.trim() === label)!;

    await act(async () => selectButton("多选").click());
    expect(document.querySelector("input[aria-label='搜索任务标题、问题或成员']")).toBeNull();
    await act(async () => selectButton("取消").click());
    expect(document.querySelector("input[aria-label='搜索任务标题、问题或成员']")).not.toBeNull();
  });

  it("selects and clears only your own tasks across every section", async () => {
    await renderBoard();
    const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent?.trim() === label);

    await act(async () => button("多选")!.click());
    const checks = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    // Only the person's own two tasks are selectable; other people's tasks have no checkbox.
    expect(checks).toHaveLength(2);
    // The checkbox sits in an outer slot: it floats in the blank space on the left of the row and the title
    // does not shift for it (see .rowCheckSlot).
    expect(checks[0]!.parentElement?.tagName).toBe("SPAN");
    await act(async () => checks[0]!.click());
    expect(document.body.textContent).toContain("已选 1 个");
    expect(button("全选")).toBeTruthy();

    await act(async () => button("全选")!.click());
    expect(checks.every((check) => check.checked)).toBe(true);
    expect(document.body.textContent).toContain("已选 2 个");
    expect(button("取消全选")).toBeTruthy();
    await act(async () => button("取消全选")!.click());
    expect(checks.every((check) => !check.checked)).toBe(true);
    expect(button("全选")).toBeTruthy();
  });

  it("opens the member's own Memmy task in its conversation page instead of the read-only panel", async () => {
    // A task the person created in Memmy keeps its body locally: opening it goes straight to the session
    // page, with no read-only panel first.
    const own = { ...SESSIONS[1]!, source: "memmy", conversationId: "chat-7" };
    mocks.listSessions.mockResolvedValue({ project: CLOUD_PROJECT, sessions: [own], total: 1 });
    mocks.tasks = [{ sessionKey: "websocket:chat-7", projectId: "local-1", title: own.title }];
    await renderBoard();

    const title = Array.from(document.querySelectorAll<HTMLElement>("span"))
      .find((element) => element.textContent?.trim() === own.title);
    expect(title, "列表应显示这条任务").toBeTruthy();
    await act(async () => title!.click());
    await flush();

    expect(mocks.readSessionDetail).not.toHaveBeenCalled();
    expect(document.querySelector("[data-collab-reader]")).toBeNull();
    // Without an available Agent client only the page switch happens, but the switch really happens.
    expect(mocks.dispatch).toHaveBeenCalled();
  });

  it("opens someone else's session as a floating panel, not a dialog", async () => {
    // Other people's tasks in the cloud are read in a panel that floats on the right: the board stays put,
    // and it is neither a drawer nor a centered dialog.
    mocks.readSessionDetail.mockResolvedValue({
      session: SESSIONS[2],
      turns: [
        { question: "每人每项目保留多少个？", reply: "先按 20 个滚动保留。", steps: ["Bash"], startedAt: "2026-10-26T15:11:00.000Z" },
        { question: "超出的怎么处理？", reply: "丢弃最早的一轮。", steps: [], startedAt: "2026-10-26T15:20:00.000Z" }
      ]
    });
    await renderBoard();
    const title = Array.from(document.querySelectorAll<HTMLElement>("span"))
      .find((element) => element.textContent?.trim() === SESSIONS[2]!.title);
    expect(title, "列表应显示这条任务").toBeTruthy();

    await act(async () => title!.click());
    await flush();

    const panel = document.querySelector<HTMLElement>("[data-collab-reader]");
    expect(panel, "读取视图应作为浮起的面板出现").toBeTruthy();
    // The panel floats over the page instead of taking the whole screen: no .modal and no modal declaration.
    expect(document.querySelector(".modal")).toBeNull();
    expect(panel!.getAttribute("aria-modal")).toBe("false");
    expect(panel!.querySelector("h2")?.textContent).toBe(SESSIONS[2]!.title);
    expect(panel!.textContent).toContain("仅供查看");
    // Rounds as usual: one question row and one reply row, with no tool steps.
    expect(panel!.querySelectorAll('[data-collab-role="user"]')).toHaveLength(2);
    expect(panel!.querySelectorAll('[data-collab-role="agent"]')).toHaveLength(2);
    expect(panel!.textContent).toContain("第 1 轮");
    expect(panel!.textContent).not.toContain("Bash");
    // One task names its Agent once.
    expect(panel!.textContent?.match(/Claude Code/g) ?? []).toHaveLength(1);

    // Drag the left edge to widen it: the width is stored locally and kept separately from the assist
    // session.
    const handle = panel!.querySelector<HTMLElement>("[role='separator']")!;
    expect(handle.getAttribute("aria-label")).toBe("调整任务面板宽度");
    expect(panel!.style.width).toBe("520px");
    await act(async () => {
      handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 600 }));
    });
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 500 }));
      window.dispatchEvent(new PointerEvent("pointerup", { clientX: 500 }));
    });
    expect(panel!.style.width).toBe("620px");
    expect(window.localStorage.getItem(READER_PANEL_WIDTH_STORAGE_KEY)).toBe("620");
    // The assist session width does not follow.
    expect(window.localStorage.getItem(ASSIST_PANEL_WIDTH_STORAGE_KEY)).not.toBe("620");
    window.localStorage.removeItem(READER_PANEL_WIDTH_STORAGE_KEY);

    // Esc closes it and the panel returns to the board.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    await flush();
    expect(document.querySelector("[data-collab-reader]")).toBeNull();
  });
});
