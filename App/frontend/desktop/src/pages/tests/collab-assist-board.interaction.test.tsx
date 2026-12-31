import deepseekLogo from "../../assets/agent-logos/deepseek-harness.svg";
// @vitest-environment happy-dom

/**
 * Where member assist lives in a collaboration project: the board lists only tasks, and assist starts
 * from a member group header; waiting requests are announced above the task list, history in settings.
 *
 * All three share one premise: assist is visible only to its requester and executor, so none belongs in a group.
 */
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistRequest, AssistThread } from "../../api/collab-client.js";
import { consumeAssistFocus, getAssistFocus, requestAssistFocus } from "../../app/collab-assist-focus.js";
import { registerAssistInboxRefresh } from "../../app/collab-assist-refresh.js";
import { resetDemoGuideStore } from "../../app/collab-demo-guide-store.js";
import { resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { CollabPage } from "../collab-page.js";

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  listAddedAgents: vi.fn().mockResolvedValue([]),
  listSessions: vi.fn(),
  listMembers: vi.fn(),
  knowledge: vi.fn(),
  getSyncProgress: vi.fn(),
  syncSessions: vi.fn(),
  getLinks: vi.fn(),
  listProjectTasks: vi.fn(),
  readSessionDetail: vi.fn(),
  assistThreads: vi.fn(),
  assistThread: vi.fn(),
  hideAssistThread: vi.fn(),
  stopAssist: vi.fn(),
  assistAgents: vi.fn().mockResolvedValue({ agents: [], defaultAgent: null }),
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
  useOptionalAppState: () => ({
    state: {
      agent: {
        projects: [{ id: "local-1", name: "Memmy 内测反馈", rootPath: "/tmp/feedback", pinned: false, createdAt: "2026-10-21T03:00:00.000Z" }],
        tasks: [],
        // "Request assist" in a member group header opens a new task: the draft check reads these fields.
        blankDraftActive: false,
        newChatRequestId: 1,
        composerDraftsByScope: {},
        composerPendingAttachmentsByScope: {}
      }
    },
    dispatch: mocks.dispatch
  })
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = {
  id: "p-1",
  name: "Memmy 内测反馈",
  role: "member",
  memberCount: 2,
  sessionCount: 1,
  createdAt: "2026-10-21T03:00:00.000Z",
  localProjectId: "local-1"
};

const REQUESTER = { userId: "7", name: "孙起", mine: false };
const ME = { userId: "8", name: "王雨", mine: true };

const session = {
  id: "s-1",
  projectId: project.id,
  projectName: project.name,
  title: "分享弹窗的排查记录",
  lastQuestion: "分享弹窗点两次会报错",
  memberName: "孙起",
  mine: false,
  source: "memmy",
  turnCount: 2,
  lastActiveAt: "2026-11-05T04:08:00.000Z",
  link: "https://memmy.test/s/s-1",
  shareText: "【Memmy】分享弹窗的排查记录"
};

function request(id: string, status: AssistRequest["status"], overrides: Partial<AssistRequest> = {}): AssistRequest {
  return {
    id, projectId: project.id, projectName: project.name, threadId: `t-${id}`, attempt: 1, via: "DeepSeek Harness",
    title: `协助 ${id}`, reason: "", items: ["看版本"], attachments: null, status, agent: status === "done" ? "memmy" : null, scope: null, grant: null,
    steps: [], reply: "", resultItems: [], files: [], failure: null, requester: REQUESTER, executor: ME, mine: false,
    createdAt: "2026-11-05T04:00:00.000Z", decidedAt: null, finishedAt: status === "done" ? "2026-11-05T04:02:00.000Z" : null,
    sourceTask: null, autoRun: false, decidedMinutes: null, deliveredAt: null,
    ...overrides
  };
}

function thread(latest: AssistRequest, overrides: Partial<AssistThread> = {}): AssistThread {
  return {
    threadId: latest.threadId, projectId: project.id, title: latest.title, via: latest.via, agent: latest.agent,
    scope: latest.scope, grant: latest.grant, status: latest.status, attempt: latest.attempt,
    requester: REQUESTER, executor: ME, mine: false, createdAt: latest.createdAt, lastActiveAt: latest.createdAt,
    requests: [latest], conversationId: null,
    ...overrides
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    if (vi.isFakeTimers()) {
      await act(async () => vi.advanceTimersByTimeAsync(0));
    } else {
      await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
    }
  }
}

function clickText(text: string): void {
  const target = [...document.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent?.trim() === text);
  if (!target) throw new Error(`没有找到按钮「${text}」`);
  act(() => target.click());
}

function clickTextIn(scope: string, text: string): void {
  const container = [...document.querySelectorAll(scope)].at(-1);
  const target = container ? [...container.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent?.trim() === text) : null;
  if (!target) throw new Error(`没有在 ${scope} 里找到按钮「${text}」`);
  act(() => target.click());
}

/** Opens the assist records in project settings. Settings and records are two dialogs; the former collapses first. */
async function openRecords(): Promise<void> {
  act(() => {
    const settings = document.querySelector<HTMLElement>("[data-demo-guide='board-settings']");
    settings?.click();
  });
  await flush();
  const row = document.querySelector<HTMLElement>("[data-collab-assist-records-row]");
  if (!row) throw new Error("项目设置里没有「协助记录」这一行");
  act(() => row.click());
  await flush();
}

function records(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-collab-assist-row]")];
}

