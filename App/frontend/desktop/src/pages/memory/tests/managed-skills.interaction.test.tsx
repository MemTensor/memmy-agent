// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, expect, vi } from "vitest";
import { ApiRequestError } from "../../../api/http.js";
import type { MemoryRuntimeClient } from "../../../api/memory-runtime-client.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { NotificationCenterProvider } from "../../../components/notification-center.js";
import { PanelVisibilityContext } from "../panel-visibility.js";
import { SkillsSubPage } from "../skills-sub-page.js";
import { createMemoryRuntimeClientStub, panelItemsOutput, skillPanelDetailFixture } from "./fixtures.js";

vi.mock("../../../analytics/use-analytics.js", () => ({ useAnalytics: () => ({ track: vi.fn() }) }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const time = "2026-12-01T00:00:00.000Z";
function make(source: string) {
  return {
    source,
    instance: source,
    record: "record-" + source,
    name: "report",
    status: "activated",
    updatedAt: time,
    createdAt: time,
    pending: false,
    displayTitle: { "zh-CN": "登记缺陷", "en-US": "Record Defects" },
    displayDescription: { "zh-CN": "整理验收记录", "en-US": "Organize the report" }
  };
}
const cleanup: Array<() => void> = [];
afterEach(async () => {
  await act(async () => {
    cleanup.splice(0).forEach((cb) => cb());
  });
  vi.useRealTimers();
});
async function render(duplicate = false, overrides: Partial<MemoryRuntimeClient> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanup.push(() => {
    root.unmount();
    container.remove();
  });
  const primary = make("teach-mode"),
    other = make("codex");
  const choices = duplicate
    ? [primary, other, { ...make("codex"), instance: "second", record: "record-second" }]
    : [primary, other];
  let allowed = true;
  const getPanelMemory = vi.fn(async (key: string) => {
    const [, instance, part] = key.split(":");
    if (!allowed) throw new ApiRequestError("Skill unavailable", 404);
    const metadata = {
      instance,
      choices,
      historyCount: 1,
      versionId: part === "version" ? "old" : undefined,
      history: part === "history" ? [{ id: "old", time, label: "1" }] : undefined
    };
    return {
      ...skillPanelDetailFixture,
      item: {
        ...skillPanelDetailFixture.item,
        id: "record-" + instance,
        metadata,
        body: part === "version" ? "older procedure" : "current " + instance
      }
    };
  });
  const manageRecordedSkill = vi.fn(async (id: string, action: string) => {
    primary.status = action === "archive" ? "archived" : "activated";
  });
  const client = createMemoryRuntimeClientStub({
    getPanelMemory,
    manageRecordedSkill,
    listPanelItems: async () =>
      panelItemsOutput(
        allowed
          ? [
              {
                ...skillPanelDetailFixture.item,
                metadata: {
                  instance: "teach-mode",
                  availableSources: ["teach-mode", "codex"],
                  choices
                }
              }
            ]
          : []
      ),
    ...overrides
  });
  const draw = (language: string, activeClient = client, visible = true) =>
    act(async () =>
      root.render(
        <I18nProvider language={language}>
          <NotificationCenterProvider>
            <PanelVisibilityContext.Provider value={visible}>
              <SkillsSubPage client={activeClient} onOpenMemoryReference={() => {}} />
            </PanelVisibilityContext.Provider>
          </NotificationCenterProvider>
        </I18nProvider>
      )
    );
  await draw("zh-CN");
  const click = (selector: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  return {
    container,
    getPanelMemory,
    manageRecordedSkill,
    draw,
    setVisible: (visible: boolean) => draw("zh-CN", client, visible),
    click,
    access: (value: boolean) =>
      act(async () => {
        allowed = value;
        window.dispatchEvent(new Event("memmy-panel-invalidated"));
      })
  };
}
function cards(n: number, title = "第一页") {
  const items = [0, 1, 2].map((i) => {
    const option = make("codex");
    option.instance = n + "-" + i;
    option.name = option.instance;
    option.displayTitle["zh-CN"] = i ? "技能" + i : title;
    return { ...skillPanelDetailFixture.item, metadata: { instance: option.instance, choices: [option] } };
  });
  return { ...panelItemsOutput(items), page: n, total: 45, totalPages: 3, hasNext: n < 3, hasPrev: n > 1 };
}
const next = ".memory-pagination__button:last-child";
it.each([150, 200, 250])("retains cards and the committed page during %i ms of automatic recovery", async (ms) => {
  vi.useFakeTimers();
  const { container, click } = await render(false, {
    async listPanelItems(input, _signal, events) {
      if (input.page === 1) return cards(1);
      events!.recovering();
      await new Promise((resolve) => setTimeout(resolve, ms));
      return cards(2, "第二页");
    }
  });
  const original = container.querySelector(".sk-card");
  const number = () => container.querySelector<HTMLInputElement>(".memory-pagination__input")?.value;
  await click(next);
  await act(async () => vi.advanceTimersByTimeAsync(ms - 1).then(() => {}));
  expect(container.querySelector(".sk-card")).toBe(original);
  expect(number()).toBe("1");
  expect(!!container.querySelector(".sk-page-recovery")).toBe(ms > 200);
  await act(async () => vi.advanceTimersByTimeAsync(1).then(() => {}));
  expect(number()).toBe("2");
  expect(container.textContent).toContain("第二页");
  expect(container.querySelector(".sk-page-recovery")).toBeNull();
});
it("retains safe content after a failed retry, localizes the error and retries the same target manually", async () => {
  let calls = 0;
  const toolbarRefresh = vi.fn();
  const { container, click } = await render(false, {
    refreshPanelView: toolbarRefresh,
    async listPanelItems(input, _signal, events) {
      if (++calls === 2) {
        events!.recovering();
        throw new ApiRequestError("Panel view expired; refresh", 409);
      }
      return cards(input.page!, input.page === 2 ? "手动重试成功" : "第一页");
    }
  });
  container.style.overflowY = "auto";
  container.scrollTop = 670;
  const input = container.querySelector<HTMLInputElement>(".memory-pagination__input")!;
  input.focus();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "2");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.blur());
  expect(input.value).toBe("1");
  expect(container.scrollTop).toBe(670);
  expect(container.textContent).toContain("第一页");
  expect(container.textContent).not.toContain("Panel view expired");
  expect(container.querySelector("[role=alert]")?.textContent).toContain("重试");
  await click(".sk-page-error button");
  expect(container.textContent).toContain("手动重试成功");
  expect(input.value).toBe("2");
  expect(container.scrollTop).toBe(0);
  expect(toolbarRefresh).not.toHaveBeenCalled();
  expect(calls).toBe(3);
});
it("applies the latest navigation only and cancels the local timer when a search supersedes recovery", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const { container, click } = await render(false, {
    async listPanelItems(input, _signal, events) {
      if (input.q) return cards(1, "搜索结果");
      if (input.page === 2) {
        events!.recovering();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      return cards(input.page!, input.page === 2 ? "迟到的响应" : "第一页");
    }
  });
  await click(next);
  const box = container.querySelector<HTMLInputElement>("input[type=search]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "report");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(300).then(() => {}));
  await act(async () => finish());
  expect(container.textContent).toContain("搜索结果");
  expect(container.textContent).not.toContain("迟到的响应");
  expect(container.querySelector(".sk-page-recovery")).toBeNull();
});
it("keeps the focused card mounted and offsets height changes above the first visible card", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const { container } = await render(false, {
    checkPanelView: async () => ({ updated: false }),
    async listPanelItems() {
      return cards(1, ++calls === 1 ? "标题" : "标题换行后发生了变化");
    }
  });
  const nodes = container.querySelectorAll<HTMLElement>(".sk-card");
  const button = nodes[1]!.querySelector<HTMLButtonElement>(".sk-open")!;
  button.focus();
  container.style.overflowY = "auto";
  container.scrollTop = 125;
  const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
  container.getBoundingClientRect = () => rect(0, 500);
  nodes[0]!.getBoundingClientRect = () => rect(-130, -10);
  nodes[1]!.getBoundingClientRect = () => rect(nodes[0]!.textContent!.includes("换行") ? 40 : 10, 140);
  await act(async () => vi.advanceTimersByTimeAsync(10000).then(() => {}));
  expect(container.textContent).toContain("换行");
  expect(container.scrollTop).toBe(155);
  expect(container.querySelectorAll(".sk-card")[1]).toBe(nodes[1]);
  expect(document.activeElement).toBe(button);
});

it("switches language and source, keeps an archived Teach Mode option, confirms deletion only for this instance", async () => {
  const { container, manageRecordedSkill, draw, click } = await render();
  expect(container.querySelectorAll(".sk-card").length).toBe(1);
  expect(container.textContent).toContain("登记缺陷");
  await click(".sk-open");
  expect(container.querySelector(".sk-source")?.textContent).toBe("Memmy");
  await click(".sk-status-action");
  expect(manageRecordedSkill).toHaveBeenCalledWith("teach-mode", "archive");
  expect(container.textContent).toContain("已启用 1/2");
  expect(container.querySelector(".sk-paused-source")).not.toBeNull();
  await draw("en-US");
  expect(container.textContent).toContain("Record Defects");
  await click(".sk-status-action");
  expect(manageRecordedSkill).toHaveBeenCalledWith("teach-mode", "reactivate");
  await click(".memory-delete-button");
  expect(container.textContent).toContain("Other sources are unaffected.");
  await click(".memory-delete-cancel-button:not(.sk-status-action)");
  expect(manageRecordedSkill).toHaveBeenCalledTimes(2);
  await click(".sk-source[aria-pressed=false]");
  expect(container.textContent).toContain("current codex");
  await click(".sk-source[aria-pressed=false]");
  await click(".memory-delete-button");
  await click(".memory-delete-button");
  expect(manageRecordedSkill).toHaveBeenCalledWith("teach-mode", "delete");
  expect(container.querySelector("aside")).toBeNull();
});
it("fetches only the expanded version, preserves current reading across withdrawal and dismisses the notification on recovery", async () => {
  const { container, getPanelMemory, click, access } = await render();
  await click(".sk-open");
  expect(getPanelMemory).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-tab=tasks]")).toBeNull();
  await click("[data-tab=versions]");
  expect(getPanelMemory.mock.calls.at(-1)?.[0]).toBe("skill-view:teach-mode:history");
  expect(container.textContent).not.toContain("older procedure");
  await click(".sk-ver");
  expect(container.textContent).toContain("older procedure");
  const scroll = container.querySelector<HTMLDivElement>(".memory-drawer__body")!;
  scroll.scrollTop = 115;
  await access(false);
  await access(false);
  expect(container.textContent).toContain("older procedure");
  expect(scroll.scrollTop).toBe(115);
  expect(document.querySelectorAll(".memmy-notification--info")).toHaveLength(1);
  expect(container.querySelector(".sk-card")).toBeNull();
  expect(container.querySelector<HTMLButtonElement>(".sk-status-action")?.disabled).toBe(true);
  await access(true);
  expect(document.querySelector(".memmy-notification--info")).toBeNull();
  await click(".sk-source[aria-pressed=false]");
  expect(container.textContent).not.toContain("older procedure");
  await access(false);
  await click(".memory-drawer__close");
  expect(document.querySelector(".memmy-notification--info")).toBeNull();
});

