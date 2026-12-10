// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectMemoryReader, type MemoryTopic } from "../../api/project-memory-reader.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { CollabOverview } from "../collab-overview.js";
import { activityDay, activityDays, loadOverview, overviewActivity } from "../collab-overview-data.js";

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
  sources: [{ user_id: ["u1"], agent_id: "memmy", source_session_id: "session-1", source_title: "发布联调任务" }]
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("counts actual detail entries and groups feed rows by topic, local day, and activity kind", () => {
  const now = new Date(2026, 11, 9, 16);
  const { days } = activityDays(now, null);
  const activity = overviewActivity([makeTopic(now)], days);
  expect(days).toHaveLength(28);
  const today = activity.lanes[0]!.days.get(activityDay(now))!;
  expect(today).toMatchObject({ count: 4, userCount: 2 });
  expect(today.top.map((row) => row.kind)).toEqual(["rewrite", "decision", "progress"]);
  expect(activity.feed.map((row) => [row.activity.kind, row.more])).toEqual([["rewrite", 0], ["progress", 1]]);
  expect(activity.feed[0]!.activity.previous?.content).toBe("发布后验证。");
  expect(activityDays(now, timestamp(now, 9)).days).toHaveLength(7);
});

it("does not count previews, stops reading old topics, and marks a detail failure as partial", async () => {
  const reader = { list: vi.fn(), detail: vi.fn() };
  const current = makeTopic(new Date(2026, 11, 9));
  reader.list.mockResolvedValue({ total: 47, topics: [current, { ...current, id: "failing" },
    { ...current, id: "old", update_time: "2026-10-10T04:00:00Z" }] });
  reader.detail.mockImplementation((id) => id === current.id ? Promise.resolve(current) : Promise.reject(new Error("down")));
  const result = await loadOverview(reader, "2026-11-12", new AbortController().signal);
  expect(result).toEqual({ topics: [current], total: 47, partial: true, unbound: false });
  expect(reader.list).toHaveBeenCalledTimes(1);
  expect(reader.detail.mock.calls.map(([id]) => id)).toEqual([current.id, "failing"]);
});

it("rejects a mismatched project in an otherwise valid cloud response", async () => {
  using _fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ topics: [makeTopic()], total: 1 }));
  await expect(createProjectMemoryReader(config, "project-b").list(1, new AbortController().signal)).rejects.toThrow("Project mismatch");
});

describe("the project overview", () => {
  let root: Root;
  let host: HTMLDivElement;
  const onSource = vi.fn();
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  async function render(selectedProject = project) {
    await act(async () => root.render(<I18nProvider language="zh-CN"><CollabOverview
      config={config} project={selectedProject} members={[{ userId: "u1", name: "成员一" }]}
      onSource={onSource} /></I18nProvider>));
  }
  async function click(label: string) {
    const button = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(label));
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
  }

  it("loads the overview, paginates all topics, and opens read-only detail and linked sources", async () => {
    const first = makeTopic();
    const second = { ...first, id: "older", topic_name: "早期系统方案" };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("project_id")).toBe(project.id);
      if (url.pathname.endsWith("/older")) return Response.json(second);
      if (url.pathname.endsWith("/topic_1")) return Response.json(first);
      return Response.json({ topics: url.searchParams.get("page") === "2" ? [second] : [first,
        { ...second, update_time: "2026-09-02T10:00:00Z" }], total: 21 });
    });
    await render();
    expect(host.textContent).toContain("最近动态");
    expect(host.textContent).toContain("+1 项进展");
    const headings = [...host.querySelectorAll("h3")].map((heading) => heading.textContent);
    expect(headings).toContain("主要事项");
    expect(headings).toContain("最近动态");
    await click("全部 21 个事项");
    await click("下一页");
    await click("早期系统方案");
    expect(host.querySelector("details summary")?.textContent).toContain("修改过 1 次");
    expect(host.textContent).toContain("验证流程已上线。");
    await click("发布联调任务");
    expect(onSource).toHaveBeenCalledWith("session-1");
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("shows pre-creation history on its original date within the four-week window", async () => {
    const today = new Date();
    const daysBefore = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days, 12);
    const yesterday = daysBefore(1);
    const oldestVisible = daysBefore(27);
    const imported = { ...makeTopic(yesterday), update_time: timestamp(today, 10) };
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
      .toEqual([activityDay(yesterday), activityDay(oldestVisible)]);
    expect(cells.every((cell) => !cell.hasAttribute("data-before"))).toBe(true);
    expect(host.textContent).toContain("最近动态");
    expect(host.textContent).not.toContain("近 4 周没有事项更新");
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
    expect(host.querySelector("[role='alert']")?.textContent).toContain("暂时无法读取项目记忆");
    expect(host.textContent).not.toContain(emptyOverview);
    await click("重试");
    expect(host.textContent).toBe(emptyOverview);
    expect(host.querySelector("h2, button, svg")).toBeNull();
  });
});
