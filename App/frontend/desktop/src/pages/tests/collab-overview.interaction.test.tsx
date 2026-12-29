// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectMemoryReader, type MemoryTopic } from "../../api/project-memory-reader.js";
import { boardCache, pruneBoardCaches } from "../../app/collab-board-cache.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { CollabOverview } from "../collab-overview.js";
import { activityDay, activityDays, clearOverviewCache, loadOverview, overviewActivity } from "../collab-overview-data.js";

const config = { baseUrl: "http://localhost:19060", localToken: "test" };
const project = { id: "project-a", createdAt: "2026-09-01T12:00:00Z" };
const emptyOverview = "Memmy 整理出进展与结论后，项目相关事项会显示在这里";
const timestamp = (date: Date, hour: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour).toISOString();
const entry = (id: string, content: string, time: string, user_ids = ["u1"]) => ({ id, content, time, user_ids, reason: "" });
const makeTopic = (now = new Date()): MemoryTopic => ({
  id: "topic_1", project_id: project.id, topic_name: "发布流程", topic_summary: "统一发布验证。",
  topic_description: "验证流程已上线。", update_time: timestamp(now, 14),
  decisions: [{ ...entry("d", "发布前先验证。", timestamp(now, 13)), conflicts: [],
    history: [{ ...entry("h", "发布后验证。", timestamp(now, 10)), reason: "提前发现错误。" }] }],
  experiences: [], timeline: [entry("t1", "联调完成。", timestamp(now, 11), ["u1", "u2"]),
    entry("t2", "上线验证完成。", timestamp(now, 12))],
  sources: [{ user_id: ["u1"], agent_id: "memmy", conversation_id: "memmy:1", conversation_key: "scoped-source-key", source_title: "发布联调任务" },
    { user_id: "u1", agent_id: "codex", conversation_id: "codex:2" }]
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("counts actual detail entries and groups feed rows by topic, local day, and activity kind", () => {
  const now = new Date(2026, 11, 9, 16);
  const { days } = activityDays(now);
  const activity = overviewActivity([makeTopic(now)], days);
  expect(days).toHaveLength(7);
  const today = activity.lanes[0]!.days.get(activityDay(now))!;
  expect(today).toMatchObject({ count: 4, userCount: 2 });
  expect(today.top.map((row) => row.kind)).toEqual(["rewrite", "decision", "progress"]);
  expect(activity.feed.map((row) => [row.activity.kind, row.more])).toEqual([["rewrite", 0], ["progress", 1]]);
  expect(activity.feed[0]!.activity.previous?.content).toBe("发布后验证。");
});

it("does not count previews, stops reading old topics, and marks a detail failure as partial", async () => {
  const reader = { versions: vi.fn(), detail: vi.fn() };
  const current = makeTopic(new Date(2026, 11, 9));
  reader.versions.mockResolvedValue({ total: 47, topics: [current, { ...current, id: "failing" },
    { ...current, id: "old", update_time: "2026-10-10T04:00:00Z" }] });
  reader.detail.mockImplementation((id) => id === current.id ? Promise.resolve(current) : Promise.reject(new Error("down")));
  const result = await loadOverview(reader, project.id, "2026-11-12", new AbortController().signal);
  expect(result).toEqual({ topics: [current], total: 47, partial: true, unbound: false });
  expect(reader.versions).toHaveBeenCalledTimes(1);
  expect(reader.detail.mock.calls.map(([id]) => id)).toEqual([current.id, "failing"]);
});

it("rejects a mismatched project in an otherwise valid cloud response", async () => {
  using _fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ topics: [makeTopic()], total: 1 }));
  await expect(createProjectMemoryReader(config, "project-b").list(1, new AbortController().signal)).rejects.toThrow("Project mismatch");
});

