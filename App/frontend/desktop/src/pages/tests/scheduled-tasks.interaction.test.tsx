// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EnterpriseScheduleJob } from "@memmy/local-api-contracts";
import type { AppClients } from "../../api/client-types.js";
import { ApiClientsContext, AppProviders } from "../../app/providers.js";
import { useAppState, type AppStateContextValue } from "../../state/app-state.js";
import { appActions } from "../../state/app-actions.js";
import { assignCatalogPreset, createModelWorkspace, setTaskModelCandidates, upsertByokPreset } from "../../state/model-workspace.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";
import { ENTERPRISE_SCHEDULE_TEMPLATES } from "../enterprise-schedule-model.js";
import { zhCNScheduleMessages } from "../../i18n/schedule-messages.js";
import { scheduleDraftModelAvailable } from "../../components/schedule-model-selector.js";
import { emptyEnterpriseScheduleDraft } from "../enterprise-schedule-model.js";
import { SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const now = new Date().toISOString();
const task: EnterpriseScheduleJob = {
  id: "1", version: 12, name: "汇总", prompt: "汇总当天进展", status: "paused", system: false,
  instanceId: "memmy", engineId: "memmy", modelMode: "auto", modelPresetId: null, model: null,
  rule: { kind: "daily", time: "09:00" }, timeZone: "Asia/Shanghai", projectId: null,
  nextRunAt: null, runningCount: 0, activeFrom: null, activeUntil: null, attachments: [],
  source: { kind: "desktop", channel: null, actorLabel: null }, createdAt: now, updatedAt: now,
  delivery: { enabled: false, channel: null, recipientLabel: null },
};
const snapshot = (...jobs: EnterpriseScheduleJob[]) => ({
  jobs, runs: [], capabilities: { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] },
});
const mutate = vi.fn();
const list = vi.fn();
const upload = vi.fn();
let root: Root;
let app: AppStateContextValue;
function Observe() {
  app = useAppState();
  return null;
}
async function configureModel() {
  const preset = upsertByokPreset(createModelWorkspace(), {
    presetId: "test-chat", provider: "openai", endpoint: "https://model.example.test/v1",
    protocol: "openai-chat-completions", model: "test-model", capabilities: ["agent"],
  });
  const workspace = assignCatalogPreset(preset.workspace, "byok", "agent", preset.presetId);
  await act(async () => {
    app.dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "byok" } }, "/scheduled-tasks"));
    app.dispatch(appActions.modelConfigUpdated({ catalog: workspace.catalog }));
  });
}

beforeEach(async () => {
  const clients = { memmyAgent: {
    listScheduledTasks: list.mockResolvedValue(snapshot(task, { ...task, id: "2", system: true, name: "dream" })),
    mutateScheduledTask: async (input: unknown) => {
      const result = await mutate(input);
      list.mockResolvedValue(result);
      return result;
    },
    uploadScheduleAttachments: upload,
  } } as unknown as AppClients;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<AppProviders>
    <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
      <Observe /><SchedulesPage />
    </ApiClientsContext.Provider>
  </AppProviders>));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  mutate.mockReset();
  upload.mockReset();
});

