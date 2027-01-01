// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FieldDirectory,
  FieldPanelInput,
  FieldPanelOutput,
  FieldRef,
  FieldView
} from "@memmy/local-api-contracts";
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
  const folders: FieldDirectory[] = [
    { path: "/work/main", accessible: false, hasProfile: true, unit: "unit" }
  ];
  const override = vi.fn<(input: FieldPanelInput) => FieldPanelOutput | Promise<FieldPanelOutput> | undefined>();
  const panelFields = async (input: FieldPanelInput): Promise<FieldPanelOutput> => {
    calls.push(input);
    const response = override(input);
    if (response) return response;
    switch (input.op) {
      case "catalog":
        return { ...catalog };
      case "open":
        return {
          current: { ...catalog.projects!.find((p) => p.id === input.scope)!, count: refs.length },
          refs,
          directories:
            input.scope === "pc"
              ? [
                  {
                    path: "",
                    accessible: true,
                    hasProfile: true,
                    unit: "pc",
                    deviceSummary: "macOS · arm64 · zsh"
                  }
                ]
              : folders.slice()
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
    folders,
    override,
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
    expect(x.container.querySelector(".wm-example")?.textContent).toContain("桌面客户端");
    expect(x.container.querySelector(".wm-example")?.textContent).toContain("插件项目");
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
  it("keeps the left panel glyph and toolbar in place when folding the list", async () => {
    await x.render();
    await x.esc();
    const toggle = x.get("收起认知列表")!;
    const index = x.container.querySelector(".wm-index")!;
    const icon = toggle.querySelector("svg")!;
    expect(toggle.getAttribute("aria-controls")).toBe(index.id);
    expect(index.id).toBeTruthy();
    expect(icon.querySelector(".wm-index-fill")).not.toBeNull();
    const shape = icon.innerHTML;
    for (const collapsed of [true, false]) {
      await x.click(collapsed ? "收起认知列表" : "展开认知列表");
      expect(x.get(collapsed ? "展开认知列表" : "收起认知列表")).toBe(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(!collapsed));
      expect(index.hasAttribute("hidden")).toBe(collapsed);
      expect(x.container.querySelector(".wm-focus .wm-tools")?.firstElementChild).toBe(toggle);
      expect(toggle.querySelector("svg")?.innerHTML).toBe(shape);
    }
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
    expect(
      Array.from(x.container.querySelectorAll(".wm-agents .wm-agent"), (el) => el.textContent?.trim())
    ).toEqual(["Codex", "Cursor"]);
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
  it("keeps the pager above long lists and focuses the first entry in both directions", async () => {
    await x.render();
    await x.esc();
    expect(x.container.querySelector('.wm-top h3 [data-icon="globe-2"]')).not.toBeNull();
    const list = x.container.querySelector<HTMLElement>(".wm-index > .wm-tabs + .wm-pages + .wm-list")!;
    expect(list.querySelectorAll("button")).toHaveLength(10);
    expect(x.get("上一页")?.disabled).toBe(true);
    list.scrollTop = 80;
    await x.click("下一页");
    expect(list.scrollTop).toBe(0);
    expect(list.querySelectorAll("button")).toHaveLength(1);
    expect(x.get("下一页")?.disabled).toBe(true);
    expect(document.activeElement).toBe(x.get("正文 card10"));
    expect(x.container.querySelector('.wm-pages [aria-live="polite"]')?.textContent).toBe("2 / 2");
    await x.click("上一页");
    expect(document.activeElement).toBe(x.get("标题 card0"));
    await x.click("环境与发现");
    expect(x.container.querySelector(".wm-index .wm-pages")).toBeNull();
    expect(document.activeElement).toBe(x.get("环境与发现"));
    expect(x.calls.filter((c) => c.op === "page").map((c) => c.refs.length)).toEqual([10, 1, 10, 1]);
  });
  it("leaves focus with the reader if they move on while a page loads", async () => {
    await x.render();
    await x.esc();
    let finish!: (response: FieldPanelOutput) => void;
    x.override.mockImplementationOnce(() => new Promise<FieldPanelOutput>((resolve) => (finish = resolve)));
    await x.click("下一页");
    const back = x.get("上一页")!;
    await act(async () => back.focus());
    await act(async () => finish({ cards: [{ ...x.refs[10]!, raw: "Later", evidence: [] }] }));
    expect(x.get("Later")?.disabled).toBe(false);
    expect(document.activeElement).toBe(back);
  });
  it("keeps exactly ten items on one page and counts multiple chats in English", async () => {
    x.change(x.refs.slice(0, 10));
    x.catalog.projects![0] = { ...project, conversations: 2 };
    await x.render("en-US");
    await x.esc();
    expect(x.container.querySelector(".wm-meta")?.textContent).toContain("10 insights from 2 chats");
    expect(x.container.querySelectorAll(".wm-list button")).toHaveLength(10);
    expect(x.container.querySelector(".wm-index .wm-pages")).toBeNull();
  });
  it("pins ten items, keeps raw facts independent of summaries and switches languages without a new view", async () => {
    await x.render();
    await x.click("看看还记住了什么");
    expect(x.container.querySelectorAll(".wm-list button")).toHaveLength(10);
    await x.click("标题 card4");
    await x.click("展开认知原文");
    expect(x.container.querySelector(".wm-reader time")?.textContent).toMatch(/^\d{1,2} 月 \d{1,2} 日 \d{2}:\d{2}$/);
    await x.click("对话摘要");
    expect(x.container.textContent).toContain("正文 card4");
    expect(x.container.textContent).not.toContain("summary");
    await x.click("收起认知列表");
    expect(x.container.querySelector(".wm-index")?.hasAttribute("hidden")).toBe(true);
    await x.click("展开认知列表");
    await x.render("en-US");
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Title card4");
    expect(x.container.querySelector(".wm-meta")?.textContent).toContain("12 insights from 1 chat");
    expect(x.container.querySelector(".wm-index .wm-pages")?.textContent).toContain("11 items");
    await x.click("Conversation summaries");
    expect(x.container.querySelector(".wm-reader time")?.textContent).toMatch(/^[A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}$/);
    expect(x.calls.filter((r) => r.op === "open")).toHaveLength(1);
    await x.click("Next page");
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Original insight");
    expect(x.get("Show original insight")).toBeFalsy();
    await x.click("Environment notes");
    expect(x.container.textContent).toContain("正文 card11");
  });
  it("uses only the current language in the guide, index and detail, preserving the selected card", async () => {
    x.change(x.refs.slice(0, 2));
    x.override.mockImplementation((input) => {
      if (input.op === "page")
        return {
          cards: input.refs.map((ref) => ({
            ...ref,
            raw: "Source " + ref.id,
            values:
              ref.id === "card0"
                ? ["发布流程", "发布前检查配置。", null, null]
                : [null, null, "Tools", "Use Git."],
            evidence: [{ id: "memo", at: "2026-01-01", agent: "codex", summary: "summary" }]
          }))
        };
    });
    await x.render();
    expect(x.container.querySelector(".wm-guide-fact h3")?.textContent).toBe("发布流程");
    expect(x.container.querySelector(".wm-guide-fact p")?.textContent).toBe("发布前检查配置。");
    await x.esc();
    expect(x.get("展开认知原文")).toBeTruthy();
    await x.click("展开认知原文");
    await x.render("en-US");
    expect(x.get("Source card0")).toBeTruthy();
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Original insight");
    expect(x.container.querySelector(".wm-focus p")?.textContent).toBe("Source card0");
    expect(x.container.querySelector(".wm-raw")).toBeNull();
    expect(x.get("Show original insight")).toBeFalsy();
    expect(x.container.textContent).toContain("summary");
    await x.click("Tools");
    expect(x.container.querySelector(".wm-focus p")?.textContent).toBe("Use Git.");
    await x.render();
    expect(x.container.querySelector(".wm-focus p")?.textContent).toBe("Source card1");
    expect(x.get("删除这条认知")).toBeTruthy();
    expect(x.calls.filter((r) => r.op === "open")).toEqual([{ op: "open", scope: "main", language: "zh" }]);
  });
  it("opens in English without presenting an unavailable title or duplicating the original body", async () => {
    x.change(x.refs.slice(0, 1));
    x.override.mockImplementation((input) => {
      if (input.op === "page")
        return {
          cards: input.refs.map((ref) => ({
            ...ref,
            raw: "Use Git.",
            values: [null, null, "Tools", "Use Git."],
            evidence: []
          }))
        };
    });
    await x.render("en-US");
    expect(x.calls.find((r) => r.op === "open")).toMatchObject({ language: "en" });
    expect(x.container.querySelector(".wm-guide-fact h3")?.textContent).toBe("Tools");
    await x.render();
    expect(x.container.querySelector(".wm-guide-fact h3")).toBeNull();
    expect(x.container.querySelector(".wm-guide-fact p")?.textContent).toBe("Use Git.");
    await x.esc();
    await x.render("en-US");
    expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Tools");
    expect(x.get("Show original insight")).toBeFalsy();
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
  it.each(["zh", "en"] as const)("shows a %s-only introduction only in its language", async (side) => {
    const text = side === "zh" ? "整理项目文档。" : "Organize project documents.";
    x.catalog.projects = [{ ...project, intro: side === "zh" ? { zh: text } : { en: text } }];
    const available = side === "zh" ? "zh-CN" : "en-US";
    const paragraph = () => x.container.querySelector(".wm-project > p");
    await x.render(available);
    await x.esc();
    expect(paragraph()?.textContent).toBe(text);
    const reads = x.calls.length;
    await x.render(available === "en-US" ? "zh-CN" : "en-US");
    expect(paragraph()).toBeNull();
    await x.render(available);
    expect(paragraph()?.textContent).toBe(text);
    expect(x.calls).toHaveLength(reads);
  });
  it("refreshes the entire introduction without changing the pinned list or reopening on language switches", async () => {
    vi.useFakeTimers();
    const first = { zh: "整理项目文档。", en: "Organize project documents." };
    const next = { zh: "审阅译文。", en: "Review translations." };
    const paragraph = () => x.container.querySelector(".wm-project > p")?.textContent;
    x.catalog.projects = [project];
    await x.render();
    await x.esc();
    await x.click("标题 card4");
    expect(paragraph()).toBeUndefined();
    x.change([{ ...x.refs[0]!, id: "late" }, ...x.refs.slice().reverse()]);
    const refresh = async (intro?: FieldView["intro"]) => {
      x.catalog.projects = [{ ...project, intro }];
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(paragraph()).toBe(intro?.zh);
      expect(x.get("标题 late")).toBeFalsy();
      expect(x.container.querySelector(".wm-list button")?.textContent).toContain("标题 card0");
      const reads = x.calls.length;
      await x.render("en-US");
      expect(paragraph()).toBe(intro?.en);
      expect(x.container.querySelector(".wm-focus h2")?.textContent).toBe("Title card4");
      await x.render("zh-CN");
      expect(x.calls).toHaveLength(reads);
    };
    await refresh({ zh: first.zh });
    await refresh(first);
    await refresh(next);
    await refresh({ zh: first.zh });
    await refresh({ en: next.en });
    await refresh(undefined);
  });
  it("keeps the second page selected when a missing translation arrives", async () => {
    vi.useFakeTimers();
    x.catalog.projects = [{ ...project, intro: { zh: "整理项目文档。" } }];
    await x.render();
    await x.esc();
    await x.click("下一页");
    const intro = { zh: "整理项目文档。", en: "Organize project documents." };
    x.catalog.projects = [{ ...project, intro }];
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await x.render("en-US");
    expect(x.container.querySelector(".wm-project > p")?.textContent).toBe(intro.en);
    expect(x.container.querySelector('.wm-pages [aria-live="polite"]')?.textContent).toBe("2 / 2");
    expect(x.container.querySelector(".wm-focus")?.textContent).toContain("正文 card10");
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
  it("distinguishes a saved profile, an eligible generation and unavailable folders without blank drawers", async () => {
    vi.useFakeTimers();
    x.folders.push(
      {
        path: "/work/docs",
        unit: "docs",
        accessible: true,
        hasProfile: false,
        canGenerate: true,
        revision: 7
      },
      {
        path: "/work/no-model",
        unit: "none",
        accessible: true,
        hasProfile: false,
        canGenerate: false,
        revision: 0
      },
      { path: "/work/unknown", accessible: true, hasProfile: false }
    );
    x.override.mockImplementation((input) => {
      if (input.op !== "refresh") return;
      x.folders[1] = { ...x.folders[1]!, generating: true, canGenerate: false };
      return { ok: true };
    });
    await x.render();
    await x.esc();
    await x.click("关联目录");
    expect(x.container.querySelectorAll(".wm-folder-info > svg")).toHaveLength(4);
    expect(x.container.querySelector(".wm-folder-actions :is(img,svg)")).toBeNull();
    expect(x.container.querySelectorAll(".wm-empty-profile")).toHaveLength(2);
    expect(x.get("暂无环境画像")).toBeUndefined();
    await x.click("生成环境画像");
    expect(x.calls.filter((c) => c.op === "refresh")).toEqual([
      { op: "refresh", unit: "docs", path: "/work/docs", scope: "main", revision: 7 }
    ]);
    expect(x.container.querySelector<HTMLButtonElement>(".wm-generate button")?.disabled).toBe(true);
    expect(x.container.querySelector('[role="dialog"]')).toBeNull();
    x.folders[1] = { ...x.folders[1]!, generating: false, hasProfile: true, revision: 8 };
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(x.container.querySelectorAll('.wm-folder-actions [aria-haspopup="dialog"]')).toHaveLength(2);
    expect(x.calls.some((c) => c.op === "profile")).toBe(false);
    await x.render("en-US");
    expect(x.container.textContent).toContain("No profile yet");
  });
  it("keeps failed manual requests inline and never retries them on a timer", async () => {
    vi.useFakeTimers();
    x.folders[0] = {
      path: "/work/repo",
      accessible: true,
      unit: "repo",
      hasProfile: false,
      canGenerate: true,
      revision: 0
    };
    x.override.mockImplementation((input) => (input.op === "refresh" ? { ok: false } : undefined));
    await x.render("en-US");
    await x.esc();
    await x.click("Folders");
    await x.click("Generate profile");
    expect(x.container.querySelector(".wm-generate [role=alert]")).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(20000));
    expect(x.calls.filter((c) => c.op === "refresh")).toHaveLength(1);
    expect(x.get("Generate profile")?.disabled).toBe(false);
  });
  it("navigates real Markdown headings, switches folders and confirms the shared profile revision", async () => {
    x.folders.push({
      path: "/work/docs",
      unit: "docs",
      accessible: true,
      hasProfile: true,
      canGenerate: true,
      revision: 5
    });
    const doc = "### Intro\n\nText\n\n## Run\n\n```\n# sample\n```\n\n## Setup\n\nA\n\n### Files\n\nLast";
    x.override.mockImplementation((input) => {
      if (input.op === "clear") {
        x.folders[1] = { ...x.folders[1]!, hasProfile: false, revision: 6 };
        return { ok: true };
      }
      if (input.op === "profile" && input.unit === "docs")
        return {
          profile: {
            unit: "docs",
            path: "/work/docs",
            accessible: true,
            text: x.folders[1]!.hasProfile ? doc : undefined,
            revision: x.folders[1]!.revision!,
            shared: ["Main", "Other"]
          }
        };
    });
    await x.render();
    await x.esc();
    await x.click("关联目录");
    const trigger = x.get("查看环境画像");
    await x.click("查看环境画像");
    expect(x.get("跳转到章节")).toBeUndefined();
    await x.click("docs");
    expect(x.container.querySelector(".wm-profile-path")?.textContent).toBe("/work/docs");
    expect(x.container.textContent).not.toContain("Saved profile");
    await x.click("跳转到章节");
    expect(x.container.querySelectorAll(".wm-outline button")).toHaveLength(4);
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement?.textContent).toBe("Files");
    await x.click("Files");
    expect(x.container.querySelector(".wm-landed")?.textContent).toBe("Files");
    expect(document.activeElement).toBe(x.get("跳转到章节"));
    await x.click("跳转到章节");
    await x.esc();
    expect(x.container.querySelector(".wm-outline")).toBeNull();
    await x.click("清除画像");
    expect(x.container.querySelector('[role="alertdialog"]')?.textContent).toContain("Other");
    await x.esc();
    expect(document.activeElement).toBe(x.get("清除画像"));
    expect(x.calls.some((c) => c.op === "clear")).toBe(false);
    await x.click("清除画像");
    await act(async () => x.container.querySelector<HTMLButtonElement>(".wm-confirm .wm-danger")!.click());
    expect(x.calls.filter((c) => c.op === "clear")).toEqual([
      { op: "clear", scope: "main", unit: "docs", path: "/work/docs", revision: 5 }
    ]);
    expect(x.container.textContent).toContain("已清除环境画像");
    await x.esc();
    expect(document.activeElement).toBe(trigger);
    expect(x.get("生成环境画像")).toBeDefined();
  });
  it("reports an accepted generation with no output and unlocks manual generation", async () => {
    vi.useFakeTimers();
    x.folders[0] = {
      path: "/work/docs",
      unit: "docs",
      accessible: true,
      hasProfile: false,
      canGenerate: true,
      revision: 2
    };
    x.override.mockImplementation((input) => {
      if (input.op === "refresh") {
        x.folders[0] = { ...x.folders[0]!, generating: true, canGenerate: false };
        return { ok: true };
      }
    });
    await x.render();
    await x.esc();
    await x.click("关联目录");
    await x.click("生成环境画像");
    expect(x.get("正在生成")?.disabled).toBe(true);
    x.folders[0] = { ...x.folders[0]!, canGenerate: true, generating: false, revision: 3 };
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(x.container.querySelector(".wm-generate [role=alert]")).toBeTruthy();
    expect(x.get("生成环境画像")?.disabled).toBe(false);
    expect(x.calls.filter((c) => c.op === "refresh")).toHaveLength(1);
  });
  it("allows returning when the computer profile cannot be loaded", async () => {
    x.override.mockImplementation((input) => {
      if (input.op === "open" && input.scope === "pc") throw Error("unavailable");
    });
    await x.render();
    await x.esc();
    await x.click("标题 card2");
    await x.click("这台电脑");
    expect(x.container.querySelector(".wm-message[role=alert]")).toBeTruthy();
    await x.click("返回「Main」");
    expect(x.container.querySelector("article h2")?.textContent).toBe("标题 card2");
  });
  it("keeps the selected checkout when two directories share a profile", async () => {
    const path = "/work/feature";
    x.folders.push({ path, unit: "unit", accessible: true, hasProfile: true, canGenerate: true, revision: 3 });
    x.override.mockImplementation((input) => {
      if (input.op === "profile" && input.path === path)
        return { profile: { path, unit: "unit", accessible: true, text: "Shared profile", revision: 3, shared: [] } };
      if (input.op === "refresh") return { ok: false };
    });
    await x.render();
    await x.esc();
    await x.click("关联目录");
    await act(async () => {
      x.container.querySelectorAll<HTMLButtonElement>('.wm-folder-actions [aria-haspopup="dialog"]')[1]!.click();
    });
    expect(x.container.querySelector(".wm-profile-path")?.textContent).toBe(path);
    await x.click("main");
    expect(x.container.querySelector(".wm-profile-path")?.textContent).toBe("/work/main");
    await x.click("feature");
    await x.click("重新生成");
    expect(x.calls.filter((c) => c.op === "refresh")).toEqual([
      { op: "refresh", unit: "unit", path, scope: "main", revision: 3 }
    ]);
  });
  it("preserves the old profile if a refresh is rejected", async () => {
    x.folders[0] = { ...x.folders[0]!, accessible: true, canGenerate: true };
    x.override.mockImplementation((input) => {
      if (input.op === "profile")
        return {
          profile: {
            unit: "unit",
            path: "/work/main",
            accessible: true,
            text: "Previous text",
            revision: 8,
            shared: []
          }
        };
      if (input.op === "refresh") return { ok: false };
    });
    await x.render();
    await x.esc();
    await x.click("关联目录");
    await x.click("查看环境画像");
    await x.click("重新生成");
    expect(x.container.querySelector(".wm-profile-body")?.textContent).toContain("Previous text");
    expect(x.container.querySelector(".wm-profile-footer .wm-warning")).toBeTruthy();
    expect(x.get("重新生成")?.disabled).toBe(false);
  });
  it("returns from the computer to the same project, scroll position, article and keyboard target", async () => {
    await x.render();
    await x.esc();
    await x.click("关联目录");
    await x.click("标题 card4");
    await x.click("展开认知原文");
    await x.click("对话摘要");
    const list = x.container.querySelector<HTMLElement>(".wm-list")!;
    list.scrollTop = 48;
    await x.click("这台电脑");
    expect(x.container.querySelector(".wm-device p")?.textContent).toBe("macOS · arm64 · zsh");
    await x.click("返回「Main」");
    expect(document.activeElement).toBe(x.get("这台电脑"));
    expect(x.container.querySelector(".wm-list")?.scrollTop).toBe(48);
    expect(x.container.querySelector(".wm-raw")?.textContent).toContain("正文 card4");
    expect(x.get("对话摘要")?.getAttribute("aria-expanded")).toBe("false");
    expect(x.get("关联目录")?.getAttribute("aria-expanded")).toBe("true");
  });
  it("names the project when deleting the last insight and does nothing on Escape", async () => {
    x.change(x.refs.slice(0, 1));
    await x.render();
    await x.esc();
    await x.click("删除这条认知");
    expect(x.container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "「Main」的最后一条认知"
    );
    expect(x.container.querySelectorAll(".wm-confirm button")).toHaveLength(2);
    await x.esc();
    expect(x.calls.some((c) => c.op === "delete")).toBe(false);
    expect(document.activeElement).toBe(x.get("删除这条认知"));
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
