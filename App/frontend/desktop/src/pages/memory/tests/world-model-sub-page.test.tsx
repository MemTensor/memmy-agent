// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FieldPanelInput, FieldPanelOutput, FieldRef, FieldView } from "@memmy/local-api-contracts";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { AppStateProvider } from "../../../state/app-state.js";
import { WorldModelSubPage } from "../world-model-sub-page.js";
import { PanelVisibilityContext } from "../panel-visibility.js";
import { createMemoryRuntimeClientStub, memoryDetailFixture } from "./fixtures.js";
import { nextAfterRemoval } from "../field-reader.js";

const project: FieldView = {
  id: "main",
  kind: "project",
  name: "Main",
  historical: false,
  roots: ["/work/main"],
  count: 12,
  agents: ["codex"],
  conversations: 1,
  latest: "2026-02-01"
};
function setup() {
  const entries: FieldRef[] = Array.from({ length: 12 }, (_, i) => ({
    id: "card" + i,
    version: "1",
    kind: i === 11 ? "env_fact" : "project_constraint",
    copy: i < 10
  }));
  let refs = entries.slice();
  const catalog: FieldPanelOutput = {
    ready: true,
    guideKey: "test",
    projects: [
      project,
      { ...project, id: "past", name: "Previous", historical: true },
      { ...project, id: "pc", name: "", kind: "machine" }
    ]
  };
  const calls: FieldPanelInput[] = [];
  const panelFields = async (input: FieldPanelInput): Promise<FieldPanelOutput> => {
    calls.push(input);
    switch (input.op) {
      case "catalog":
        return { ...catalog };
      case "open":
        return {
          current: { ...catalog.projects!.find((p) => p.id === input.scope)!, count: refs.length },
          refs,
          directories: [{ path: "/work/main", accessible: false, hasProfile: true, unit: "unit" }]
        };
      case "page":
        return {
          cards: input.refs
            .filter((r) => refs.some((v) => r.id === v.id))
            .map((r) => ({
              ...r,
              raw: "正文 " + r.id,
              values: r.copy ? ["标题 " + r.id, "正文译文", "Title " + r.id, "Body"] : undefined,
              evidence: [
                {
                  id: "memo",
                  at: "2026-01-01",
                  agent: "codex",
                  summary: "summary",
                  task: "task",
                  turn: "turn25"
                }
              ]
            }))
        };
      case "task":
        return {
          task: {
            id: "task",
            episode: { id: "task", title: "Task", sessionId: "session", status: "closed" },
            memoryIds: [],
            updatedAt: "2026-01-01T00:00:00.000Z",
            turns: Array.from({ length: input.offset ? 7 : 20 }, (_, i) => ({
              rawTurnId: "turn" + (i + input.offset),
              turnId: "t" + (i + input.offset),
              userText: "question " + (i + input.offset),
              createdAt: "2026-01-01T00:00:00.000Z"
            }))
          },
          nextOffset: input.offset ? undefined : 20
        };
      case "delete":
        refs = refs.filter((r) => r.id !== input.ref.id);
        return { ok: true };
      case "profile":
        return {
          profile: {
            unit: "unit",
            path: "/work/main",
            accessible: false,
            text: "### Overview\n\nSaved profile",
            revision: 0,
            shared: ["Main"]
          }
        };
      default:
        return { ok: true };
    }
  };
  const client = createMemoryRuntimeClientStub({
    panelFields,
    getPanelMemory: async () => memoryDetailFixture
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = async (language: "zh-CN" | "en-US" = "zh-CN", visible = true) => {
    await act(async () =>
      root.render(
        <AppStateProvider>
          <I18nProvider language={language}>
            <PanelVisibilityContext.Provider value={visible}>
              <WorldModelSubPage client={client} />
            </PanelVisibilityContext.Provider>
          </I18nProvider>
        </AppStateProvider>
      )
    );
  };
  const get = (text: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.getAttribute("aria-label") === text || b.textContent?.trim().startsWith(text)
    );
  const click = async (text: string) => {
    const button = get(text);
    expect(button, text).toBeTruthy();
    await act(async () => {
      button!.focus();
      button!.click();
    });
  };
  const esc = () =>
    act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  return {
    catalog,
    refs: entries,
    change: (next: FieldRef[]) => {
      refs = next;
    },
    calls,
    render,
    click,
    get,
    esc,
    container,
    close: () => {
      act(() => root.unmount());
      container.remove();
    }
  };
}
let x: ReturnType<typeof setup>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  x = setup();
});
afterEach(() => {
  x.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("project reader", () => {
  it("lets a reader finish the example before presenting a completed upgrade once", async () => {
    vi.useFakeTimers();
    x.catalog.ready = false;
    x.catalog.upgrade = true;
    const projects = x.catalog.projects;
    x.catalog.projects = [];
    await x.render();
    expect(x.container.querySelector('[role="status"]')?.textContent).toContain("正在按项目整理");
    expect(x.container.querySelector(".wm-example")).toBeNull();
    expect(x.container.textContent).not.toContain("可以先看");
    x.catalog.projects = projects;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(x.container.textContent).toContain("已整理 12 条认知");
    expect(x.container.textContent).toContain("可以先看");
    await x.click("了解场域认知");
    expect(x.get("看看新版变化")).toBeFalsy();
    await x.click("同一句话，不同项目");
    x.catalog.ready = true;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(x.container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe(
      "同一句话，不同项目"
    );
    expect(x.container.querySelectorAll(".wm-example li")).toHaveLength(6);
    expect(localStorage.getItem("memmy.fields.v1.local.test.guide")).toBeNull();
    await x.click("知道了");
    expect(x.container.querySelector(".wm-guide-banner")?.textContent).toContain(
      "已整理 2 个项目，共 24 条认知"
    );
    expect(x.container.querySelectorAll(".wm-guide-projects button")).toHaveLength(2);
    expect(localStorage.getItem("memmy.fields.v1.local.test.guide")).toBe("seen");
    await x.click("看看我的项目");
    expect(document.activeElement).toBe(x.container.querySelector(".wm-search input"));
    await x.esc();
    await x.click("下一个项目");
    expect(x.container.querySelector('[role="dialog"]')).toBeNull();
    await x.click("了解场域认知");
    await x.click("看看记住了什么");
    expect(x.container.querySelector(".wm-guide-banner")?.textContent).toContain("Previous");
    await x.esc();
    await x.click("了解场域认知");
    await x.click("看看新版变化");
    expect(x.get("看看我的项目")).toBeTruthy();
  });
  it("does not replace an active source drawer when the catalog becomes ready", async () => {
    vi.useFakeTimers();
    x.catalog.ready = false;
    await x.render();
    await x.click("查看相关记忆");
    x.catalog.ready = true;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(x.container.querySelectorAll(".wm-layer")).toHaveLength(1);
    expect(x.container.querySelector(".memory-drawer--entry")).not.toBeNull();
    expect(x.container.querySelector(".wm-guide")).toBeNull();
    await x.esc();
    expect(x.get("看看还记住了什么")).toBeTruthy();
  });
  it("waits until the search dialog closes to start a newly available guide", async () => {
    vi.useFakeTimers();
    x.catalog.ready = false;
    await x.render();
    await x.click("搜索项目");
    x.catalog.ready = true;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(x.container.querySelector(".wm-progress")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(x.container.querySelector(".wm-search input"));
    expect(x.container.querySelector(".wm-guide")).toBeNull();
    await x.esc();
    expect(x.get("看看还记住了什么")).toBeTruthy();
  });
  it("only shows a list title tooltip when the text is clipped", async () => {
    await x.render();
    await x.esc();
    const tooltip = () => document.querySelector('[role="tooltip"][aria-hidden="false"] .wm-list-tip');
    await act(async () => x.get("标题 card0")!.focus());
    expect(tooltip()).toBeNull();
    const second = x.get("标题 card1")!;
    Object.defineProperty(second.firstElementChild!, "scrollHeight", { value: 60 });
    await act(async () => second.focus());
    expect(tooltip()?.textContent).toBe("标题 card1");
    await act(async () => second.blur());
    expect(tooltip()).toBeNull();
  });
  it("keeps the pane width, list and summary preferences across entries and projects", async () => {
    await x.render();
    await x.esc();
    const grip = () => x.container.querySelector<HTMLElement>('[role="separator"]')!;
    await act(async () => {
      grip().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(grip().getAttribute("aria-valuenow")).toBe("40");
    await x.click("关联目录");
    await x.click("对话摘要");
    await x.click("标题 card1");
    expect(x.get("对话摘要")?.getAttribute("aria-expanded")).toBe("false");
    await x.click("展开认知原文");
    await x.click("收起认知列表");
    await x.click("下一个项目");
    expect(x.container.querySelector(".wm-index")?.hasAttribute("hidden")).toBe(true);
    expect(x.get("关联目录")?.getAttribute("aria-expanded")).toBe("true");
    expect(x.container.querySelector(".wm-raw")).toBeNull();
    await x.click("展开认知列表");
    expect(grip().getAttribute("aria-valuenow")).toBe("40");
    expect(x.get("对话摘要")?.getAttribute("aria-expanded")).toBe("false");
    expect(x.get("标题 card0")?.getAttribute("title")).toBeNull();
  });
  it("filters and pages the picker independently, then jumps to a matching path from the keyboard", async () => {
    x.catalog.projects!.push(
      ...Array.from({ length: 9 }, (_, i) => ({
        ...project,
        id: "p" + i,
        name: "Project " + i,
        roots: ["/docs/spec-" + i],
        agents: ["cursor"]
      }))
    );
    await x.render();
    await x.esc();
    await x.click("搜索项目");
    const input = x.container.querySelector<HTMLInputElement>(".wm-search input")!;
    const find = async (query: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    expect(x.container.querySelectorAll(".wm-result")).toHaveLength(8);
    expect(x.container.querySelector(".wm-result[aria-pressed=true] .wm-selected svg")).toBeTruthy();
    await x.click("Cursor");
    expect(x.container.querySelector(".wm-picker .wm-pages")?.textContent).toContain("共 9 条");
    await act(async () =>
      x.container.querySelector<HTMLButtonElement>(".wm-picker .wm-pages button:last-child")!.click()
    );
    expect(x.container.querySelectorAll(".wm-result")).toHaveLength(1);
    await find("nomatch");
    expect(x.container.textContent).toContain("没有找到匹配的项目");
    await x.click("清空搜索");
    await find("docs\\SPEC-8");
    expect(x.container.querySelector(".wm-result mark")?.textContent).toBe("docs/spec-8");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(x.container.querySelector(".wm-project h2")?.textContent).toContain("Project 8");
    await x.click("下一个项目");
    expect(x.container.querySelector(".wm-project h2")?.textContent).toContain("Project 0");
    await x.click("上一个项目");
    expect(x.container.querySelector(".wm-project h2")?.textContent).toContain("Project 8");
    await x.click("清除筛选");
    await x.click("搜索项目");
    expect(x.container.querySelector(".wm-picker .wm-pages")?.textContent).toContain("2 / 2");
  });
  it("pins ten items, keeps raw facts independent of summaries and switches languages without a new view", async () => {
    await x.render();
    await x.click("看看还记住了什么");
    expect(x.container.querySelectorAll(".wm-list button")).toHaveLength(10);
    await x.click("标题 card4");
    await x.click("展开认知原文");
    await x.click("对话摘要");
    expect(x.container.textContent).toContain("正文 card4");
    expect(x.container.textContent).not.toContain("summary");
    await x.click("收起认知列表");
    expect(x.container.querySelector(".wm-index")?.hasAttribute("hidden")).toBe(true);
    await x.click("展开认知列表");
    await x.render("en-US");
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Title card4");
    expect(x.calls.filter((r) => r.op === "open")).toHaveLength(1);
    await x.click("Next page");
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Original insight");
    expect(x.get("Show original insight")).toBeFalsy();
    await x.click("Environment notes");
    expect(x.container.textContent).toContain("正文 card11");
  });
  it("cancels from the keyboard, deletes just the selected entry and advances", async () => {
    await x.render();
    await x.esc();
    await x.click("标题 card3");
    await x.click("删除这条认知");
    expect(x.container.querySelector("blockquote")?.textContent).toBe("正文 card3");
    await x.esc();
    expect(document.activeElement).toBe(x.get("删除这条认知"));
    await x.click("删除这条认知");
    await act(async () => x.container.querySelector<HTMLButtonElement>(".wm-danger")!.click());
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("标题 card4");
    expect(x.calls.filter((r) => r.op === "delete")).toHaveLength(1);
    expect(
      nextAfterRemoval(
        x.refs,
        "card10",
        x.refs.filter((v) => v.id !== "card10")
      )
    ).toBe("card9");
  });
  it("loads the relevant turn on a later page in the shared task drawer and restores focus", async () => {
    await x.render();
    await x.esc();
    await x.click("查看完整任务");
    expect(x.calls.filter((i) => i.op === "task").map((i) => i.offset)).toEqual([0, 20]);
    expect(x.container.querySelector('[data-message-id="turn25:user"]')?.textContent).toContain(
      "question 25"
    );
    expect(x.container.querySelectorAll(".memory-chat-item")).toHaveLength(27);
    await x.esc();
    expect(document.activeElement).toBe(x.get("查看完整任务"));
    await x.click("查看相关记忆");
    expect(x.container.querySelector(".memory-drawer--entry")).not.toBeNull();
    await x.esc();
    expect(document.activeElement).toBe(x.get("查看相关记忆"));
  });
  it("renders a verified offline profile, a searchable list and the past project badge", async () => {
    await x.render();
    await x.esc();
    await x.click("关联目录");
    expect(x.get("打开")?.disabled).toBe(true);
    await x.click("查看环境画像");
    expect(x.get("重新生成")?.disabled).toBe(true);
    expect(x.container.textContent).toContain("Saved profile");
    await x.esc();
    await x.click("搜索项目");
    expect(x.container.textContent).toContain("历史项目");
    await x.esc();
    await x.click("下一个项目");
    expect(x.calls.at(-2)).toMatchObject({ op: "open", scope: "past" });
  });
  it("opens a fresh snapshot on re-entry and omits arrows for a single project", async () => {
    x.catalog.projects = [project];
    await x.render();
    await x.esc();
    expect(x.get("上一个项目")).toBeFalsy();
    expect(x.get("下一个项目")).toBeFalsy();
    await x.render("zh-CN", false);
    x.change([{ ...x.refs[0]!, id: "late" }, ...x.refs]);
    await x.render();
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("标题 late");
    expect(x.container.querySelector(".wm-guide")).toBeNull();
  });
  it("withdraws access on window resume without inserting or resorting late additions", async () => {
    vi.useFakeTimers();
    await x.render();
    await x.esc();
    await x.click("查看相关记忆");
    const latest = x.calls.find((c) => c.op === "open");
    expect(latest).toBeTruthy();
    const hidden = vi.spyOn(document, "hidden", "get");
    const setHidden = (value: boolean) =>
      act(async () => {
        hidden.mockReturnValue(value);
        document.dispatchEvent(new Event("visibilitychange"));
      });
    await setHidden(true);
    expect(x.container.querySelector(".memory-drawer")).toBeNull();
    x.change([{ ...x.refs[0]!, id: "late" }, ...x.refs.slice(1).reverse()]);
    await setHidden(false);
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(x.container.querySelector(".memory-drawer")).toBeNull();
    expect(x.container.textContent).not.toContain("标题 late");
    expect(x.container.querySelector("article h2")?.textContent).toBe("标题 card1");
    expect(x.calls.filter((c) => c.op === "open").length).toBeGreaterThan(1);
  });
});