it("shows one source icon but allows opening each copy of a same-agent skill", async () => {
  const { container, click } = await render(true);
  expect(container.querySelectorAll(".sk-avatar")).toHaveLength(2);
  await click(".sk-open");
  const sources = container.querySelectorAll(".sk-source");
  expect(sources).toHaveLength(3);
  expect(sources[1]?.textContent).toContain("Codex · 1");
  expect(sources[2]?.textContent).toContain("Codex · 2");
  await click(".sk-source:last-child");
  expect(container.textContent).toContain("current second");
});

it.each([
  ["failed", "Clash Verge Rev", "Clash Verge Rev"],
  ["credit_uncertain", "· 7F3A", "Memmy"]
])(
  "shows a stable label and a localized terminal notice instead of a spinner for %s",
  async (setupIssue, label, shown) => {
    const option = {
      ...make("memmy"),
      name: "long_unreadable_private_skill_identifier",
      displayTitle: {},
      displayDescription: {},
      setupIssue,
      retryVersion: "a".repeat(64),
      fallbackLabel: label
    };
    const item = {
      ...skillPanelDetailFixture.item,
      id: option.record,
      metadata: { instance: option.instance, choices: [option], historyCount: 0 }
    };
    const { container, click, draw } = await render(false, {
      listPanelItems: async () => panelItemsOutput([item]),
      getPanelMemory: async () => ({ ...skillPanelDetailFixture, item })
    });
    await click(".sk-open");
    for (const selector of [".sk-card", ".sk-detail"]) {
      const node = container.querySelector(selector)!;
      expect(node.textContent).toContain(shown);
      expect(node.textContent).not.toContain("7F3A");
      expect(node.textContent).toContain("学习未完成");
      expect(node.textContent).toContain("暂无描述");
      expect(node.querySelector(".sk-retry:not([disabled]) svg")).not.toBeNull();
    }
    await draw("en-US");
    expect(container.textContent).toContain("Learning incomplete");
    expect(container.textContent).toContain("No description");
  }
);

