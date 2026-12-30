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
  const calls: FieldPanelInput[] = [];
  const panelFields = async (input: FieldPanelInput): Promise<FieldPanelOutput> => {
    calls.push(input);
    switch (input.op) {
      case "catalog":
        return {
          ready: true,
          projects: [
            project,
            { ...project, id: "past", name: "Previous", historical: true },
            { ...project, id: "pc", name: "", kind: "machine" }
          ]
        };
      case "open":
        return {
          current: { ...project, id: input.scope, count: refs.length },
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
                { id: "memo", at: "2026-01-01", agent: "codex", summary: "summary", task: "task", turn: "turn25" }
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
  const client = createMemoryRuntimeClientStub({ panelFields, getPanelMemory: async () => memoryDetailFixture });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("project reader", () => {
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
    expect(x.container.querySelector('[data-message-id="turn25:user"]')?.textContent).toContain("question 25");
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
  it("withdraws access without inserting or resorting late additions", async () => {
    vi.useFakeTimers();
    await x.render();
    await x.esc();
    await x.click("查看相关记忆");
    const latest = x.calls.find((c) => c.op === "open");
    expect(latest).toBeTruthy();
    await x.render("zh-CN", false);
    expect(x.container.querySelector(".memory-drawer")).toBeNull();
    x.change([{ ...x.refs[0]!, id: "late" }, ...x.refs.slice(1).reverse()]);
    await x.render();
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(x.container.querySelector(".memory-drawer")).toBeNull();
    expect(x.container.textContent).not.toContain("标题 late");
    expect(x.container.querySelector("article h2")?.textContent).toBe("标题 card1");
    expect(x.calls.filter((c) => c.op === "open").length).toBeGreaterThan(1);
  });
});
