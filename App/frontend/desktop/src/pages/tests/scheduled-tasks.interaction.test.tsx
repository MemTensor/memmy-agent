// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EnterpriseScheduleJob } from "@memmy/local-api-contracts";
import type { AppClients } from "../../api/client-types.js";
import { ApiClientsContext, AppProviders } from "../../app/providers.js";
import { useAppState, type AppStateContextValue } from "../../state/app-state.js";
import { appActions } from "../../state/app-actions.js";
import { assignCatalogPreset, createModelWorkspace, upsertByokPreset } from "../../state/model-workspace.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";
import { ENTERPRISE_SCHEDULE_TEMPLATES } from "../enterprise-schedule-model.js";
import { zhCNScheduleMessages } from "../../i18n/schedule-messages.js";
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
    mutateScheduledTask: mutate,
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

it("refreshes on schedule events and ignores a stale revision", async () => {
  list.mockResolvedValueOnce({ ...snapshot({ ...task, name: "已更新" }), revision: 10 })
    .mockResolvedValueOnce({ ...snapshot(), revision: 9 });
  for (let i = 0; i < 2; i++) {
    await act(async () => { window.dispatchEvent(new Event("memmy:schedules-changed")); });
    expect(document.querySelector(".schedule-job-row__main")?.textContent).toContain("已更新");
  }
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