it("shares retry progress, preserves archived state and never opens the drawer on a retry click", async () => {
  const version = "a".repeat(64);
  const option = {
    ...make("memmy"),
    status: "archived",
    setupIssue: "failed" as string | undefined,
    retryVersion: version
  };
  const item = {
    ...skillPanelDetailFixture.item,
    id: option.record,
    metadata: { instance: option.instance, choices: [option] }
  };
  let finish!: () => void;
  const submit = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { status: "accepted" as const };
  });
  const list = vi.fn(async () => panelItemsOutput([item]));
  const { container, click, draw } = await render(false, {
    listPanelItems: list,
    retrySkillLearning: submit,
    getPanelMemory: async () => ({ ...skillPanelDetailFixture, item })
  });
  const card = container.querySelector(".sk-card");
  await click(".sk-card .sk-retry");
  expect(container.querySelector(".sk-detail")).toBeNull();
  expect(container.textContent).toContain("技能学习中");
  await click(".sk-open");
  await draw("en-US");
  expect(container.querySelectorAll('.sk-retry:disabled[aria-busy="true"]')).toHaveLength(2);
  expect(container.querySelector(".sk-detail")?.textContent).toContain("Learning in progress");
  await click(".sk-detail .sk-retry");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith({ instance: "memmy", version, operationId: expect.any(String) });
  const frame = container.querySelector<HTMLDivElement>(".memory-drawer__body")!;
  const text = frame.querySelector<HTMLElement>(".sk-text")!;
  frame.scrollTop = 260;
  text.getBoundingClientRect = () => ({
    top: (container.querySelector("#sk-title")?.textContent === "Save Issues" ? 184 : 164) - frame.scrollTop
  }) as DOMRect;
  const position = text.getBoundingClientRect().top;
  option.setupIssue = undefined;
  option.displayTitle["en-US"] = "Save Issues";
  await act(async () => finish());
  expect(text.getBoundingClientRect().top).toBe(position);
  expect(container.querySelector(".sk-card")).toBe(card);
  expect(container.querySelector(".sk-pending, .sk-sep")).toBeNull();
  for (const selector of [".sk-card", ".sk-detail"]) {
    expect(container.querySelector(selector)?.textContent).toContain("Save Issues");
    expect(container.querySelector(selector)?.textContent).toContain("Disabled");
  }
  expect(list).toHaveBeenCalledOnce();
});

it("looks up a lost receipt without a second submission, and allows another user action after denial", async () => {
  const option = { ...make("codex"), setupIssue: "credit_uncertain", retryVersion: "a".repeat(64) };
  const item = {
    ...skillPanelDetailFixture.item,
    id: option.record,
    metadata: { instance: option.instance, choices: [option] }
  };
  const submit = vi
    .fn<NonNullable<MemoryRuntimeClient["retrySkillLearning"]>>()
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValue({ status: "declined" });
  const { container, click } = await render(false, {
    listPanelItems: async () => panelItemsOutput([item]),
    retrySkillLearning: submit,
    getPanelMemory: async () => ({ ...skillPanelDetailFixture, item })
  });
  await click(".sk-open");
  await click(".sk-detail .sk-retry");
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]![0]).toEqual({ ...submit.mock.calls[0]![0], checkOnly: true });
  expect(container.querySelectorAll(".sk-retry:not([disabled])")).toHaveLength(2);
  expect(container.textContent).not.toContain("lost response");
  await click(".sk-detail .sk-retry");
  expect(submit.mock.calls[2]![0].operationId).not.toBe(submit.mock.calls[0]![0].operationId);
});

it("only retries the selected installation and leaves the reader on a different source after a late reply", async () => {
  const selected = {
    ...make("codex"),
    setupIssue: "credit_uncertain" as string | undefined,
    retryVersion: "b".repeat(64)
  };
  const primary = make("teach-mode");
  primary.displayTitle["zh-CN"] = "录制验收流程";
  const item = (instance: string) => ({
    ...skillPanelDetailFixture.item,
    id: "record-" + instance,
    metadata: { instance, choices: [primary, selected] },
    body: "current " + instance
  });
  let finish!: () => void;
  const submit = vi.fn(async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return { status: "accepted" as const };
  });
  const { container, click } = await render(false, {
    listPanelItems: async () => panelItemsOutput([item(primary.instance)]),
    retrySkillLearning: submit,
    getPanelMemory: async (key) => ({ ...skillPanelDetailFixture, item: item(key.split(":")[1]!) })
  });
  await click(".sk-open");
  await click(".sk-source[aria-pressed=false]");
  await click(".sk-detail .sk-retry");
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ instance: selected.instance }));
  expect(container.querySelector(".sk-card .sk-retry")).toBeNull();
  await click(".sk-source[aria-pressed=false]");
  const scroll = container.querySelector<HTMLDivElement>(".memory-drawer__body")!;
  scroll.scrollTop = 115;
  selected.setupIssue = undefined;
  selected.displayTitle["zh-CN"] = "生成验收说明";
  await act(async () => finish());
  expect(container.querySelector(".sk-detail")?.textContent).toContain("current teach-mode");
  expect(container.querySelector(".sk-detail")?.textContent).not.toContain("生成验收说明");
  expect(container.querySelector(".sk-card")?.textContent).toContain("录制验收流程");
  expect(scroll.scrollTop).toBe(115);
  expect(submit).toHaveBeenCalledTimes(1);
});