async function click(label: string, scope = ".schedule-page") {
  const button = [...document.querySelectorAll<HTMLButtonElement>(scope + " button")]
    .find(element => (element.getAttribute("aria-label") ?? element.textContent) === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

it("keeps protected jobs read-only, resumes and pauses, then confirms deletion in the editor", async () => {
  const rows = document.querySelectorAll(".schedule-job-row");
  expect(rows[1].textContent).toContain("只读");
  expect(rows[1].querySelector(".schedule-job-actions")).toBeNull();
  await act(async () => rows[1].querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
  expect(document.querySelector<HTMLFieldSetElement>("fieldset.schedule-form-main")?.disabled).toBe(true);
  expect(document.querySelector(".schedule-history")?.closest("fieldset")).toBeNull();
  await click("取消");
  mutate.mockResolvedValueOnce(snapshot({ ...task, status: "active" }))
    .mockResolvedValueOnce(snapshot(task)).mockResolvedValueOnce(snapshot());
  await click("恢复");
  expect(mutate).toHaveBeenCalledWith({ action: "batch", input: {
    action: "resume", jobs: [{ id: "1", expectedVersion: 12 }], idempotencyKey: expect.any(String),
  } });
  await click("暂停");
  expect(mutate.mock.lastCall?.[0].input.action).toBe("pause");
  await act(async () => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
  await click("删除");
  expect(mutate).toHaveBeenCalledTimes(2);
  await click("取消", '[role="dialog"]');
  await click("删除");
  await click("删除", '[role="dialog"]');
  expect(mutate.mock.lastCall?.[0].input.action).toBe("delete");
  expect(document.querySelector(".schedule-empty")).not.toBeNull();
});

it("creates a job from a translated template and exposes the run filters", async () => {
  await configureModel();
  await click("从模板添加");
  expect(document.querySelector(".schedule-template-modal")?.closest(".app-frame-main")).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>(".schedule-template-card")!.click());
  expect(document.querySelector<HTMLInputElement>(".schedule-input")?.value).toBe("每日销售简报");
  mutate.mockResolvedValueOnce(snapshot(task));
  await click("保存");
  expect(mutate.mock.lastCall?.[0]).toMatchObject({ action: "save", target: null,
    definition: { name: "每日销售简报", engineId: "memmy", prompt: expect.any(String) } });
  await click("运行记录");
  await click("筛选运行记录");
  expect(document.querySelector(".schedule-run-filter__button")?.getAttribute("aria-expanded")).toBe("true");
});

it("refreshes after a successful mutation and ignores ordinary window focus", async () => {
  const calls = list.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(list).toHaveBeenCalledTimes(calls);
  mutate.mockResolvedValueOnce(snapshot({ ...task, status: "active" }));
  await click("恢复");
  expect(list).toHaveBeenCalledTimes(calls + 1);
});

it("refreshes on schedule events and ignores a stale revision", async () => {
  list.mockResolvedValueOnce({ ...snapshot({ ...task, name: "已更新" }), revision: 10 })
    .mockResolvedValueOnce({ ...snapshot(), revision: 9 });
  for (let i = 0; i < 2; i++) {
    await act(async () => { window.dispatchEvent(new Event("memmy:schedules-changed")); });
    expect(document.querySelector(".schedule-job-row__main")?.textContent).toContain("已更新");
  }
});

it("saves against the current job version while preserving an unsaved edit across a refresh", async () => {
  await configureModel();
  await act(async () => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
  const name = document.querySelector<HTMLInputElement>(".schedule-input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "未保存的修改");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  list.mockResolvedValueOnce({ ...snapshot({ ...task, version: 13, status: "active" }), revision: 2 });
  await act(async () => { window.dispatchEvent(new Event("memmy:schedules-changed")); });
  expect(name.value).toBe("未保存的修改");
  mutate.mockResolvedValueOnce({ ...snapshot({ ...task, version: 14, name: name.value }), revision: 3 });
  await click("保存");
  expect(mutate).toHaveBeenCalledWith(expect.objectContaining({
    target: { id: task.id, expectedVersion: 13 }, definition: expect.objectContaining({ name: "未保存的修改" }),
  }));
});

it("navigates to other sidebar routes without saving the form", async () => {
  act(() => app.dispatch(appActions.navigate("/scheduled-tasks")));
  await click("添加定时任务");
  clickText("连接与工具", ".app-frame-nav-button");
  expect(app.state.navigation.currentPath).toBe("/tools");
  expect(mutate).not.toHaveBeenCalled();
});

it("requires an available default model and keeps the three enterprise controls hidden", async () => {
  await act(async () => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
  await act(async () => {
    app.dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "byok" } }, "/scheduled-tasks"));
    app.dispatch(appActions.modelConfigUpdated({ catalog: createModelWorkspace().catalog }));
  });
  const saveButton = () => [...document.querySelectorAll<HTMLButtonElement>(".schedule-form-actions button")].find(button => button.textContent === "保存")!;
  expect(saveButton().disabled).toBe(true);
  expect(document.querySelector(".schedule-field__error")?.textContent).toContain("模型");
  expect(document.querySelector(".schedule-agent-picker")).toBeNull();
  await configureModel();
  expect(saveButton().disabled).toBe(false);
});

it("keeps an unavailable manual model visible until the user selects an offered model", async () => {
  await configureModel();
  const initial = createModelWorkspace(app.state.modelConfig);
  const alternate = upsertByokPreset(initial, {
    presetId: "alternate", provider: "openai", endpoint: "https://model.example.test/v1",
    protocol: "openai-chat-completions", model: "sales-alternate", capabilities: ["agent"],
  });
  const workspace = setTaskModelCandidates(alternate.workspace, "byok", ["test-chat", alternate.presetId]);
  const draft = { ...emptyEnterpriseScheduleDraft({ engineId: "memmy", instanceId: "memmy" }),
    modelPresetId: alternate.presetId, model: "sales-alternate" };
  expect(scheduleDraftModelAvailable(draft, workspace.catalog, "byok")).toBe(true);
  expect(scheduleDraftModelAvailable({ ...draft, model: "withdrawn" }, workspace.catalog, "byok")).toBe(false);
  act(() => app.dispatch(appActions.modelConfigUpdated({ catalog: workspace.catalog })));
  clickText("添加定时任务");
  const trigger = () => document.querySelector<HTMLButtonElement>(".agent-model-selector__button")!;
  act(() => trigger().click());
  expect([...document.querySelectorAll(".agent-model-selector__menu [role=option]")].map(item => item.textContent))
    .toEqual(["test-model", "sales-alternate"]);
  const key = (value: string) => act(() => {
    trigger().dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
  });
  key("Escape");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(trigger().textContent).toBe("test-model");
  key(" ");
  key("ArrowUp");
  expect(document.querySelector(".agent-model-selector__menu .select-control__option--active")?.textContent).toBe("sales-alternate");
  key("ArrowDown");
  key("ArrowDown");
  key("Enter");
  expect(trigger().textContent).toBe("sales-alternate");
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  act(() => app.dispatch(appActions.modelConfigUpdated({ catalog: initial.catalog })));
  expect(trigger().disabled).toBe(false);
  expect(document.querySelector(".agent-model-selector")?.getAttribute("title")).toContain("当前模型或连接已失效");
  expect(document.body.textContent).toContain(zhCNScheduleMessages.validationModel);
  act(() => trigger().click());
  clickText("test-model", ".agent-model-selector__menu button");
  expect(document.body.textContent).not.toContain(zhCNScheduleMessages.validationModel);
});

it("shows partial stop failures while retaining the ended job", async () => {
  mutate.mockResolvedValueOnce({ ...snapshot({ ...task, status: "ended", endReason: "manual", runningCount: 1 }),
    cancellationFailures: [{ scheduleId: task.id, message: "session disconnected" }] });
  await click("结束");
  await click("结束", '[role="dialog"]');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("session disconnected");
  expect(document.querySelector(".schedule-job-row")?.textContent).toContain("已结束");
});

function clickText(text: string, selector = "button") {
  const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find((item) => item.textContent === text);
  expect(button, text).toBeDefined();
  act(() => button!.click());
}

it.each(ENTERPRISE_SCHEDULE_TEMPLATES)("opens template $id with the assigned model and translated prompt", async (template) => {
  await configureModel();
  clickText("从模板添加");
  const card = [...document.querySelectorAll<HTMLButtonElement>(".schedule-template-card")].find((button) => button.querySelector("strong")?.textContent === zhCNScheduleMessages[template.nameKey]);
  expect(card).toBeDefined();
  act(() => card!.click());
  expect(document.querySelector(".schedule-form-title")?.textContent).toBe("添加定时任务");
  expect(document.querySelector(".schedule-agent-picker")).toBeNull();
  expect(document.querySelector(".agent-model-selector__button")?.textContent).toContain("test-model");
  expect(document.querySelector<HTMLTextAreaElement>(".schedule-prompt-input")?.value).toBe(zhCNScheduleMessages[template.promptKey]);
  expect(document.querySelectorAll(".schedule-field__error")).toHaveLength(0);
  expect([...document.querySelectorAll<HTMLButtonElement>(".schedule-form-actions button")].find((button) => button.textContent === "保存")?.disabled).toBe(false);
});

it("returns an existing job to the list when the active sidebar route is clicked again", () => {
  act(() => app.dispatch(appActions.navigate("/scheduled-tasks")));
  act(() => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
  expect(document.querySelector(".schedule-form-title")?.textContent).toBe("定时任务 / 汇总");
  clickText("定时任务", ".app-frame-nav-button");
  expect(document.querySelector(".schedule-page--form")).toBeNull();
  expect(document.querySelector(".schedule-job-row__main strong")?.textContent).toBe("汇总");
  expect(app.state.navigation.currentPath).toBe("/scheduled-tasks");
  expect(app.state.navigation.history.filter((path) => path === "/scheduled-tasks")).toHaveLength(1);
  expect(mutate).not.toHaveBeenCalled();
  // A second click while already on the list remains a normal navigation.
  clickText("定时任务", ".app-frame-nav-button");
  expect(document.querySelector(".schedule-job-row__main")).not.toBeNull();
});

it("toggles a job instead of opening it while batch managing", () => {
  clickText("批量管理");
  const row = document.querySelector<HTMLButtonElement>(".schedule-job-row__main");
  const checkbox = document.querySelector<HTMLInputElement>("input[aria-label='选择 汇总']");
  expect(row).not.toBeNull();
  expect(checkbox).not.toBeNull();
  act(() => row!.click());
  expect(document.querySelector(".schedule-page--form")).toBeNull();
  expect(checkbox!.checked).toBe(true);
  expect(document.body.textContent).toContain("已选 1 项");
  act(() => document.querySelector<HTMLElement>(".schedule-job-row__next")!.click());
  expect(checkbox!.checked).toBe(false);
  act(() => checkbox!.click());
  expect(checkbox!.checked).toBe(true);
  expect(document.querySelector(".schedule-page--form")).toBeNull();
  clickText("完成");
  act(() => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
  expect(document.querySelector(".schedule-form-title")?.textContent).toContain("汇总");
});

it("does not ask the user to fill a time zone", () => {
  clickText("添加定时任务");
  expect(document.body.textContent).not.toContain("时区");
  expect(document.querySelector("input[placeholder='Asia/Shanghai']")).toBeNull();
  expect(document.body.textContent).toContain("生效区间");
});

it("also leaves a new schedule without creating it and opens a fresh draft next time", () => {
  act(() => app.dispatch(appActions.navigate("/scheduled-tasks")));
  const nav = [...document.querySelectorAll(".app-frame-nav-button")].map(item => item.textContent);
  expect(nav.indexOf("新任务")).toBeGreaterThanOrEqual(0);
  expect(nav[nav.indexOf("新任务") + 1]).toBe("定时任务");
  clickText("添加定时任务");
  clickText("定时任务", ".app-frame-nav-button");
  expect(document.querySelector(".schedule-page--form")).toBeNull();
  expect(mutate).not.toHaveBeenCalled();
  clickText("添加定时任务");
  expect(document.querySelector(".schedule-form-title")?.textContent).toBe("添加定时任务");
  expect([...document.querySelectorAll(".schedule-form-actions button")].some((button) => button.textContent === "立即执行")).toBe(false);
});

it.each([false, true])("briefly floats successful schedule saves without inserting a banner (editing: %s)", async (editing) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await configureModel();
    mutate.mockResolvedValueOnce(snapshot(task));
    if (editing) {
      act(() => document.querySelector<HTMLButtonElement>(".schedule-job-row__main")!.click());
    } else {
      clickText("添加定时任务");
      const name = document.querySelector<HTMLInputElement>(".schedule-input")!;
      const prompt = document.querySelector<HTMLTextAreaElement>(".schedule-prompt-input")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "汇总");
        name.dispatchEvent(new Event("input", { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(prompt, "Summarize sales");
        prompt.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    clickText("保存", ".schedule-form-actions button");
    await act(async () => { await Promise.resolve(); });
    expect(mutate).toHaveBeenCalledOnce();
    expect(document.querySelector(".operation-toast")?.textContent).toContain(editing ? "已更新定时任务。" : "已创建定时任务。");
    expect(document.querySelector(".schedule-alert")).toBeNull();
    expect(document.querySelector(".schedule-job-row")).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
    expect(document.querySelector(".operation-toast")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("shows a delete confirmation on scheduled tasks and clears it on run history", async () => {
  mutate.mockResolvedValueOnce(snapshot());
  clickText("批量管理");
  act(() => document.querySelector<HTMLInputElement>("input[aria-label='选择 汇总']")!.click());
  clickText("删除", ".schedule-batch-bar button");
  const confirmButton = [...document.querySelectorAll<HTMLButtonElement>(".confirm-dialog__footer button")].find((item) => item.textContent === "删除");
  expect(confirmButton).toBeDefined();
  await act(async () => confirmButton!.click());

  expect(document.querySelector(".operation-toast")?.textContent).toContain("已删除 1 项。");
  expect(document.querySelector(".operation-toast")?.parentElement?.className).toBe("operation-feedback-shell");
  expect(document.querySelector(".schedule-page .operation-toast")).toBeNull();
  expect(document.querySelector(".schedule-alert")).toBeNull();

  clickText("运行记录", ".schedule-tab");
  expect(document.querySelector(".operation-toast")).toBeNull();
  expect(document.querySelector(".schedule-alert")).toBeNull();
  expect(document.body.textContent).not.toContain("已删除 1 项。");

  clickText("定时任务", ".schedule-tab");
  expect(document.querySelector(".operation-toast")).toBeNull();
  expect(document.querySelector(".schedule-alert")).toBeNull();
});

it("automatically removes successful feedback while keeping the task list visible", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    list.mockResolvedValueOnce(snapshot({ ...task, status: "active" }));
    await act(async () => { window.dispatchEvent(new Event("memmy:schedules-changed")); });
    mutate.mockResolvedValueOnce(snapshot(task));
    clickText("批量管理");
    act(() => document.querySelector<HTMLInputElement>("input[aria-label='选择 汇总']")!.click());
    clickText("暂停", ".schedule-batch-bar button");
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector(".operation-toast")?.textContent).toContain("已暂停 1 项。");
    await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
    expect(document.querySelector(".operation-toast")).toBeNull();
    expect(document.querySelector(".schedule-page")).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("checks empty files and image size, and leaves the count check to save", async () => {
  await click("添加定时任务");
  const input = document.querySelector<HTMLInputElement>('.schedule-page input[type="file"]')!;
  const select = async (files: File[]) => {
    Object.defineProperty(input, "files", { value: files, configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  await select([new File([], "empty.txt")]);
  expect(document.body.textContent).toContain("附件为空。");
  await select([new File([new Uint8Array(6 * 1024 * 1024 + 1)], "large.png", { type: "image/png" })]);
  expect(document.body.textContent).toContain("图片过大。");
  expect(upload).not.toHaveBeenCalled();
  upload.mockResolvedValueOnce([]);
  await select(Array.from({ length: 11 }, (_, i) => new File([String(i)], i + ".txt")));
  expect(upload.mock.lastCall?.[0]).toHaveLength(11);
});

it("ignores an upload that completes after the user closes and reopens the form", async () => {
  const pending = Promise.withResolvers<unknown[]>();
  upload.mockReturnValueOnce(pending.promise);
  await click("添加定时任务");
  const input = document.querySelector<HTMLInputElement>('.schedule-page input[type="file"]')!;
  const file = new File(["draft"], "notes.txt", { type: "text/plain" });
  Object.defineProperty(input, "files", { value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(upload).toHaveBeenCalledOnce();
  await click("取消");
  await click("添加定时任务");
  await act(async () => pending.resolve([{ reference: "old", name: file.name, mime: file.type, bytes: file.size }]));
  expect(document.querySelector(".schedule-attachments")).toBeNull();
});