describe("assists on the project board", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetCollabProjectsStore();
    window.localStorage.clear();
    mocks.listProjects.mockResolvedValue([project]);
    mocks.knowledge.mockResolvedValue({ bases: [], maxBases: 10, canManage: false });
    mocks.getSyncProgress.mockResolvedValue({ running: false, total: 0, completed: 0, failed: 0 });
    mocks.syncSessions.mockResolvedValue({ uploaded: 0, removed: 0, failed: 0 });
    mocks.getLinks.mockResolvedValue({ groups: [], sessions: [] });
    mocks.listProjectTasks.mockResolvedValue([]);
    mocks.listMembers.mockResolvedValue({ project, joinMode: "approval", canManage: false, members: [], requests: [] });
    mocks.listSessions.mockResolvedValue({ project, sessions: [session], total: 1 });
    mocks.readSessionDetail.mockResolvedValue({ session, turns: [] });

    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetCollabProjectsStore();
    resetDemoGuideStore();
    window.localStorage.clear();
  });

  async function renderBoard(threads: AssistThread[], limit: { maxThreads: number | null; prunedAt: string | null } = { maxThreads: 100, prunedAt: null }): Promise<void> {
    mocks.assistThreads.mockResolvedValue({ threads, open: 0, retentionDays: 30, ...limit });
    mocks.assistThread.mockImplementation(async (_projectId: string, threadId: string) => ({
      thread: { ...threads.find((item) => item.threadId === threadId)!, sourceTask: null },
      serverTime: new Date().toISOString()
    }));
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <CollabPage />
        </I18nProvider>
      );
    });
    await flush();
  }

  it("keeps assists out of the task list and only raises the one waiting for you", async () => {
    const waiting = thread(request("w1", "pending"), { title: "看一下 ~/.memmy 的大小" });
    const done = thread(request("d1", "done"));
    await renderBoard([waiting, done]);

    // Tasks remain the default tab, with no assist tab or assist row.
    expect(document.querySelector("[role='tab'][aria-selected='true']")?.textContent).toBe("任务");
    expect([...document.querySelectorAll("[role='tab']")].map((tab) => tab.textContent)).toEqual(["任务", "事项"]);
    expect(document.body.textContent).toContain("分享弹窗的排查记录");
    expect(records()).toHaveLength(0);
    // The request waiting for your grant is announced above the list; finished ones are not.
    const banner = document.querySelector("[data-collab-assist-waiting]");
    expect(banner?.textContent).toContain("孙起请你协助「看一下 ~/.memmy 的大小」，等你处理");

    // Even when no authorization host is available, "Go handle" still expands the request details.
    clickText("去处理");
    await flush();
    expect(document.querySelector("[data-collab-assist-conversation]")?.textContent).toContain("看一下 ~/.memmy 的大小");
  });

  it("reopens authorization for a pending request from the board", async () => {
    const openAuthorization = vi.fn().mockResolvedValue(true);
    registerAssistInboxRefresh(openAuthorization);
    try {
      await renderBoard([thread(request("w1", "pending"))]);
      clickText("去处理");
      await flush();

      expect(openAuthorization).toHaveBeenCalledWith("w1");
      expect(document.querySelector("[data-collab-assist-conversation]")).toBeNull();
    } finally {
      registerAssistInboxRefresh(null);
    }
  });

  it("opens the assist records when several are waiting, without opening a thread", async () => {
    const first = thread(request("w1", "pending"), { title: "看一下 ~/.memmy 的大小" });
    const second = thread(request("w2", "confirm"), { title: "另一个要确认的请求" });
    await renderBoard([first, second]);

    clickText("去处理");
    await flush();

    expect(document.querySelector("[data-collab-assist-conversation]")).toBeNull();
    const titles = records().map((row) => row.textContent ?? "");
    expect(titles[0]).toContain("看一下 ~/.memmy 的大小");
    expect(titles[1]).toContain("另一个要确认的请求");
  });

  it("does not raise an assist that a timed grant will run on its own", async () => {
    const autoRun = thread(request("a1", "pending", { autoRun: true }));
    await renderBoard([autoRun]);
    expect(document.querySelector("[data-collab-assist-waiting]")).toBeNull();
  });

  it("keeps assists waiting for you first in the records, then running, then finished", async () => {
    const waiting = thread(request("w1", "pending"), { title: "等你授权", lastActiveAt: "2026-10-30T00:00:00.000Z" });
    const running = thread(request("x1", "running", { agent: "memmy" }), { title: "正在执行", lastActiveAt: "2026-11-02T00:00:00.000Z" });
    const finishedOld = thread(request("d1", "done"), { title: "较早结束", lastActiveAt: "2026-11-01T00:00:00.000Z" });
    const finishedNew = thread(request("d2", "done"), { title: "最近结束", lastActiveAt: "2026-11-05T00:00:00.000Z" });
    await renderBoard([finishedOld, waiting, finishedNew, running]);

    await openRecords();

    const titles = records().map((row) => ["等你授权", "正在执行", "最近结束", "较早结束"].find((title) => row.textContent?.includes(title)));
    expect(titles).toEqual(["等你授权", "正在执行", "最近结束", "较早结束"]);
  });

  it("folds requests that never ran and notes when older assists were cleared", async () => {
    const done = thread(request("d1", "done"), { title: "查版本" });
    const rejected = thread(request("r1", "rejected"), { title: "被拒绝的请求" });
    const expired = thread(request("e1", "expired"), { title: "过期的请求" });
    await renderBoard([done, rejected, expired], { maxThreads: 100, prunedAt: "2026-11-05T03:00:00Z" });

    await openRecords();
    expect(records()).toHaveLength(1);
    expect(document.body.textContent).toContain("较早的协助已按项目上限清理（每个项目最多保留 100 次）");

    clickText("另有 2 条没有执行的请求（未允许、已撤回或已过期）");
    expect(records()).toHaveLength(3);
    clickText("收起没有执行的请求");
    expect(records()).toHaveLength(1);
  });

  it("shows a short empty state when there is no assist yet", async () => {
    await renderBoard([]);
    await openRecords();

    // With no records, no extra explanation paragraph appears: just one empty-state sentence, no punctuation.
    expect(records()).toHaveLength(0);
    expect(document.body.textContent).toContain("暂无协助记录");
    expect(document.body.textContent).not.toContain("记录你参与过的协助过程");
  });

  it("deletes a finished assist from the row menu, which offers nothing else", async () => {
    const done = thread(request("d1", "done"), { title: "查版本" });
    const running = thread(request("x1", "running", { agent: "memmy" }), { title: "还在跑" });
    await renderBoard([done, running]);
    mocks.hideAssistThread.mockResolvedValue({ threadId: done.threadId, removed: "deleted" });
    await openRecords();

    const rows = records();
    // A row that has not finished has no menu.
    expect(rows.find((row) => row.textContent?.includes("还在跑"))!.querySelector("[aria-label='更多']")).toBeNull();
    const row = rows.find((item) => item.textContent?.includes("查版本"))!;
    act(() => row.querySelector<HTMLElement>("[aria-label='更多']")!.click());
    const items = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].map((node) => node.textContent);
    expect(items).toEqual(["删除"]);
    clickTextIn("[role='menu']", "删除");
    expect(document.body.textContent).toContain("「查版本」将从你的列表中移除，孙起仍能看到；你们都移除后，记录会被删除。");
    mocks.assistThreads.mockResolvedValue({ threads: [running], open: 1, retentionDays: 30, maxThreads: 100, prunedAt: null });
    clickTextIn("[role='dialog']", "删除");
    await flush();

    expect(mocks.hideAssistThread).toHaveBeenCalledWith("p-1", done.threadId);
    expect(document.body.textContent).toContain("你们都已移除，这次协助的记录已删除");
    expect(records()).toHaveLength(1);
  });

  it("searches the records by title and members", async () => {
    const version = thread(request("d1", "done"), { title: "查版本" });
    const folder = thread(request("d2", "done"), { title: "看安装目录" });
    await renderBoard([version, folder]);
    await openRecords();

    const input = document.querySelector<HTMLInputElement>("input[aria-label='搜索协助标题、背景或成员']");
    if (!input) throw new Error("协助记录里没有搜索框");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "安装");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();

    const titles = records().map((row) => row.textContent ?? "");
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("看安装目录");
  });

  it("removes several finished assists at once and leaves running ones alone", async () => {
    const first = thread(request("d1", "done"), { title: "查版本" });
    const second = thread(request("d2", "done"), { title: "看安装目录" });
    const running = thread(request("x1", "running", { agent: "memmy" }), { title: "还在跑" });
    await renderBoard([first, second, running]);
    mocks.hideAssistThread.mockResolvedValue({ threadId: first.threadId, removed: "hidden" });
    await openRecords();

    clickText("多选");
    await flush();
    // A row that has not finished has no checkbox and does not count toward select-all.
    const runningRow = records().find((row) => row.textContent?.includes("还在跑"))!;
    expect(runningRow.querySelector("input[type='checkbox']")).toBeNull();
    // Select all is a checkbox on the left of the toolbar, on the same line as the rows' own checkboxes.
    const selectAll = document.querySelector<HTMLInputElement>("[role='dialog'] input[type='checkbox'][aria-label='全选']");
    expect(selectAll).toBeTruthy();
    act(() => selectAll!.click());
    await flush();
    expect(document.body.textContent).toContain("已选 2 个");
    expect(document.querySelector<HTMLInputElement>("[role='dialog'] input[type='checkbox'][aria-label='取消全选']")?.checked).toBe(true);

    mocks.assistThreads.mockResolvedValue({ threads: [running], open: 1, retentionDays: 30, maxThreads: 100, prunedAt: null });
    clickTextIn("[role='dialog']", "删除");
    await flush();
    expect(document.body.textContent).toContain("选中的 2 个协助将从你的列表中移除，对方仍能看到；你们都移除后，记录会被删除。");
    clickTextIn("[role='dialog']", "删除");
    await flush();

    expect(mocks.hideAssistThread).toHaveBeenCalledWith("p-1", first.threadId);
    expect(mocks.hideAssistThread).toHaveBeenCalledWith("p-1", second.threadId);
    expect(mocks.hideAssistThread).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("已移除 2 个协助");
  });

  it("opens a thread from the records and removes it only from my own list", async () => {
    const done = thread(request("d1", "done"), { title: "查版本" });
    await renderBoard([done]);
    mocks.hideAssistThread.mockResolvedValue({ threadId: done.threadId, removed: "hidden" });

    await openRecords();
    act(() => records()[0]!.click());
    await flush();

    // The records dialog makes way for the detail: they never stack.
    expect(records()).toHaveLength(0);
    const panel = () => document.querySelector<HTMLElement>("[data-collab-assist-conversation]");
    expect(panel()?.textContent).toContain("查版本");
    const icons = [...panel()!.querySelectorAll("h2 + * img")];
    expect(icons.map((icon) => icon.getAttribute("src"))).toEqual([
      deepseekLogo,
      expect.stringContaining("memmy-app-icon.png")
    ]);
    expect(icons.map((icon) => icon.parentElement?.nextSibling?.textContent)).toEqual(["DeepSeek Harness", "Memmy"]);
    act(() => [...panel()!.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent === "删除")!.click());
    expect(document.querySelector("[data-assist-remove-confirm]")?.textContent)
      .toContain("移除后你不再看到这次协助，孙起仍能看到；你们都移除后，记录会被删除。");
    mocks.assistThreads.mockResolvedValue({ threads: [], open: 0, retentionDays: 30, maxThreads: 100, prunedAt: null });
    act(() => [...document.querySelector("[data-assist-remove-confirm]")!.querySelectorAll<HTMLElement>("button")]
      .find((node) => node.textContent === "删除")!.click());
    await flush();

    expect(mocks.hideAssistThread).toHaveBeenCalledWith("p-1", done.threadId);
    expect(panel()).toBeNull();
    expect(document.body.textContent).toContain("已从你的列表中移除");
  });

  it("counts the assists I took part in on the settings row", async () => {
    await renderBoard([thread(request("d1", "done")), thread(request("w1", "pending"))]);
    act(() => document.querySelector<HTMLElement>("[data-demo-guide='board-settings']")!.click());
    await flush();

    const row = document.querySelector<HTMLElement>("[data-collab-assist-records-row]")!;
    expect(row.textContent).toContain("2");
  });

  it("opens the thread directly when a notification brings you to it", async () => {
    const done = thread(request("d1", "done"), { title: "查版本" });
    requestAssistFocus({ projectId: project.id, threadId: done.threadId });
    await renderBoard([done]);
    await flush();

    // The detail stacks directly on the task list without changing tabs.
    expect(document.querySelector("[data-collab-assist-conversation]")?.textContent).toContain("查版本");
    expect(document.querySelector("[role='tab'][aria-selected='true']")?.textContent).toBe("任务");
    expect(getAssistFocus()).toBeNull();
    consumeAssistFocus();
  });

  /** A member group header, looked up by its stable identity key. */
  function memberHead(key: string): HTMLElement {
    const head = document.querySelector<HTMLElement>(`[data-collab-member-toggle='${key}']`);
    if (!head) throw new Error(`没有找到段头「${key}」`);
    return head;
  }

  function askButton(key: string): HTMLElement | null {
    return memberHead(key).querySelector<HTMLElement>("[data-collab-ask-member]");
  }

  it("puts a request-help button on the row of a member who takes requests, and takes you into a session for her", async () => {
    // The cloud lists only members who turned on "Receive assist requests"; the person is not shown on
    // their own row even when they did.
    mocks.listProjects.mockResolvedValue([
      { ...project, assistReceivers: [ME, { userId: "9", name: "孙起", mine: false }] }
    ]);
    // The person keeps one task so both groups exist, which is what shows that the action only sits on
    // other people's rows.
    mocks.listSessions.mockResolvedValue({
      project,
      sessions: [session, { ...session, id: "s-2", title: "我自己的任务", memberName: "王雨", mine: true }],
      total: 2
    });
    await renderBoard([]);

    // The task list is split by member: Sun Qi has a task so her group exists, and the person's own group
    // has no action to offer.
    expect(askButton("member-name:孙起")?.textContent).toBe("请求协助");
    expect(askButton("me")).toBeNull();

    act(() => askButton("member-name:孙起")!.click());
    await flush();

    // Create the draft, set the project, carry whom this request is for, then return to the session page;
    // no extra confirmation step.
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: "agent/newChatRequested" });
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "agent/draftTargetUpdated",
      scopeKey: expect.any(String),
      target: { kind: "project", projectId: "local-1" }
    });
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "agent/assistTargetUpdated",
      scopeKey: expect.any(String),
      target: { userId: "9", name: "孙起", projectName: project.name }
    });
  });

  it("keeps the request-help button off the rows when nobody is taking assist requests", async () => {
    await renderBoard([]);
    expect(document.querySelector("[data-collab-ask-member]")).toBeNull();
  });

  it("reads who takes requests from the member list, so the button shows up right after joining", async () => {
    // The project view is stale on purpose: it is the state right after joining, before the whole project list was
    // read again. The member list polls every few seconds and already knows she takes requests, so the button must be
    // decided by it rather than wait for a list reload that may never happen while the board stays open.
    mocks.listProjects.mockResolvedValue([{ ...project, assistReceivers: [] }]);
    mocks.listMembers.mockResolvedValue({
      project, joinMode: "approval", canManage: false, requests: [],
      members: [
        { userId: ME.userId, name: ME.name, role: "member", mine: true, joinedAt: null, acceptAssist: false, demo: false },
        { userId: REQUESTER.userId, name: REQUESTER.name, role: "member", mine: false, joinedAt: null, acceptAssist: true, demo: false }
      ]
    });
    mocks.listSessions.mockResolvedValue({
      project,
      sessions: [session, { ...session, id: "s-2", title: "我自己的任务", memberName: "王雨", mine: true, memberId: ME.userId }],
      total: 2
    });
    await renderBoard([]);
    await flush();

    expect(askButton(`member:${REQUESTER.userId}`)?.textContent).toBe("请求协助");
    expect(askButton("me")).toBeNull();
  });

  it("takes the button away when the member list says she stopped taking requests", async () => {
    // The receivers carried by the project view still list her while the member list already says she turned it off:
    // the roster wins, which is what keeps a button from lingering until the next whole-list reload.
    mocks.listProjects.mockResolvedValue([{ ...project, assistReceivers: [ME, { userId: REQUESTER.userId, name: REQUESTER.name, mine: false }] }]);
    mocks.listMembers.mockResolvedValue({
      project, joinMode: "approval", canManage: false, requests: [],
      members: [
        { userId: ME.userId, name: ME.name, role: "member", mine: true, joinedAt: null, acceptAssist: false, demo: false },
        { userId: REQUESTER.userId, name: REQUESTER.name, role: "member", mine: false, joinedAt: null, acceptAssist: false, demo: false }
      ]
    });
    await renderBoard([]);
    await flush();

    expect(document.querySelector("[data-collab-ask-member]")).toBeNull();
  });

  it("lets an ordinary member see both switch changes through session polling even when the roster stays stale", async () => {
    vi.useFakeTimers();
    try {
      const off = { ...project, assistReceivers: [] };
      const on = { ...project, assistReceivers: [REQUESTER] };
      const sessions = [{ ...session, memberId: REQUESTER.userId }];
      mocks.listProjects.mockResolvedValue([off]);
      mocks.listSessions.mockResolvedValue({ project: off, sessions, total: 1 });
      mocks.listMembers.mockResolvedValue({
        project: off, joinMode: "approval", canManage: false, requests: [],
        members: [{ ...REQUESTER, role: "member", joinedAt: null, acceptAssist: false, demo: false }]
      });
      await renderBoard([]);
      const ask = () => document.querySelector(`[data-collab-ask-member='${REQUESTER.userId}']`);
      expect(ask()).toBeNull();
      const memberReads = mocks.listMembers.mock.calls.length;
      expect(memberReads).toBeGreaterThan(0);

      mocks.listSessions.mockResolvedValue({ project: on, sessions, total: 1 });
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(ask()?.textContent).toBe("请求协助");

      mocks.listSessions.mockResolvedValue({ project: off, sessions, total: 1 });
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(ask()).toBeNull();
      expect(mocks.listMembers).toHaveBeenCalledTimes(memberReads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes an ordinary member's roster if the older project view omits the receivers", async () => {
    vi.useFakeTimers();
    try {
      let accepting = false;
      mocks.listMembers.mockImplementation(async () => ({
        project, joinMode: "approval", canManage: false, requests: [],
        members: [{ ...REQUESTER, role: "member", joinedAt: null, acceptAssist: accepting, demo: false }]
      }));
      await renderBoard([]);
      const ask = () => document.querySelector(`[data-collab-ask-member='${REQUESTER.userId}']`);
      expect(ask()).toBeNull();
      accepting = true;
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(ask()).not.toBeNull();
      accepting = false;
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(ask()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the tasks, counts and assist recipient separate for accounts with the same nickname", async () => {
    const other = { userId: "9", name: REQUESTER.name, mine: false };
    const shared = { ...project, memberCount: 3, assistReceivers: [other] };
    mocks.listProjects.mockResolvedValue([shared]);
    mocks.listMembers.mockResolvedValue({
      project: shared, joinMode: "approval", canManage: false, requests: [],
      members: [
        { ...REQUESTER, role: "member", joinedAt: null, acceptAssist: false, demo: false },
        { ...other, role: "member", joinedAt: null, acceptAssist: true, demo: false }
      ]
    });
    mocks.listSessions.mockResolvedValue({
      project: shared,
      sessions: [
        { ...session, memberId: REQUESTER.userId },
        { ...session, id: "s-same-name", memberId: other.userId, title: "同名账号的另一条任务" }
      ],
      total: 2,
      memberCounts: { [REQUESTER.userId]: 2, [other.userId]: 1 }
    });
    await renderBoard([]);

    const firstGroup = [...document.querySelectorAll("[data-collab-member-group]")]
      .find((group) => group.textContent?.includes(session.title));
    const secondGroup = [...document.querySelectorAll("[data-collab-member-group]")]
      .find((group) => group.textContent?.includes("同名账号的另一条任务"));
    expect(firstGroup).not.toBe(secondGroup);
    expect(firstGroup?.querySelector("[data-collab-member-count]")?.textContent).toBe("2 个任务");
    expect(secondGroup?.querySelector("[data-collab-member-count]")?.textContent).toBe("1 个任务");
    expect(firstGroup?.querySelector("[data-collab-ask-member]")).toBeNull();
    const ask = secondGroup?.querySelector<HTMLButtonElement>(`[data-collab-ask-member='${other.userId}']`);
    expect(ask).not.toBeNull();
    act(() => ask!.click());
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "agent/assistTargetUpdated", scopeKey: expect.any(String),
      target: { userId: other.userId, name: other.name, projectName: project.name }
    });
  });

  it("puts your own section first even when the session window arrives before the member list", async () => {
    // Right after joining there are no tasks of your own, and the session window often comes back first: your section
    // is then a new key and used to be appended behind everyone already recorded. "You first" has to be applied in the
    // final order, not only while assigning the first appearance.
    mocks.listProjects.mockResolvedValue([{ ...project, assistReceivers: [] }]);
    mocks.listSessions.mockResolvedValue({ project, sessions: [session], total: 1 });
    mocks.listMembers.mockImplementation(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 40));
      return {
        project, joinMode: "approval", canManage: false, requests: [],
        members: [
          { userId: ME.userId, name: ME.name, role: "member", mine: true, joinedAt: null, acceptAssist: false, demo: false },
          { userId: REQUESTER.userId, name: REQUESTER.name, role: "member", mine: false, joinedAt: null, acceptAssist: true, demo: false }
        ]
      };
    });
    await renderBoard([]);
    await flush();
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 60)));
    await flush();

    const groups = [...document.querySelectorAll<HTMLElement>("[data-collab-member-group]")];
    expect(groups[0]?.getAttribute("data-collab-member-group")).toBe("me");
  });

  it("folds and unfolds a member's section from the row itself", async () => {
    await renderBoard([]);
    const head = memberHead("member-name:孙起");
    expect(head.getAttribute("aria-expanded")).toBe("true");

    act(() => head.click());
    await flush();
    expect(memberHead("member-name:孙起").getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("分享弹窗的排查记录");
  });
});