function detailResponse(key: string, count = 13, onlyOneSource = false) {
  const [, instance, part, argument = ""] = key.split(":");
  const id = decodeURIComponent(argument);
  const choices = onlyOneSource ? [make("teach-mode")] : [make("teach-mode"), make("codex")];
  const metadata: Record<string, unknown> = {
    instance,
    choices,
    relatedCount: count,
    historyCount: 1,
    contentLanguage: "zh",
    trigger: "This trigger must not be promoted",
    related: [{ title: "Do not show this inline" }]
  };
  const body =
    "---\nmetadata:\n  name: 'skill'\n---\n## " + (part === "version" ? "Old" : "Current") + " " + instance;
  if (part === "tasks") {
    metadata.tasks = Array.from({ length: count }, (_, i) => ({
      id: "task:" + i,
      title: "原始任务 " + i,
      time
    })).slice(+argument, +argument + 5);
  } else if (part === "task") {
    metadata.taskId = id;
    metadata.taskSummary = "原始摘要 " + id;
  } else if (part === "conversation") {
    metadata.taskId = id;
    metadata.conversation = {
      task: {
        id,
        episode: {
          id,
          sessionId: "session",
          title: "完整任务 " + id,
          summary: "原始摘要 " + id,
          status: "closed",
          startedAt: time,
          endedAt: time,
          turnCount: 1,
          skillMemoryIds: [],
          pipelineStatus: "succeeded"
        },
        turns: [
          {
            rawTurnId: "raw",
            turnId: "turn",
            episodeId: id,
            userText: "检查缺失项",
            assistantText: "表单完整",
            createdAt: time
          }
        ],
        memoryIds: [],
        updatedAt: time
      }
    };
  } else if (part === "history") {
    metadata.history = [{ id: "v:1", time, label: "1.0" }];
  } else if (part === "version") metadata.versionId = id;
  return {
    ...skillPanelDetailFixture,
    item: { ...skillPanelDetailFixture.item, id: "record-" + instance, metadata, body }
  };
}

const taskRow = (n: number) => ".sk-related .memory-skill-timeline__item:nth-child(" + n + ") .sk-ver";
it("keeps originals out of the localized header and loads tasks, summaries and dialogue only when opened", async () => {
  const fetch = vi.fn(async (key: string) => detailResponse(key));
  const { container, click, draw } = await render(false, { getPanelMemory: fetch });
  await draw("en-US");
  const trigger = container.querySelector<HTMLButtonElement>(".sk-open")!;
  trigger.focus();
  await click(".sk-open");
  const frame = container.querySelector<HTMLDivElement>(".sk-main .memory-drawer__body")!;
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-tab=tasks]")?.getAttribute("aria-label")).toBe("Related tasks 13");
  expect(container.querySelectorAll(".sk-tabs-detail [role=tab]")).toHaveLength(4);
  expect(container.querySelector(".sk-source .lucide-check")).toBeNull();
  expect(container.querySelector(".sk-summary")).toBeNull();
  expect(frame.textContent).not.toMatch(/原始任务|Do not show|This trigger/);
  expect(frame.querySelector(".sk-yaml")?.textContent).toBe("---\nmetadata:\n  name: 'skill'\n---\n");
  for (const [offset, length] of [
    [0, 5],
    [5, 10],
    [10, 13]
  ] as const) {
    await click(offset ? ".sk-related .sk-load-next" : "[data-tab=tasks]");
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("skill-view:teach-mode:tasks:" + offset);
    expect(frame.querySelectorAll(".sk-task-head")).toHaveLength(length);
    if (offset) expect(document.activeElement).toBe(frame.querySelector(taskRow(offset + 1)));
  }
  expect(frame.querySelector(".sk-load-next")).toBeNull();
  expect(frame.textContent).not.toContain("原始摘要");
  await click(taskRow(1));
  await click(taskRow(2));
  expect(fetch.mock.calls.at(-1)?.[0]).toBe("skill-view:teach-mode:task:task%3A1");
  expect(frame.querySelectorAll(".sk-task-description")).toHaveLength(1);
  expect(frame.textContent).toContain("原始摘要 task:1");
  expect(frame.textContent).not.toContain("原始摘要 task:0");
  const link = frame.querySelector<HTMLButtonElement>(".sk-full-link")!;
  frame.scrollTop = 123;
  for (const back of ["escape", ".sk-return", ".sk-full-task .memory-drawer__close"]) {
    await click(".sk-full-link");
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("skill-view:teach-mode:conversation:task%3A1:0");
    expect(container.querySelector(".sk-full-task")?.textContent).toContain("表单完整");
    expect(document.activeElement).toBe(container.querySelector(".sk-full-task .sk-return"));
    expect(container.querySelector(".sk-main")?.hasAttribute("inert")).toBe(true);
    if (back === "escape")
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
    else await click(back);
    expect(container.querySelector(".sk-full-task")).toBeNull();
    expect(document.activeElement).toBe(link);
    expect(frame.scrollTop).toBe(123);
    expect(frame.querySelectorAll(".sk-task-head")).toHaveLength(13);
  }
  const requests = fetch.mock.calls.length;
  await click("[data-tab=body]");
  expect(frame.scrollTop).toBe(0);
  frame.scrollTop = 77;
  await click("[data-tab=tasks]");
  expect(frame.scrollTop).toBe(123);
  expect(frame.querySelectorAll(".sk-task-head")).toHaveLength(13);
  expect(frame.querySelector(".sk-full-link")).toBe(link);
  expect(fetch).toHaveBeenCalledTimes(requests);
  await click("[data-tab=versions]");
  await click(".sk-previous .sk-ver");
  expect(fetch.mock.calls.at(-1)?.[0]).toBe("skill-view:teach-mode:version:v%3A1");
  expect(frame.querySelectorAll(".sk-yaml")).toHaveLength(2);
  frame.scrollTop = 49;
  await click("[data-tab=body]");
  expect(frame.scrollTop).toBe(77);
  await click("[data-tab=versions]");
  expect(frame.scrollTop).toBe(49);
  expect(frame.querySelector(".sk-previous [aria-expanded=true]")).not.toBeNull();
  await act(async () => {
    container.querySelector("[data-tab=versions]")!.dispatchEvent(
      new KeyboardEvent("keydown", {key:"ArrowRight",bubbles:true})
    );
  });
  expect(document.activeElement).toBe(container.querySelector("[data-tab=more]"));
  expect(frame.querySelector(".sk-more .sk-copy")).not.toBeNull();
  await click(".sk-main .memory-drawer__close");
  expect(document.activeElement).toBe(trigger);
});