describe("the project overview", () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    clearOverviewCache();
    pruneBoardCaches(() => true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  async function render(selectedProject = project, account = "") {
    await act(async () => root.render(<I18nProvider language="zh-CN"><CollabOverview
      scrollRef={{ current: host }} config={config} cache={boardCache(account, selectedProject.id)} project={selectedProject} members={[{ userId: "u1", name: "成员一" }]} /></I18nProvider>));
  }
  async function click(label: string) {
    const button = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(label));
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
  }

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("ranks heatmap topics by updates over the last seven days, including after restoring a cached board", async () => {
    const today = new Date(2026, 11, 23, 12);
    const firstRankedDay = new Date(2026, 11, 17, 12);
    const dayBeforeRankingWindow = new Date(2026, 11, 16, 12);
    vi.setSystemTime(today);
    const recent = makeTopic(firstRankedDay);
    const topics = [
      { ...makeTopic(dayBeforeRankingWindow), id: "older", topic_name: "此前最活跃的事项" },
      { ...makeTopic(today), id: "today", topic_name: "今天活跃的事项", decisions: [] },
      { ...recent, id: "recent", topic_name: "近七天多次更新的事项", decisions: [],
        update_time: timestamp(today, 11), timeline: [...recent.timeline, entry("today-update", "今天完成联调。", timestamp(today, 11))] }
    ];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const topic = topics.find(({ id }) => new URL(String(input)).pathname.endsWith(`/${id}`));
      return Response.json(topic ?? { topics, total: topics.length });
    });
    const laneOrder = () => [...host.querySelectorAll<HTMLElement>("[data-cell][data-today]")]
      .map((cell) => cell.dataset.cell?.split("|")[0]);

    await render(project, "one");
    expect(laneOrder()).toEqual(["recent", "today"]);
    expect(host.querySelectorAll('[data-cell^="recent|"]')).toHaveLength(7);

    await act(async () => root.render(null));
    clearOverviewCache();
    vi.setSystemTime(new Date(2026, 11, 24, 12));
    fetcher.mockRejectedValue(new Error("offline"));
    await render(project, "one");
    expect(laneOrder()).toEqual(["today", "recent"]);
  });

  it("refreshes an open board across midnight, reuses unchanged details and stops when unmounted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 16, 23, 59, 45));
    const topic = makeTopic();
    const next = { ...makeTopic(new Date(2026, 11, 17)), id: "new", topic_name: "今天的进展" };
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 }))
      .mockResolvedValueOnce(Response.json(topic))
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 })) // All topics preload
      .mockResolvedValueOnce(Response.json({ topics: [next, topic], total: 2 }))
      .mockResolvedValueOnce(Response.json(next));
    await render();
    expect(host.textContent).toContain("全部 1 个事项");
    await advance(180_000);
    expect(host.textContent).toContain("全部 2 个事项");
    expect(host.textContent).toContain(next.topic_name);
    expect(host.querySelector('[data-cell="new|2026-12-17"][data-today]')).toBeTruthy();
    await act(async () => root.render(null));
    window.dispatchEvent(new Event("focus"));
    await advance(60_000);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("leaves the cached DOM alone on timeout, without fast retries, and recovers on the next poll", async () => {
    vi.useFakeTimers();
    const topic = makeTopic();
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 }))
      .mockResolvedValueOnce(Response.json(topic))
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 })) // All topics preload
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(Response.json({ topics: [], total: 0 }));
    await render();
    const board = host.innerHTML;
    expect(host.querySelector('button[aria-label="刷新"]')).toBeNull();
    expect(String(fetcher.mock.calls[0]![0])).toContain("view=versions");
    await advance(180_000);
    expect(host.innerHTML).toBe(board);
    await advance(179_999);
    expect(fetcher).toHaveBeenCalledTimes(4);
    await advance(1);
    expect(host.textContent).toBe(emptyOverview);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("ignores rapid focus changes, pauses in the background and coalesces events during slow reads", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    let resolve!: (response: Response) => void;
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ topics: [], total: 0 }))
      .mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
      .mockRejectedValueOnce(new Error("offline"));
    await render();
    await advance(20_000);
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("blur"));
    await advance(190_000);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
    await advance(190_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
    });
    await advance(190_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => resolve(Response.json({ topics: [], total: 0 })));
    await advance(60_000);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(host.textContent).toBe(emptyOverview);
  });

  it("renders stale content synchronously, rechecks the list and replaces only changed details", async () => {
    const first = makeTopic();
    const second = { ...first, id: "second", topic_name: "第二个事项" };
    const updated = { ...second, topic_name: "变更后", update_time: timestamp(new Date(), 15) };
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ topics: [first, second], total: 2 }))
      .mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second));
    await render();
    await act(async () => root.render(null));
    const later = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    let resolve!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
      .mockResolvedValueOnce(Response.json(updated));
    await render();
    expect(host.textContent).toContain(second.topic_name);
    expect(host.textContent).not.toContain("加载中");
    await act(async () => resolve(Response.json({ topics: [first, updated], total: 2 })));
    expect(host.textContent).toContain(updated.topic_name);
    expect(host.textContent).not.toContain(second.topic_name);
    expect(fetcher).toHaveBeenCalledTimes(5);
    await act(async () => root.render(null));
    fetcher.mockResolvedValueOnce(Response.json({ topics: [], total: 0 }));
    await render();
    expect(host.textContent).toBe(emptyOverview);
  });

  it("joins a request that continued across a tab switch and bypasses partial results on retry", async () => {
    const topic = makeTopic();
    let resolve!: (response: Response) => void;
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 }))
      .mockResolvedValueOnce(Response.json(topic));
    await render();
    await act(async () => root.render(null));
    await render();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => resolve(Response.json({ topics: [topic], total: 1 })));
    expect(host.textContent).toContain("部分事项未能读取");
    await click("重试");
    expect(host.textContent).toContain(topic.topic_name);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("restores the visible summary after a restart without persisting sources or full details", async () => {
    const topic = { ...makeTopic(), topic_description: "private-description",
      sources: [{ quote: "private-quote", content: "private-turn" }] };
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 }))
      .mockResolvedValueOnce(Response.json(topic)).mockRejectedValue(new Error("offline"));
    await render(project, "one");
    await act(async () => root.render(null));
    clearOverviewCache();
    const cache = boardCache("one", project.id);
    expect(JSON.stringify(cache.read("overview", (raw) => raw))).not.toContain("private-");
    await render(project, "one");
    expect(host.textContent).toContain(topic.topic_name);
    expect(host.textContent).toContain("上线验证完成");
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(host.querySelector("[data-cell]")).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(3);
    await act(async () => root.render(null));
    await render(project, "two");
    expect(host.textContent).not.toContain(topic.topic_name);
  });

  it("keeps a complete board during partial refresh and never restores a revoked project", async () => {
    const topic = makeTopic();
    const changed = { ...topic, update_time: timestamp(new Date(), 16) };
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ topics: [topic], total: 1 }))
      .mockResolvedValueOnce(Response.json(topic))
      .mockResolvedValueOnce(Response.json({ topics: [changed], total: 1 }))
      .mockRejectedValueOnce(new Error("offline"));
    await render(project, "member");
    await act(async () => root.render(null));
    await render(project, "member");
    expect(host.textContent).toContain(topic.topic_name);
    expect(host.querySelector("[role=alert]")).toBeNull();
    let resolve!: (value: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await act(async () => root.render(null));
    await render(project, "member");
    await act(async () => root.render(null));
    pruneBoardCaches((id) => id === project.id);
    await act(async () => resolve(Response.json({ topics: [], total: 0 })));
    expect(boardCache("member", project.id).read("overview", (raw) => raw)).toBeUndefined();
  });

  it("loads the overview and reads messages for titled sources", async () => {
    const first = makeTopic();
    first.decisions[0].subject = " 发布验证时机 ";
    first.decisions[0].conflicts = [entry("c", "发布时同步验证。", timestamp(new Date(), 12))];
    const second = { ...first, id: "older", topic_name: "早期系统方案" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/project-memory/get/message") {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ project_id: project.id, conversation_id: "scoped-source-key" });
        return Response.json({ message_detail_list: [
          { role: "assistant", content: JSON.stringify([{ type: "text", text: "**已验证发布流程。**\n\n```bash\nnpm test\n```" }]), chat_time: "2026-12-14T10:00:01Z" },
          { role: "user", content: JSON.stringify("请验证发布流程。"), chat_time: "2026-12-14T10:00:00Z" },
          { role: "tool", content: JSON.stringify({ status: "ok" }), chat_time: "2026-12-14T10:00:02Z" },
          { role: "assistant", content: JSON.stringify("[此消息只包含工具调用]"), chat_time: "2026-12-14T10:00:03Z" }
        ] });
      }
      expect(init?.method).toBe("GET");
      expect(url.searchParams.get("project_id")).toBe(project.id);
      if (url.pathname.endsWith("/older")) return Response.json(second);
      if (url.pathname.endsWith("/topic_1")) return Response.json(first);
      return Response.json({ topics: [first, { ...second, update_time: "2026-09-02T10:00:00Z" }], total: 2 });
    });
    await render();
    expect(host.textContent).toContain("最近动态");
    expect(host.textContent).not.toContain("+1 项进展");
    const headings = [...host.querySelectorAll("h3")].map((heading) => heading.textContent);
    expect(headings).toContain("近期活跃");
    expect(headings).toContain("最近动态");
    await click("全部 2 个事项");
    await click("早期系统方案");
    expect(host.textContent).toContain("决策对象发布验证时机发布前先验证。");
    const [conflict, history] = host.querySelectorAll("details");
    expect(conflict.querySelector("summary")?.textContent).toBe("存在不同结论（1）");
    expect(history.querySelector("summary")?.textContent).toBe("修改过 1 次");
    expect(conflict.parentElement).toBe(history.parentElement);
    expect(conflict.open || history.open).toBe(false);
    await act(async () => conflict.querySelector("summary")!.click());
    expect(conflict.open).toBe(true);
    expect(history.open).toBe(false);
    expect(conflict.textContent).toContain("发布时同步验证。");
    await act(async () => history.querySelector("summary")!.click());
    expect(history.open && conflict.open).toBe(true);
    expect(history.textContent).toContain("提前发现错误。");
    expect(host.textContent).toContain("验证流程已上线。");
    await click("发布联调任务");
    const dialog = document.body.querySelector("[role='dialog']")!;
    expect(dialog.querySelector("strong")?.textContent).toBe("已验证发布流程。");
    expect(dialog.querySelector("[data-collab-role=agent]")?.textContent).toContain("npm test");
    expect([...dialog.querySelectorAll("[data-collab-role]")].map(node => node.getAttribute("data-collab-role"))).toEqual(["user", "agent"]);
    expect(dialog.querySelector("[data-collab-role=user]")?.textContent).toBe("请验证发布流程。");
    expect(dialog.querySelector("details")).toBeNull();
    expect(dialog.textContent).not.toContain("此消息只包含工具调用");
    expect(dialog.textContent).not.toContain("status");
  });

  it("opens the first of several sources and steps between them, keeping unrelated references out", async () => {
    const topic = makeTopic();
    const decision = topic.decisions[0]!;
    decision.sources = [{ conversation_key: "scoped-source-key", quote: "决策的原始依据" }];
    decision.history[0]!.source = { conversation_id: "codex:history", quote: "旧结论依据" };
    decision.history[0]!.change_source = { conversation_id: "codex:change", quote: "变更依据" };
    topic.experiences = [{ ...entry("e1", "记录一次经验", timestamp(new Date(), 12)),
      sources: [{ conversation_id: "codex:experience", content: "验证原文" }] }];
    topic.timeline[0] = { ...topic.timeline[0]!, conversation_id: "codex:timeline" };
    const messages = vi.fn().mockImplementation(async () => Response.json({ message_detail_list: [] }));
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/project-memory/get/message") return messages(JSON.parse(String(init?.body)));
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    expect(fetcher.mock.calls.filter(([input]) => new URL(String(input)).pathname.endsWith("/topic_1"))).toHaveLength(1);
    const evidenceButtons = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent === "查看来源");
    const history = host.querySelector("details")!;
    const card = history.parentElement!.parentElement!;
    history.open = true;
    expect(evidenceButtons).toHaveLength(4);
    const decisionButton = evidenceButtons.find(button => card.contains(button) && !history.contains(button))!;
    const historyButton = evidenceButtons.find(button => history.contains(button))!;
    await act(async () => historyButton.click());
    const historyDialog = document.body.querySelector("[role='dialog']")!;
    expect(historyDialog.textContent).toContain("1 / 2");
    expect(historyDialog.querySelector("blockquote")?.textContent).toBe("旧结论依据");
    expect(historyDialog.textContent).not.toContain("变更依据");
    await act(async () => { [...historyDialog.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "下一条来源")!.click(); });
    const nextDialog = document.body.querySelector("[role='dialog']")!;
    expect(nextDialog.textContent).toContain("2 / 2");
    expect(nextDialog.querySelector("blockquote")?.textContent).toBe("变更依据");
    expect(messages.mock.calls.map(([body]) => body.conversation_id)).toEqual(["codex:history", "codex:change"]);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    await act(async () => decisionButton.click());
    // The link lives in the card that folds the history: reading a source leaves the card as it was.
    expect(history.open).toBe(true);
    const dialog = document.body.querySelector("[role='dialog']")!;
    expect(dialog.querySelector("blockquote")?.textContent).toBe("决策的原始依据");
    expect(dialog.textContent).toContain("发布联调任务");
    expect(dialog.textContent).not.toContain("验证原文");
    expect(dialog.textContent).not.toContain("1 / 2");
    expect(messages).toHaveBeenLastCalledWith({ project_id: project.id, conversation_id: "scoped-source-key" });
    expect(document.body.querySelector("[role='dialog'] [role='status']")?.textContent).toBe("未找到来源消息");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.activeElement).toBe(decisionButton);
  });

  it("navigates and highlights citations within a source conversation without reloading it", async () => {
    const observed = new Map<Element, () => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: () => void) {}
      observe(target: Element) {
        observed.set(target, this.callback);
      }
      unobserve() {}
      disconnect() {}
    });
    const topic = makeTopic();
    const conversation_key = "scoped-source-key";
    topic.decisions[0]!.sources = [
      { conversation_key, message_id: "measure" },
      { conversation_id: "codex:2", message_id: "review" },
      { conversation_key },
      { conversation_key, message_id: "legacy-id", role: "assistant", quote: "先展示缓存" }
    ];
    const messages = vi.fn(async (conversation: string) => Response.json({
      message_detail_list: conversation === conversation_key ? [
        { role: "user", message_id: "measure", content: "先测一下耗时？" },
        { role: "assistant", content: "列表耗时超过两秒。" },
        { role: "user", content: "缓存怎么做？" },
        { role: "assistant", content: "先展示缓存，后台检查更新。" }
      ] : [{ role: "user", message_id: "review", content: "再回归一次。" }]
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/get/message")) return messages(JSON.parse(String(init?.body)).conversation_id);
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    await render();
    await click(topic.topic_name);
    await click("查看来源");

    const dialog = document.body.querySelector("[data-collab-reader]")!;
    const viewport = dialog.querySelector<HTMLDivElement>("div[tabindex='-1']")!;
    const jump = () => dialog.querySelector<HTMLButtonElement>("[aria-label='跳到底部']");
    const cited = () => dialog.querySelector("[data-source-message]");
    const previous = dialog.querySelector<HTMLButtonElement>("[aria-label='上一条引用']")!;
    const next = dialog.querySelector<HTMLButtonElement>("[aria-label='下一条引用']")!;
    const first = cited();
    expect(dialog.textContent).toContain("引用 1 / 2");
    expect(first?.textContent).toContain("先测一下耗时？");
    expect(first?.getAttribute("aria-current")).toBe("true");
    expect(scroll.mock.contexts.at(-1)).toBe(first);
    expect(previous.getAttribute("aria-disabled")).toBe("true");

    let scrollHeight = 1200;
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => scrollHeight },
      clientHeight: { value: 300 }
    });
    act(() => observed.get(viewport)!());
    act(() => jump()!.click());
    expect(viewport.scrollTop).toBe(900);
    expect(jump()).toBeNull();

    await act(async () => next.click());
    expect(document.body.querySelector("[data-collab-reader]")).toBe(dialog);
    expect(dialog.textContent).toContain("引用 2 / 2");
    expect(dialog.textContent).toContain("发布联调任务");
    expect(cited()?.textContent).toContain("先展示缓存，后台检查更新。");
    expect(cited()?.textContent).toContain("当前引用");
    expect(first?.hasAttribute("data-source-message")).toBe(false);
    expect(scroll.mock.contexts.at(-1)).toBe(cited());
    expect(scroll).toHaveBeenLastCalledWith({ block: "start", behavior: "smooth" });
    expect(next.getAttribute("aria-disabled")).toBe("true");
    // Content can grow during smooth citation navigation, before any scroll event is delivered.
    scrollHeight = 1600;
    act(() => observed.get(viewport)!());
    expect(viewport.scrollTop).toBe(900);
    expect(jump()).toBeTruthy();

    await act(async () => next.click());
    expect(dialog.textContent).toContain("引用 2 / 2");

    await act(async () => previous.click());
    expect(cited()).toBe(first);
    expect(scroll.mock.contexts.at(-1)).toBe(first);
    expect(messages.mock.calls).toEqual([[conversation_key]]);

    await act(async () => dialog.querySelector<HTMLButtonElement>("[aria-label='下一条来源']")!.click());
    const otherDialog = document.body.querySelector("[data-collab-reader]")!;
    expect(otherDialog.querySelector("[data-source-message]")?.textContent).toContain("再回归一次。");
    expect(otherDialog.querySelector("[aria-label='下一条引用']")).toBeNull();
    expect(otherDialog.querySelector("[aria-label='跳到底部']")).toBeNull();
    expect(messages.mock.calls).toEqual([[conversation_key], ["codex:2"]]);
  });

  it.each([50, 200])("opens %i source messages without a shared board task", async (count) => {
    const topic = makeTopic();
    const source = { conversation_key: "info-only", source_shared: false, message_id: "m1" };
    topic.sources = [source];
    topic.decisions[0]!.sources = [source];
    const messages = Array.from({ length: count }, (_, i) => ({
      role: "user", message_id: `m${i}`, content: `来源消息 ${i}`
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/get/message")) {
        expect(JSON.parse(String(init?.body))).toEqual({ project_id: project.id, conversation_id: "info-only" });
        return Response.json({ message_detail_list: messages });
      }
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    await click("查看来源");
    const reader = document.body.querySelector("[data-collab-reader]")!;
    expect(reader.textContent).toContain(`来源消息 ${count - 1}`);
    expect(reader.querySelector("[data-source-message]")?.textContent).toContain("来源消息 1");
    expect(reader.textContent?.includes("来源会话最多可读 200 条消息")).toBe(count === 200);
  });

  it("shows the whole conversation with the cited turn marked, leaving tool output out", async () => {
    const topic = makeTopic();
    const citedId = "9007199254740995";
    topic.decisions[0]!.sources = [{ conversation_key: "scoped-source-key", message_id: citedId, quote: "仅作摘录" }];
    const row = (role: string, content: string, second: number, message_id?: string) => ({
      role, content, message_id, chat_time: `2026-12-14T10:00:0${second}Z`
    });
    const messages = [
      row("user", "前一轮问题", 0), row("assistant", "前一轮答复", 1),
      row("user", JSON.stringify("请验证发布流程。"), 2),
      row("assistant", JSON.stringify([{ type: "text", text: "=== build output === run build [长内容已截断]" }]), 3),
      row("assistant", JSON.stringify("[可能含凭据的内容未上传]"), 4),
      row("tool", "保留工具角色的返回内容。", 5),
      row("assistant", '[{"type":"input_text","text":"Script completed\\nWall time 0.5 seconds\\nOutput:\\n"},{"type":"input_text","text":"Warning: truncated output\\n旧工具返回', 6),
      row("assistant", "已开始核对。", 7),
      row("assistant", JSON.stringify([{ type: "text", text: "**已验证发布流程。**" }]), 8, citedId),
      row("user", "后一轮问题", 9)
    ].reverse();
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/get/message")) return Response.json({ message_detail_list: messages });
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    await click("查看来源");
    const reader = document.body.querySelector("[data-collab-reader]")!;
    const turn = reader.querySelector("[data-source-reference]")!;
    expect(turn.querySelector("[data-collab-role=user]")?.textContent).toBe("请验证发布流程。");
    const cited = turn.querySelector("[data-source-message]")!;
    expect(cited.querySelector("strong")?.textContent).toBe("已验证发布流程。");
    expect(cited.textContent).toContain("当前引用");
    expect(cited.textContent).not.toContain("已开始核对。");
    expect(turn.querySelector("[data-collab-role=agent]")?.textContent).not.toContain("build output");
    expect(turn.querySelector("details")).toBeNull();
    expect(turn.textContent).not.toContain("build output");
    expect(turn.textContent).not.toContain("可能含凭据的内容未上传");
    expect(turn.textContent).not.toContain("保留工具角色的返回内容");
    expect(turn.textContent).not.toContain("旧工具返回");
    expect(turn.textContent).toContain("当前引用");
    expect(reader.querySelectorAll("[data-source-reference]")).toHaveLength(1);
    // Every reply names its speaker, not only the first one in the panel.
    const replies = [...reader.querySelectorAll("[data-collab-role=agent]")];
    expect(replies).toHaveLength(3);
    expect(replies.every((block) => block.querySelector("[class*=readerAgentHead]")?.textContent?.startsWith("助手"))).toBe(true);
    expect(reader.textContent).toContain("前一轮问题");
    expect(reader.textContent).toContain("后一轮问题");
    expect([...reader.querySelectorAll("button")].some(button => button.textContent?.includes("查看会话"))).toBe(false);
  });

  it("locates a unique quote without message IDs and makes a missing later reply explicit", async () => {
    const topic = makeTopic();
    topic.decisions[0]!.sources = [{ conversation_key: "scoped-source-key", message_id: "not-returned", role: "user", quote: "请再验证" }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/get/message")) return Response.json({ message_detail_list: [
        { role: "user", content: "请再验证。", chat_time: "2026-12-14T10:00:02Z" },
        { role: "assistant", content: "上一轮的答复。请再验证。", chat_time: "2026-12-14T10:00:01Z" }
      ] });
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    await click("查看来源");
    const reader = document.body.querySelector("[data-collab-reader]")!;
    const turn = reader.querySelector("[data-source-reference]")!;
    expect(turn.textContent).toContain("请再验证。");
    expect(turn.querySelector("[role=status]")?.textContent).toBe("这轮提问暂无可显示的回复");
    expect(turn.textContent).not.toContain("上一轮的答复。");
    expect(reader.textContent).toContain("上一轮的答复。");
  });

  it.each(["legacy", "original roles"])("uses the %s message structure to keep tool results out of the conversation", async mode => {
    const topic = makeTopic();
    const legacy = mode === "legacy";
    const quote = "读取到的工具依据。";
    const citedId = "9007199254740996";
    topic.decisions[0]!.sources = [{ conversation_key: "scoped-source-key", message_id: citedId,
      role: legacy ? "assistant" : "tool", quote }];
    const block = (text: string) => JSON.stringify([{ type: "text", text }]);
    const completed = "2026-12-14T10:00:02Z";
    const messages = [
      { role: "user", content: '{"question":"Show the summary"}', chat_time: "2026-12-14T10:00:01Z" },
      { role: legacy ? "assistant" : "tool", content: block("另一个工具返回。"), chat_time: completed },
      { role: "assistant", content: legacy ? '""' : "准备调用工具。", is_tool_call: legacy ? undefined : true, chat_time: completed },
      { role: legacy ? "assistant" : "tool", content: block("### 任意格式的工具返回\n\n" + quote),
        message_id: legacy ? undefined : citedId, chat_time: completed },
      { role: "assistant", content: legacy ? [{ type: "output_text", text: "实际答复会用 [已脱敏] 标记名称。" }] : block('{"answer":"ok"}'),
        is_tool_call: legacy ? undefined : false, chat_time: completed },
      { role: "user", content: "继续", chat_time: "2026-12-14T10:00:03Z" },
      { role: "assistant", content: block("The follow-up answer."), chat_time: "2026-12-14T10:00:04Z" }
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/get/message")) return Response.json({ message_detail_list: messages });
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    await click("查看来源");
    const reader = document.body.querySelector("[data-collab-reader]")!;
    const citedTurn = reader.querySelector("[data-source-reference]")!;
    expect(citedTurn.textContent).toContain("Show the summary");
    expect(citedTurn.textContent).toContain("引用来自本轮的工具结果");
    expect(citedTurn.textContent).toContain(legacy ? "实际答复会用 [已脱敏] 标记名称。" : '{"answer":"ok"}');
    expect(reader.textContent).toContain("The follow-up answer.");
    expect(reader.textContent).not.toContain("准备调用工具");
    expect(reader.textContent).not.toContain("另一个工具返回");
    expect(reader.textContent).not.toContain("任意格式的工具返回");
    expect(reader.textContent).not.toContain(quote);
    expect(reader.textContent).not.toContain("这段引用不在读回的消息里");
  });

  it("restores folded Markdown and renders typed dialogue blocks without control records", async () => {
    const topic = makeTopic();
    const cite = "旧版正文。";
    topic.decisions[0]!.sources = [{ conversation_key: "scoped-source-key", quote: cite }];
    const folded = [
      cite, '::browser-complete{title="检查结束"}',
      "### 1. 展示规则 按当前区域显示。",
      "| 区域 | 结果 | | --- | ---: | | 小窗口 | 9 | | 大窗口 | 15 |",
      "补充说明。 - **列数** 随窗口变化。 - **间距** 保持一致。",
      "<oai-mem-citation>内部出处记录</oai-mem-citation>"
    ].join(" ");
    const messages = [
      { role: "user", content: [{ type: "input_text", text: "https://example.[REDACTED:base64_secret]#ref=hidden，怎么安排？" }] },
      { role: "assistant", content: JSON.stringify(folded) },
      { role: "user", content: "继续" },
      { role: "assistant", is_tool_call: false, content: [
        { type: "reasoning", text: "模型内部内容" },
        { type: "output_text", text: "### 已保留的标题\n\n- 保留手工列表\n- 保留示例 `::browser-complete{title=\"演示\"}`" },
        { type: "tool_call", text: "工具调用正文" }
      ] }
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/get/message")) return Response.json({ message_detail_list: messages });
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    await click("查看来源");
    const reader = document.body.querySelector("[data-collab-reader]")!;
    const cited = reader.querySelector("[data-source-message]")!;
    expect(cited.querySelector("h3")?.textContent).toBe("1. 展示规则");
    expect(cited.querySelectorAll("table tbody tr")).toHaveLength(2);
    expect(cited.querySelectorAll("li")).toHaveLength(2);
    expect(cited.textContent).toContain("按当前区域显示。");
    expect(cited.textContent).not.toContain("检查结束");
    expect(cited.textContent).not.toContain("内部出处记录");
    expect(reader.textContent).toContain("［链接已脱敏］，怎么安排？");
    expect(reader.textContent).not.toContain("#ref=hidden");
    expect(reader.querySelectorAll("h3")[1]?.textContent).toBe("已保留的标题");
    expect(reader.querySelector("code")?.textContent).toBe('::browser-complete{title="演示"}');
    expect(reader.textContent).not.toContain("模型内部内容");
    expect(reader.textContent).not.toContain("工具调用正文");
  });

  it("opens sources without a board task and distinguishes a failed read from an empty result", async () => {
    const topic = makeTopic();
    const attempts = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ message_detail_list: [] }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/project-memory/get/message") {
        expect(JSON.parse(String(init?.body))).toEqual({ project_id: project.id, conversation_id: "codex:2" });
        return attempts();
      }
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    expect(attempts).not.toHaveBeenCalled();
    await click("来源会话");
    const dialog = document.body.querySelector("[role='dialog']")!;
    expect(dialog.querySelector("[role='alert']")?.textContent).toContain("加载失败，请重试");
    await act(async () => { [...dialog.querySelectorAll("button")].find(button => button.textContent === "重试")!.click(); });
    expect(dialog.querySelector("[role='status']")?.textContent).toBe("未找到来源消息");
    expect(dialog.querySelector("[role='alert']")).toBeNull();
    expect(attempts).toHaveBeenCalledTimes(2);
  });

  it("names each source by its task or latest excerpt, with the member, date and cited count", async () => {
    const topic = makeTopic();
    topic.decisions[0]!.sources = [{ conversation_key: "scoped-source-key", quote: "**不需要这两个配置啊**", chat_time: "2026-12-09T06:39:02Z" }];
    topic.experiences = [{ ...entry("e1", "记录一次经验", "2026-12-10T08:05:07Z"),
      sources: [{ conversation_id: "codex:2", content: "我需要测试下 `token` 消耗", chat_time: "2026-12-10T00:05:07Z" }] }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    const rows = [...host.querySelectorAll("button")].filter(button => button.querySelector("b"));
    expect(rows).toHaveLength(2);
    const [task, excerpt] = rows.map(row => row.textContent);
    expect(task).toContain("发布联调任务");
    expect(task).toContain("成员一");
    expect(task).not.toContain("支撑");
    expect(excerpt).toContain("我需要测试下 token 消耗");
    expect(excerpt).not.toContain("`");
    expect(excerpt).toMatch(/成员一 · 12月10日$/);
    expect(host.textContent).not.toContain("不需要这两个配置啊");
  });

  it("sorts all topics by last update across pages and pages the sorted list locally", async () => {
    const base = makeTopic();
    // The cloud returns storage order: the newest topic arrives on the last page.
    const scrambled = Array.from({ length: 41 }, (_, i) => ({
      ...base, id: `topic_${i}`, topic_name: `事项 ${i}`,
      update_time: new Date(Date.now() - (41 - i) * 3_600_000).toISOString()
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/topics/")) return Response.json(base);
      const page = Number(url.searchParams.get("page"));
      return Response.json({ topics: scrambled.slice((page - 1) * 20, page * 20), total: scrambled.length });
    });
    await render();
    await click("全部 41 个事项");

    const names = (host: HTMLElement) => [...host.querySelectorAll("[class*=topicCard]")].map((card) => card.querySelector("strong")?.textContent);
    const sortedNames = scrambled.map((topic) => topic.topic_name).reverse();
    expect(names(host)).toEqual(sortedNames.slice(0, 21));
    expect(host.querySelector("[class*=topicCard][data-featured] strong")?.textContent).toBe("事项 40");
    await click("下一页");
    expect(names(host)).toEqual(sortedNames.slice(21));
    expect(host.querySelector("[data-featured]")).toBeNull();
    const next = [...host.querySelectorAll("button")].find((button) => button.textContent === "下一页");
    expect(next?.disabled).toBe(true);
  });

  it("shares a preload across navigation, waits for out-of-order pages and reuses the sorted result", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const base = makeTopic();
    const topics = Array.from({ length: 81 }, (_, i) => ({
      ...base, id: `t${i}`, topic_name: `事项 ${i}`,
      update_time: new Date(Date.now() - (81 - i) * 1000).toISOString()
    }));
    const requests: number[] = [];
    const replies = new Map<number, (response: Response) => void>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.has("view")) return Response.json({ topics: [base], total: topics.length });
      if (url.pathname.includes("/topics/")) return Response.json(base);
      const page = Number(url.searchParams.get("page"));
      requests.push(page);
      return new Promise<Response>((resolve) => replies.set(page, resolve));
    });
    const finish = async (page: number) => {
      await act(async () => replies.get(page)!(Response.json({
        topics: topics.slice((page - 1) * 20, page * 20), total: topics.length
      })));
    };
    await render();
    await advance(500);
    expect(requests).toEqual([1]);
    await click("全部 81 个事项");
    await finish(1);
    expect(requests).toEqual([1, 2, 3, 4]);
    await finish(4);
    await finish(3);
    expect(host.querySelector("[data-featured]")).toBeNull();
    await click("概览");
    await click("全部 81 个事项");
    await finish(2);
    await finish(5);
    expect(host.querySelector("[data-featured] strong")?.textContent).toBe("事项 80");
    await click("概览");
    await click("全部 81 个事项");
    expect(requests).toEqual([1, 2, 3, 4, 5]);
    expect(host.querySelector("[data-featured] strong")?.textContent).toBe("事项 80");
  });

  it("shows cached topics while refreshing, keeps them on failure, and replaces them on success", async () => {
    const topic = makeTopic();
    vi.useFakeTimers();
    const responses: Array<(response: Response) => void> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith(`/topics/${topic.id}`)) return Response.json(topic);
      if (url.searchParams.get("view") === "versions") return Response.json({ topics: [topic], total: 1 });
      return new Promise<Response>((resolve) => responses.push(resolve));
    });
    const settle = async (response: Response) => {
      expect(responses).toHaveLength(1);
      await act(async () => { responses.shift()!(response); });
    };
    const card = () => host.querySelector("button[class*=topicCard]");

    await render();
    await click("全部 1 个事项");
    expect(card()).toBeNull();
    await settle(Response.json({ topics: [topic], total: 1 }));
    await click(topic.topic_name);
    await advance(16_000);
    await click("全部事项");
    const cachedCard = card();
    expect(cachedCard?.textContent).toContain(topic.topic_summary);
    expect(host.textContent).not.toContain("加载中");
    await settle(Response.json({}, { status: 503 }));
    expect(card()).toBe(cachedCard);
    expect(host.querySelector("[role='alert']")).toBeNull();

    await click("概览");
    await click("全部 1 个事项");
    expect(card()?.textContent).toContain(topic.topic_summary);
    const updatedTopic = { ...topic, topic_summary: "发布验证已更新。" };
    await settle(Response.json({ topics: [updatedTopic], total: 1 }));
    expect(card()?.textContent).toContain(updatedTopic.topic_summary);
  });

  it("filters all topic pages by title or member name and keeps the query when returning from a topic", async () => {
    const base = makeTopic();
    const target = { ...base, topic_name: "API 发布", sources: [{ user_id: "u1", source_title: "来源任务" }] };
    const topics = [
      ...Array.from({ length: 21 }, (_, i) => ({
        ...base, id: `other-${i}`, topic_name: `事项 ${i}`, sources: [],
        update_time: new Date(Date.parse(base.update_time) + (i + 1) * 1000).toISOString()
      })),
      target
    ];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith(`/topics/${target.id}`)) return Response.json(target);
      if (url.pathname.includes("/topics/")) return Response.json(topics.find((topic) => url.pathname.endsWith(`/${topic.id}`)));
      const page = Number(url.searchParams.get("page"));
      return Response.json({ topics: topics.slice((page - 1) * 20, page * 20), total: topics.length });
    });
    const titles = () => [...host.querySelectorAll("[class*=topicCard] strong")].map((node) => node.textContent);
    const searchInput = () => host.querySelector<HTMLInputElement>('input[aria-label="搜索事项标题或成员"]')!;
    const search = (query: string) => act(async () => {
      const input = searchInput();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render();
    await click("全部 22 个事项");
    expect(titles()).not.toContain(target.topic_name);
    host.scrollTop = 1600;
    await click(titles().at(-1)!);
    expect(host.scrollTop).toBe(0);
    await click("全部事项");
    const requests = fetcher.mock.calls.length;
    await search(" api ");
    expect(titles()).toEqual([target.topic_name]);
    await search("成员一");
    expect(titles()).toEqual([target.topic_name]);
    for (const query of ["统一发布验证", "联调完成", "来源任务", "u1"]) {
      await search(query);
      expect(titles()).toEqual([]);
      expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe("未找到匹配的事项");
    }
    expect(fetcher).toHaveBeenCalledTimes(requests);
    await search("API");
    await click(target.topic_name);
    await click("全部事项");
    expect(searchInput().value).toBe("API");
    expect(titles()).toEqual([target.topic_name]);
    await search("");
    await click("下一页");
    await search("事项");
    expect(titles()).toHaveLength(20);
    expect(host.querySelector("[data-featured]")).toBeNull();
    await click("下一页");
    expect(titles()).toEqual(["事项 0"]);
    await act(async () => searchInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(searchInput().value).toBe("");
    expect(titles()).toHaveLength(21);
  });

  it("renders structured experience cards, keeping steps and inline code together and falling back without a card", async () => {
    const topic = makeTopic();
    topic.experiences = [
      { ...entry("e1", "修复分页｜绑定 model-value 不触发请求", timestamp(new Date(), 12)),
        task_intent: "修复分页", exp_status: "verified",
        card: { task: "修复 Nuxt UI 分页组件无响应", problem: "绑定 `:model-value` 时仅高亮不请求",
          conditions: "使用 UPagination 时", failed: "监听错误事件",
          method: "1. 检查属性名。\n2. 将 `:page` 传给组件。", why: "组件实际触发 update:page",
          validation: "31 项测试通过", anchors: ["nuxt.config.ts"] } },
      { ...entry("e2", "旧记录经验｜踩坑：忽略了转义", timestamp(new Date(), 10)),
        task_intent: "", exp_status: "candidate", card: null }
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);

    expect(host.textContent).toContain("修复 Nuxt UI 分页组件无响应");
    expect(host.textContent).toContain("已验证");
    // Only the problem, approach and pitfall show by default; the rest waits behind "more details".
    expect([...host.querySelectorAll("[data-fact]")].map((node) => node.getAttribute("data-fact")))
      .toEqual(["problem", "method", "failed"]);
    expect(host.textContent).not.toContain("使用 UPagination 时");
    expect(host.textContent).toContain("绑定 :model-value 时仅高亮不请求");
    expect(host.textContent).not.toContain("`");
    const steps = [...host.querySelectorAll("[class*=steps] li")];
    expect(steps.map((node) => node.textContent)).toEqual(["检查属性名。", "将 :page 传给组件。"]);
    expect(steps[1]!.querySelector("span code")?.textContent).toBe(":page");
    expect(host.querySelector('[data-fact="failed"]')?.textContent).toContain("监听错误事件");
    await click("更多细节");
    expect([...host.querySelectorAll("[data-fact]")].map((node) => node.getAttribute("data-fact")))
      .toEqual(["problem", "method", "failed", "conditions", "why", "validation", "anchors"]);
    expect(host.textContent).toContain("使用 UPagination 时");
    expect(host.querySelector('[data-fact="anchors"] code')?.textContent).toBe("nuxt.config.ts");
    await click("收起细节");
    expect(host.textContent).not.toContain("使用 UPagination 时");
    // Entries written before cards existed keep their raw text, with the pitfall note split out.
    expect(host.textContent).toContain("旧记录经验");
    expect(host.textContent).toContain("忽略了转义");
  });

  it("folds long step lists behind a count and unfolds them in place", async () => {
    const topic = makeTopic();
    topic.experiences = [{ ...entry("e3", "长步骤经验", timestamp(new Date(), 12)), task_intent: "",
      exp_status: "verified",
      card: { task: "整理长步骤经验", problem: "步骤超过三条时卡片过长", method: "1. 第一步。\n2. 第二步。\n3. 第三步。\n4. 第四步。\n5. 第五步。" } }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);

    expect([...host.querySelectorAll("[class*=steps] li")].map((node) => node.textContent))
      .toEqual(["第一步。", "第二步。", "第三步。"]);
    const toggle = [...host.querySelectorAll("button")].find((button) => button.textContent === "展开其余 2 步")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect([...host.querySelectorAll("[class*=steps] li")]).toHaveLength(5);
    expect(host.textContent).toContain("收起步骤");
  });

  it("collapses a long description, then splits it into paragraphs with inline code", async () => {
    const topic = makeTopic();
    topic.topic_description = Array.from({ length: 9 }, (_, i) =>
      `第 ${i + 1} 段说明，使用 \`topic_name\` 匹配标题并记录当前状态。`).join("");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);

    const clamped = host.querySelector("[class*=nowClamped]");
    expect(clamped).toBeTruthy();
    expect(clamped!.querySelector("code")?.textContent).toBe("topic_name");
    const toggle = [...host.querySelectorAll("button")].find((button) => button.textContent === "展开全文")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(host.querySelector("[class*=nowClamped]")).toBeNull();
    expect(host.querySelectorAll("[class*=nowBody] p").length).toBeGreaterThan(1);
    const collapse = [...host.querySelectorAll("button")].find((button) => button.textContent === "收起")!;
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
  });

  it("groups timeline entries under one day heading and keeps the source link in their meta line", async () => {
    const topic = makeTopic();
    topic.timeline.push({ ...entry("t3", "昨天的进展。", timestamp(new Date(Date.now() - 86_400_000), 9)) });
    topic.timeline[1] = { ...topic.timeline[1]!, sources: [{ conversation_key: "codex:timeline", message_id: "m1" }] };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);

    const headings = [...host.querySelectorAll("h3")].map((node) => node.textContent);
    expect(headings).toContain("时间线 3");
    const days = [...host.querySelectorAll("[class*=tlDay]")].map((node) => node.textContent);
    expect(days).toHaveLength(2);
    expect(days[0]).toBe("今天");
    expect(days[1]).not.toBe("今天");
    const meta = host.querySelector("[class*=tlMeta]")!;
    expect(meta.querySelector("time")?.textContent).toMatch(/\d{2}:\d{2}/);
    expect(meta.textContent).toContain("查看来源");
  });

  it("opens all entries of one kind in the side panel, twenty at a time", async () => {
    const now = new Date();
    const topic = makeTopic(now);
    topic.decisions = Array.from({ length: 23 }, (_, i) => ({
      ...entry(`d${i}`, `决策 ${i}`, timestamp(now, 9 + (i % 10))), conflicts: [], history: []
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      return path.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render();
    await click(topic.topic_name);
    expect(host.textContent).not.toContain("决策 20");
    await click("查看全部 23 条");
    const panel = document.body.querySelector("[data-collab-reader]")!;
    expect(panel.querySelector("h2")?.textContent).toBe("决策 23 条");
    expect(panel.textContent).toContain("发布流程");
    expect(panel.textContent).toContain("已显示 20 / 23 条");
    expect(panel.textContent).toContain("决策 19");
    expect(panel.textContent).not.toContain("决策 20");
    await act(async () => { [...panel.querySelectorAll("button")].find(button => button.textContent === "加载更多")!.click(); });
    expect(panel.textContent).toContain("已显示 23 / 23 条");
    expect(panel.textContent).toContain("决策 20");
    expect([...panel.querySelectorAll("button")].some(button => button.textContent === "加载更多")).toBe(false);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.body.querySelector("[data-collab-reader]")).toBeNull();
    expect(document.activeElement?.textContent).toContain("查看全部 23 条");
    expect(host.textContent).not.toContain("决策 20");
  });

  it("shows pre-creation updates on their original dates and renders other dates as empty", async () => {
    const today = new Date(2026, 11, 23, 16);
    vi.setSystemTime(today);
    const daysBefore = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days, 12);
    const yesterday = daysBefore(1);
    const oldestVisible = daysBefore(6);
    const previousTopic = makeTopic(yesterday);
    const imported = { ...previousTopic, update_time: timestamp(today, 10), timeline: [
      ...previousTopic.timeline,
      { ...entry("same-day", "创建当天的会话进展", timestamp(today, 8)),
        source: { conversation_id: "memmy:same-day", chat_time: timestamp(today, 7) } }
    ] };
    const older = { ...makeTopic(oldestVisible), id: "older", topic_name: "历史发布流程" };
    const outside = { ...makeTopic(daysBefore(28)), id: "outside", topic_name: "四周以前的事项" };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/topic_1")) return Response.json(imported);
      if (path.endsWith("/older")) return Response.json(older);
      if (path.endsWith("/outside")) return Response.json(outside);
      return Response.json({ topics: [imported, older, outside], total: 3 });
    });
    await render({ ...project, createdAt: timestamp(today, 9) });

    const cells = [...host.querySelectorAll<HTMLButtonElement>("button[data-level]")];
    expect(cells.map((cell) => cell.dataset.cell?.split("|")[1]))
      .toEqual([activityDay(yesterday), activityDay(today), activityDay(oldestVisible)]);
    expect(cells[1]!.hasAttribute("data-today")).toBe(true);
    const emptyBeforeCreation = host.querySelector(`span[data-cell="${imported.id}|${activityDay(daysBefore(2))}"]`);
    const emptyToday = host.querySelector(`span[data-cell="${older.id}|${activityDay(today)}"]`);
    expect(emptyBeforeCreation).not.toBeNull();
    expect(emptyToday).not.toBeNull();
    expect(emptyBeforeCreation!.className).toBe(emptyToday!.className);
    expect(emptyBeforeCreation!.hasAttribute("data-before")).toBe(false);
    await act(async () => emptyBeforeCreation!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(host.querySelector('[role="tooltip"]')?.textContent).toContain("无更新");
    expect(host.textContent).toContain("最近动态");
    expect(host.textContent).not.toContain("近 7 天没有事项更新");
    expect(host.textContent).not.toContain(outside.topic_name);
    expect(fetcher.mock.calls.some(([input]) => String(input).includes("/outside"))).toBe(false);
    await act(async () => cells[0]!.click());
    expect(host.textContent).toContain("验证流程已上线。");
  });

  it("shows the unbound project state without trying to read details", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ topics: [], total: 0, space_bound: false }));
    await render();
    expect(host.textContent).toContain("尚未绑定项目记忆空间");
    expect(host.textContent).not.toContain(emptyOverview);
    expect(host.querySelector("[role='alert']")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("distinguishes a retryable failure from a project with no topics", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ topics: [], total: 0 }));
    await render();
    expect(host.querySelector("[role='alert']")?.textContent).toContain("暂时无法读取项目事项");
    expect(host.textContent).not.toContain(emptyOverview);
    await click("重试");
    expect(host.textContent).toBe(emptyOverview);
    expect(host.querySelector("h2, button, svg")).toBeNull();
  });

  it("lets the project creator delete a topic after confirmation and clears it from the overview", async () => {
    const topic = makeTopic();
    let removed = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "DELETE") {
        expect(url.pathname).toBe("/api/project-memory/topics/topic_1");
        expect(url.searchParams.get("project_id")).toBe(project.id);
        removed = true;
        return Response.json({ ok: true });
      }
      if (removed) return Response.json({ topics: [], total: 0 });
      return url.pathname.endsWith("/topic_1") ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    await render({ ...project, role: "owner" });
    await click(topic.topic_name);
    await click("删除事项");
    const dialog = host.querySelector("[role='dialog']")!;
    expect(dialog.textContent).toContain("删除这个事项？");
    expect(dialog.textContent).toContain("删除「发布流程」后");
    expect(dialog.textContent).toContain("1 条决策");
    expect(dialog.textContent).toContain("0 条经验");
    expect(dialog.textContent).toContain("2 条时间线记录");
    expect(dialog.textContent).toContain("原始会话不受影响");
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "删除事项")!;
    await act(async () => {
      confirm.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(removed).toBe(true);
    expect(host.querySelector("[role='dialog']")).toBeNull();
    expect(host.textContent).toBe(emptyOverview);
    expect(fetcher.mock.calls.some(([input, init]) => init?.method === "DELETE" && String(input).includes("/topics/topic_1"))).toBe(true);
  });

  it("hides topic deletion from members and admins and keeps the dialog open on failure", async () => {
    const topic = makeTopic();
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "DELETE") {
        return Response.json({ error: { code: "forbidden", message: "只有项目创建者可以删除项目事项" } }, { status: 403 });
      }
      return new URL(String(input)).pathname.endsWith("/topic_1")
        ? Response.json(topic) : Response.json({ topics: [topic], total: 1 });
    });
    for (const role of ["member", "admin"]) {
      await act(async () => root.render(<I18nProvider language="zh-CN"><CollabOverview
        config={config} cache={boardCache("", project.id)} project={{ ...project, role }}
        members={[{ userId: "u1", name: "成员一" }]} /></I18nProvider>));
      await click(topic.topic_name);
      expect(host.textContent).toContain(topic.topic_name);
      expect([...host.querySelectorAll("button")].some((button) => button.textContent?.includes("删除事项"))).toBe(false);
      await click("概览");
    }
    await act(async () => root.render(<I18nProvider language="zh-CN"><CollabOverview
      config={config} cache={boardCache("", project.id)} project={{ ...project, role: "owner" }}
      members={[{ userId: "u1", name: "成员一" }]} /></I18nProvider>));
    await click(topic.topic_name);
    await click("删除事项");
    const dialog = host.querySelector("[role='dialog']")!;
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "删除事项")!;
    await act(async () => {
      confirm.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector("[role='dialog']")?.textContent).toContain("只有项目创建者可以删除事项。");
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("does not treat a missing delete endpoint as a deleted topic, and accepts a confirmed removal", async () => {
    const topic = makeTopic();
    let endpointMissing = true;
    let removedByOther = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "DELETE") {
        return Response.json({ error: { code: "not_found", message: "Route not found" } }, { status: 404 });
      }
      if (url.pathname !== "/api/project-memory/topics" && url.pathname.endsWith("/topic_1")) {
        if (removedByOther) return Response.json({ error: { code: "not_found", message: "项目记忆不存在或不可见" } }, { status: 404 });
        return Response.json(topic);
      }
      return Response.json({ topics: endpointMissing ? [topic] : [], total: endpointMissing ? 1 : 0 });
    });
    await render({ ...project, role: "owner" });
    await click(topic.topic_name);
    await click("删除事项");
    let dialog = host.querySelector("[role='dialog']")!;
    let confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "删除事项")!;
    await act(async () => {
      confirm.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector("[role='dialog']")?.textContent).toContain("删除失败，请稍后重试。");
    expect(host.textContent).toContain(topic.topic_name);
    endpointMissing = false;
    removedByOther = true;
    dialog = host.querySelector("[role='dialog']")!;
    confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "删除事项")!;
    await act(async () => {
      confirm.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.querySelector("[role='dialog']")).toBeNull();
    expect(host.textContent).toBe(emptyOverview);
  });
});