it("retains the loaded page on a transient failure and invalidates only a deleted task's section", async () => {
  let fail = true,
    count = 6;
  const { container, click } = await render(false, {
    getPanelMemory: async (key) => {
      if (key.endsWith("tasks:5") && fail) {
        fail = false;
        throw new Error("offline");
      }
      if (key.endsWith("task:task%3A0")) {
        count--;
        throw new ApiRequestError("gone", 404);
      }
      return detailResponse(key, count, true);
    }
  });
  await click(".sk-open");
  expect(container.querySelector(".sk-single")?.tagName).toBe("SPAN");
  await click("[data-tab=versions]");
  await click(".sk-previous .sk-ver");
  await click("[data-tab=tasks]");
  await click(".sk-related .sk-load-next");
  expect(container.querySelectorAll(".sk-task-head")).toHaveLength(5);
  await click(".sk-related .sk-read-status button");
  expect(container.querySelectorAll(".sk-task-head")).toHaveLength(6);
  await click(taskRow(1));
  expect(container.querySelector("[data-tab=tasks]")?.textContent).toContain("5");
  expect(container.querySelectorAll(".sk-task-head")).toHaveLength(5);
  expect(container.querySelector(".sk-task-description")).toBeNull();
  expect(container.querySelector(".sk-version-body")?.textContent).toContain("Old teach-mode");
});

it("ignores late summaries and keeps the drawer and source controls mounted across delayed and failed switches", async () => {
  let releaseSummary!: () => void, releaseSource!: () => void;
  let switches = 0;
  const { container, click } = await render(false, {
    getPanelMemory: async (key) => {
      if (key.endsWith("task:task%3A0"))
        await new Promise<void>((resolve) => {
          releaseSummary = resolve;
        });
      if (key === "skill-view:codex:detail") {
        switches++;
        if (switches === 1)
          await new Promise<void>((resolve) => {
            releaseSource = resolve;
          });
        if (switches === 2) throw new Error("unavailable");
      }
      return detailResponse(key);
    }
  });
  await click(".sk-open");
  const drawer = container.querySelector(".sk-main")!;
  const codex = drawer.querySelector(".sk-source[aria-pressed=false]")!;
  await click("[data-tab=tasks]");
  await click(taskRow(1));
  await click(taskRow(2));
  await act(async () => releaseSummary());
  expect(drawer.textContent).toContain("原始摘要 task:1");
  expect(drawer.textContent).not.toContain("原始摘要 task:0");
  const switchToOther = ".sk-source[aria-pressed=false]";
  await click(switchToOther);
  expect(container.querySelector(".sk-main")).toBe(drawer);
  expect(document.activeElement).toBe(codex);
  expect(drawer.querySelector("[data-tab=body]")?.getAttribute("aria-selected")).toBe("true");
  expect(drawer.querySelector("[data-tab=tasks]")).toBeNull();
  expect(drawer.querySelector(".sk-original")).toBeNull();
  expect(drawer.querySelector(".sk-task-description")).toBeNull();
  await click(switchToOther);
  await act(async () => releaseSource());
  expect(drawer.textContent).toContain("Current teach-mode");
  await click(switchToOther);
  expect(drawer.querySelector(".sk-original")).toBeNull();
  await click(".sk-main .sk-read-status button");
  expect(drawer.textContent).toContain("Current codex");
  await click(".sk-source[aria-pressed=true]");
  expect(switches).toBe(3);
});

it("freezes the current draft on withdrawal, rejects a late page and rechecks permission on recovery", async () => {
  let allowed = true,
    permission = 1,
    release!: () => void;
  const { container, click, access } = await render(false, {
    getPanelMemory: async (key) => {
      if (!allowed) throw new ApiRequestError("withdrawn", 403);
      const response = detailResponse(key);
      response.item.metadata.choices = [
        {
          ...make("teach-mode"),
          source: "computer_history",
          contentRevision: 2,
          permissionRevision: permission
        },
        make("codex")
      ];
      if (key.endsWith(":tasks:0"))
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return response;
    }
  });
  await click(".sk-open");
  await click(".sk-edit");
  const editor = container.querySelector<HTMLTextAreaElement>("textarea")!;
  const frame = container.querySelector<HTMLDivElement>(".sk-main .memory-drawer__body")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "unsaved draft");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("[data-tab=tasks]");
  frame.scrollTop = 92;
  allowed = false;
  await access(false);
  await act(async () => release());
  expect(container.querySelector(".sk-task-head")).toBeNull();
  expect(frame.scrollTop).toBe(92);
  expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("unsaved draft");
  expect(container.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(true);
  allowed = true;
  permission = 3;
  await access(true);
  expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("unsaved draft");
  expect(container.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(false);
  await click(".sk-source[aria-pressed=false]");
  expect(container.querySelector("textarea")).toBeNull();
  expect(frame.textContent).not.toContain("unsaved draft");
});

it("chooses title and purpose separately in the interface language without reloading", async () => {
  const option = {
    ...make("codex"),
    displayTitle: { "zh-CN": "创建测试报告" },
    displayDescription: { "en-US": "Write a report containing test results." },
    fallbackLabel: "test-report"
  };
  const item = {
    ...skillPanelDetailFixture.item,
    id: option.record,
    metadata: { instance: option.instance, choices: [option], historyCount: 0 }
  };
  const listPanelItems = vi.fn(async () => panelItemsOutput([item]));
  const getPanelMemory = vi.fn(async () => ({ ...skillPanelDetailFixture, item }));
  const { container, click, draw } = await render(false, { listPanelItems, getPanelMemory });
  await click(".sk-open");
  for (const selector of [".sk-card", ".sk-detail"]) {
    const text = container.querySelector(selector)?.textContent;
    expect(text).toContain("创建测试报告");
    expect(text).toContain("暂无描述");
    expect(text).not.toContain("Write a report");
  }
  await draw("en-US");
  expect(container.querySelector(".sk-open")?.textContent).toBe("Codex");
  for (const selector of [".sk-card", ".sk-detail"]) {
    const text = container.querySelector(selector)?.textContent;
    expect(text).not.toContain("创建测试报告");
    expect(text).toContain("Write a report containing test results.");
  }
  expect(listPanelItems).toHaveBeenCalledTimes(1);
  expect(getPanelMemory).toHaveBeenCalledTimes(1);
});

it("uses grouped totals across pages and preserves the active tab on an empty result", async () => {
  const listPanelItems = vi.fn<MemoryRuntimeClient["listPanelItems"]>(async (input) =>
    input.status === "resolving" ? panelItemsOutput([]) : cards(input.page!)
  );
  const countSkills = vi.fn<NonNullable<MemoryRuntimeClient["countSkills"]>>(async (input) =>
    input.status === "resolving" ? 0 : input.status === "archived" ? 4 : 41
  );
  const { container, click } = await render(false, { listPanelItems, countSkills });
  const counts = () => Array.from(container.querySelectorAll(".sk-count"), (n) => n.textContent);
  expect(counts()).toEqual(["45", "0", "41", "4"]);
  expect(countSkills).toHaveBeenCalledTimes(3);
  await click(next);
  await click('[data-tab="resolving"]');
  expect(listPanelItems.mock.calls.map(([input]) => [input.page, input.status])).toEqual([
    [1, undefined],
    [2, undefined],
    [1, "resolving"]
  ]);
  expect(countSkills).toHaveBeenCalledTimes(3);
  expect(container.querySelector("[role=tab][aria-selected=true]")?.getAttribute("data-tab")).toBe(
    "resolving"
  );
  expect(container.querySelector(".sk-card")).toBeNull();
  expect(counts()).toEqual(["45", "0", "41", "4"]);
});

function singleSourceItem(option: ReturnType<typeof make>, availableSources: string[]) {
  return {
    ...skillPanelDetailFixture.item,
    id: option.record,
    metadata: { instance: option.instance, availableSources, choices: [{ ...option }] }
  };
}

function delayedArchive(fail = false) {
  const pdf = { ...make("codex"), name: "pdf" };
  const word = { ...make("cursor"), name: "word" };
  const item = (skill: typeof pdf) => singleSourceItem(skill, ["codex", "cursor"]);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const client = {
    manageRecordedSkill: vi.fn(),
    listPanelItems: vi.fn(async () => panelItemsOutput([item(pdf), item(word)])),
    getPanelMemory: vi.fn(async (key: string) => ({
      ...skillPanelDetailFixture, item: item(key.split(":")[1] === pdf.instance ? pdf : word)
    })),
    archiveSkill: vi.fn(async (id: string) => {
      if (id === pdf.record) {
        await pending;
        if (fail) throw new Error("Archive failed");
        pdf.status = "archived";
      } else word.status = "archived";
      return { ok: true as const, id, status: "archived" as const, serverTime: time };
    })
  };
  return { client, finish };
}

it.each(["panel", "document", "failure", "early return"])("releases archive controls across visibility changes: %s", async scenario => {
  const { client, finish } = delayedArchive(scenario === "failure");
  const { click, container, setVisible } = await render(false, client);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  cleanup.push(() => hidden.mockRestore());
  const show = (visible: boolean) => scenario === "document" ? act(async () => {
    hidden.mockReturnValue(!visible);
    document.dispatchEvent(new Event("visibilitychange"));
  }) : setVisible(visible);
  const button = () => container.querySelector<HTMLButtonElement>(".sk-status-action")!;
  await click('[data-card="pdf"] .sk-open');
  await click(".sk-status-action");
  expect(client.archiveSkill).toHaveBeenCalledWith("record-codex");
  expect(button().disabled).toBe(true);
  await click(".memory-drawer__close");
  await show(false);
  if (scenario === "early return") {
    await show(true);
    await click('[data-card="word"] .sk-open');
    expect(container.querySelector("aside")).toBeNull();
    await act(async () => finish());
  } else {
    client.listPanelItems.mockClear();
    client.getPanelMemory.mockClear();
    await act(async () => finish());
    expect(client.listPanelItems).not.toHaveBeenCalled();
    expect(client.getPanelMemory).not.toHaveBeenCalled();
    await show(true);
  }
  await click('[data-card="pdf"] .sk-open');
  expect(button().textContent).toBe(scenario === "failure" ? "归档" : "重新启用");
  expect(button().disabled).toBe(false);
  await click(".memory-drawer__close");
  await click('[data-card="word"] .sk-open');
  expect(button().disabled).toBe(false);
  await click(".sk-status-action");
  expect(client.archiveSkill.mock.calls).toEqual([["record-codex"], ["record-cursor"]]);
});

it("keeps the new client's archive locked when the old client finishes", async () => {
  const first = delayedArchive();
  const second = delayedArchive();
  const { click, container, draw } = await render(false, first.client);
  const openPdf = () => click('[data-card="pdf"] .sk-open');
  await openPdf();
  await click(".sk-status-action");
  expect(first.client.archiveSkill).toHaveBeenCalledTimes(1);
  await draw("zh-CN", createMemoryRuntimeClientStub(second.client));
  await openPdf();
  await click(".sk-status-action");
  expect(second.client.archiveSkill).toHaveBeenCalledTimes(1);
  await act(async () => first.finish());
  expect(container.querySelector<HTMLButtonElement>(".sk-status-action")?.disabled).toBe(true);
  await click(".memory-drawer__close");
  await openPdf();
  expect(container.querySelector("aside")).toBeNull();
  await act(async () => second.finish());
  await openPdf();
  expect(container.querySelector<HTMLButtonElement>(".sk-status-action")?.disabled).toBe(false);
  expect(second.client.archiveSkill).toHaveBeenCalledTimes(1);
});

it.each(["before", "after"])("keeps the disabled tab current when archive completes %s switching tabs", async order => {
  vi.useFakeTimers();
  const pdf = { ...make("codex"), name: "pdf" };
  const word = { ...make("cursor"), name: "word" };
  const rows = (status?: string) => [pdf, word].filter(x => !status || x.status === status);
  const item = (x: typeof pdf) => singleSourceItem(x, ["codex", "cursor"]);
  let finish!: () => void;
  const archiveSkill = vi.fn(async (id: string) => {
    await new Promise<void>(resolve => { finish = resolve; });
    pdf.status = "archived";
    return { ok: true as const, id, status: "archived" as const, serverTime: time };
  });
  const listPanelItems = vi.fn<MemoryRuntimeClient["listPanelItems"]>(async ({ status }) =>
    panelItemsOutput(rows(status).map(item))
  );
  const { container, click } = await render(false, {
    archiveSkill,
    listPanelItems,
    countSkills: async ({ status }) => rows(status).length,
    checkPanelView: async () => ({ updated: false }),
    getPanelMemory: async () => ({ ...skillPanelDetailFixture, item: item(pdf) })
  });
  const visible = () => Array.from(container.querySelectorAll(".sk-card"), n => n.getAttribute("data-card"));
  await click("[data-tab=activated]");
  await click('[data-card="pdf"] .sk-open');
  await click(".sk-status-action");
  expect(archiveSkill).toHaveBeenCalledWith(pdf.record);
  if (order === "before") await act(async () => finish());
  await click(".memory-drawer__close");
  await click("[data-tab=archived]");
  if (order === "after") await act(async () => finish());

  expect(container.querySelector("aside")).toBeNull();
  expect(container.querySelector("[data-tab=archived]")?.getAttribute("aria-selected")).toBe("true");
  expect(visible()).toEqual(["pdf"]);
  expect(Array.from(container.querySelectorAll(".sk-count"), n => n.textContent)).toEqual(["2", "0", "1", "1"]);
  expect(listPanelItems.mock.calls.at(-1)![0].status).toBe("archived");
  listPanelItems.mockClear();
  await act(async () => vi.advanceTimersByTimeAsync(31_000).then(() => {}));
  expect(listPanelItems).toHaveBeenCalled();
  expect(listPanelItems.mock.calls.every(([input]) => input.status === "archived")).toBe(true);
  expect(visible()).toEqual(["pdf"]);
  await click("[data-tab=activated]");
  expect(visible()).toEqual(["word"]);
  expect(archiveSkill).toHaveBeenCalledTimes(1);
});

it.each(["reactivate", "approve", "delete", "edit"])("refreshes the latest source and search after a late %s", async action => {
  vi.useFakeTimers();
  const pdf = { ...make("computer_history"), name: "pdf" };
  if (action === "reactivate") pdf.status = "archived";
  if (action === "approve") pdf.status = "resolving";
  const word = { ...make("cursor"), name: "word" };
  const item = (x: typeof pdf) => singleSourceItem(x, ["computer_history", "cursor"]);
  const listPanelItems = vi.fn<MemoryRuntimeClient["listPanelItems"]>(async ({ sourceAgent, q }) =>
    panelItemsOutput(
      [pdf, word].filter(x => (!sourceAgent || x.source === sourceAgent) && (!q || x.name.includes(q))).map(item)
    )
  );
  let finish!: () => void;
  const write = vi.fn(async (operation: string, id: string) => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { ok: true as const, id, status: "activated" as const, serverTime: time };
  });
  const { container, click } = await render(false, {
    listPanelItems,
    getPanelMemory: async () => ({ ...skillPanelDetailFixture, item: item(pdf) }),
    reactivateSkill: id => write("reactivate", id),
    approveObservedSkill: id => write("approve", id),
    updateObservedSkill: async id => ({ ...(await write("edit", id)), version: 5 }),
    deleteMemory: async id => {
      await write("delete", id);
      return { id, ok: true, kind: "skill", status: "deleted", changeSeq: 1, syncCursor: "", serverTime: time };
    }
  });
  await click('[data-card="pdf"] .sk-open');
  if (action === "delete") {
    await click(".memory-delete-button");
    await click(".memory-delete-button");
  } else if (action === "edit") {
    await click(".sk-edit");
    await click(".sk-text button[type=submit]");
  } else await click(".sk-status-action");
  expect(write).toHaveBeenCalledWith(action, pdf.record);
  await click(".memory-drawer__close");
  await click(".sk-filter-trigger");
  await click('.sk-origin-menu [data-source-key="cursor"]');
  const box = container.querySelector<HTMLInputElement>("input[type=search]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "word");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  listPanelItems.mockClear();
  await act(async () => finish());
  expect(listPanelItems.mock.calls[0]![0]).toMatchObject({ sourceAgent: "cursor", q: "word", page: 1 });
  await act(async () => vi.advanceTimersByTimeAsync(300).then(() => {}));
  expect(listPanelItems).toHaveBeenCalledTimes(1);
  expect(container.querySelector("aside")).toBeNull();
  expect(container.querySelectorAll(".sk-card")).toHaveLength(1);
  expect(container.querySelector('[data-card="word"]')).not.toBeNull();
  expect(write).toHaveBeenCalledTimes(1);
});

it("refreshes the requested page and falls back if an archive removes the last card on a page", async () => {
  const items = Array.from({ length: 21 }, (_, i) => {
    const name = "skill-" + i;
    return singleSourceItem({ ...make("codex"), instance: name, record: name, name }, ["codex"]);
  });
  let finish!: () => void;
  const listPanelItems = vi.fn<MemoryRuntimeClient["listPanelItems"]>(async ({ page = 1 }) => {
    const total = items.length;
    const totalPages = Math.ceil(total / 20);
    return {
      ...panelItemsOutput(items.slice((page - 1) * 20, page * 20)),
      page, total, totalPages, hasPrev: page > 1, hasNext: page < totalPages
    };
  });
  const { container, click } = await render(false, {
    listPanelItems,
    getPanelMemory: async () => ({ ...skillPanelDetailFixture, item: items[0]! }),
    archiveSkill: async id => {
      await new Promise<void>(resolve => { finish = resolve; });
      items.splice(items.findIndex(x => x.id === id), 1);
      return { ok: true, id, status: "archived", serverTime: time };
    }
  });
  await click("[data-tab=activated]");
  await click('[data-card="skill-0"] .sk-open');
  await click(".sk-status-action");
  await click(".memory-drawer__close");
  await click(next);
  expect(container.querySelector(".sk-card")?.getAttribute("data-card")).toBe("skill-20");
  listPanelItems.mockClear();
  await act(async () => finish());
  expect(listPanelItems.mock.calls.map(([input]) => input.page)).toEqual([2, 1]);
  expect(container.querySelectorAll(".sk-card")).toHaveLength(20);
  expect(container.querySelector('[data-card="skill-0"]')).toBeNull();
  expect(container.querySelector("[data-tab=activated] .sk-count")?.textContent).toBe("20");
});

it("ignores a post-archive detail read that completes after the client changes", async () => {
  const pdf = make("codex");
  const item = () => singleSourceItem(pdf, ["codex"]);
  let finish!: () => void;
  const { container, click, draw } = await render(false, {
    listPanelItems: async () => panelItemsOutput([item()]),
    getPanelMemory: async () => {
      if (pdf.status === "archived") await new Promise<void>(resolve => { finish = resolve; });
      return { ...skillPanelDetailFixture, item: item() };
    },
    archiveSkill: async id => {
      pdf.status = "archived";
      return { ok: true, id, status: "archived", serverTime: time };
    }
  });
  await click(".sk-open");
  await click(".sk-status-action");
  const listPanelItems = vi.fn(async () => panelItemsOutput([]));
  await draw("zh-CN", createMemoryRuntimeClientStub({
    listPanelItems, manageRecordedSkill: vi.fn(), getPanelMemory: vi.fn()
  }));
  listPanelItems.mockClear();
  await act(async () => finish());
  expect(listPanelItems).not.toHaveBeenCalled();
  expect(container.querySelector("aside")).toBeNull();
});

it("keeps the PDF card in place, opens an enabled copy and only changes tabs on the last archive", async () => {
  const copies = ["codex", "claude_code", "cursor"].map((source) => ({ ...make(source), name: "pdf" }));
  const counts = (status?: string) => {
    const active = copies.some((x) => x.status === "activated");
    return !status ? 3 : status === "activated" ? (active ? 3 : 2) : Number(status === "archived" && !active);
  };
  const update = (record: string, status: "archived" | "activated") => {
    copies.find((x) => x.record === record)!.status = status;
    return { id: record, status, serverTime: time };
  };
  const { container, click, draw } = await render(false, {
    countSkills: async (input) => counts(input.status),
    listPanelItems: async ({ status }) => {
      const pdf = {
        ...skillPanelDetailFixture.item,
        metadata: {
          instance: "codex",
          openInstance: copies.find((c) => c.status === "activated")?.instance ?? "codex",
          choices: copies
        }
      };
      const others = cards(1).items.slice(0, 2);
      if (status === "archived") return panelItemsOutput(counts(status) ? [pdf] : []);
      if (counts(status) === 3) others.splice(1, 0, pdf);
      return panelItemsOutput(others);
    },
    getPanelMemory: async (key) => {
      const instance = key.split(":")[1]!;
      return {
        ...skillPanelDetailFixture,
        item: { ...skillPanelDetailFixture.item, id: "record-" + instance, metadata: { instance, choices: copies } }
      };
    },
    archiveSkill: async (id) => update(id, "archived"),
    reactivateSkill: async (id) => update(id, "activated")
  });
  const totals = () => Array.from(container.querySelectorAll(".sk-tabs-status .sk-count"), (n) => n.textContent);
  const pdf = '.sk-card[data-card="pdf"]';
  const node = () => container.querySelector(pdf);
  await click('[data-tab="activated"]');
  const original = node();
  expect(original).not.toBeNull();
  expect(totals()).toEqual(["3", "0", "3", "0"]);
  for (const [index, source] of ["Codex", "Claude Code", "Cursor"].entries()) {
    await click(pdf + " .sk-open");
    expect(container.querySelector(".sk-source[aria-pressed=true]")?.textContent).toContain(source);
    await click(".sk-status-action");
    await click(".memory-drawer__close");
    if (index < 2) {
      expect(node()).toBe(original);
      expect(container.querySelectorAll(".sk-card")[1]).toBe(original);
      expect(node()?.querySelector(".memory-pill")?.textContent).toBe("已启用 " + (2 - index) + "/3");
      expect(node()?.querySelectorAll(".sk-avatar")).toHaveLength(3);
      expect(totals()).toEqual(["3", "0", "3", "0"]);
    }
  }
  expect(node()).toBeNull();
  expect(totals()).toEqual(["3", "0", "2", "1"]);
  await click('[data-tab="archived"]');
  expect(container.querySelectorAll(".sk-card")).toHaveLength(1);
  expect(node()?.querySelector(".memory-pill")?.textContent).toBe("已停用");
  await click(pdf + ' [data-source="cursor"]');
  await click(".sk-status-action");
  await click(".memory-drawer__close");
  expect(node()).toBeNull();
  expect(totals()).toEqual(["3", "0", "3", "0"]);
  await draw("en-US");
  const tab = container.querySelector('[data-tab="archived"]')!;
  expect(tab.getAttribute("aria-label")).toBe("Disabled 0");
  expect(tab.getAttribute("aria-selected")).toBe("true");
  await act(async () => {
    tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(container.querySelector('[data-tab="all"]')?.getAttribute("aria-selected")).toBe("true");
  expect(node()?.querySelector(".memory-pill")?.textContent).toBe("1 of 3 enabled");
});

it("separates the Memmy union from each method and ignores obsolete or failed counts", async () => {
  const available = ["memmy", "teach-mode", "computer_history", "codex", "custom"];
  const listPanelItems = vi.fn<MemoryRuntimeClient["listPanelItems"]>(async (input) => {
    const option = make(input.sourceAgent ?? "memmy");
    if (input.excludedSourceAgents && !available.includes("cursor")) available.push("cursor");
    return panelItemsOutput([
      {
        ...skillPanelDetailFixture.item,
        metadata: {
          instance: option.instance,
          choices: [option],
          availableSources: [...available]
        }
      }
    ]);
  });
  let stale!: (n: number) => void;
  const countSkills = vi.fn<NonNullable<MemoryRuntimeClient["countSkills"]>>(async (input) => {
    if (input.status === "activated") throw new Error("unavailable");
    if (!input.excludedSourceAgents && !input.sourceAgent)
      return new Promise<number>((r) => {
        stale = r;
      });
    return 1;
  });
  const { container, click } = await render(false, { listPanelItems, countSkills });
  for (const method of ["__memmy__", "teach-mode", "computer_history", "memmy"]) {
    await click(".sk-filter-trigger");
    await click('.sk-origin-menu [data-source-key="__memmy__"]');
    expect(container.querySelectorAll(".sk-method-menu button")).toHaveLength(4);
    await click('.sk-method-menu [data-source-key="' + method + '"]');
    const input = listPanelItems.mock.calls.at(-1)![0];
    if (method === "__memmy__") expect(input.excludedSourceAgents).toEqual(["codex", "cursor", "custom"]);
    else expect(input.sourceAgent).toBe(method);
    expect(container.querySelector(".sk-brand")?.textContent).toContain("Memmy");
  }
  await act(async () => stale(99));
  expect(container.querySelector("[data-tab=resolving] .sk-count")?.textContent).toBe("1");
  expect(container.querySelector("[data-tab=activated] .sk-count")).toBeNull();
  await click("[data-tab=activated]");
  expect(listPanelItems.mock.calls.at(-1)![0]).toMatchObject({
    sourceAgent: "memmy",
    status: "activated",
    page: 1
  });
});
